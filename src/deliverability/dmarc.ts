import { SaxesParser } from "saxes";
import { normalizeDomain } from "@/validation/settings";
import type { ParsedMail } from "@/inbox/mime";
import { unpack } from "@/deliverability/archive";

const MAX_XML = 8 * 1024 * 1024;
const MAX_INPUT = 10 * 1024 * 1024;

function required(value: string | undefined) {
  if (!value) {
    throw new Error("Missing DMARC field");
  }
  return value;
}
function integer(value: string | undefined) {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error("Invalid DMARC number");
  }
  return Number(value);
}
function aligned(value: string | undefined) {
  if (value !== "pass" && value !== "fail") {
    throw new Error("Invalid DMARC alignment");
  }
  return value === "pass";
}

function parse(xml: string, identify: () => void) {
  const parser = new SaxesParser({ xmlns: true });
  const path: Array<string> = [];
  const fields = new Map<string, string>();
  const row = new Map<string, string>();
  const totals = {
    messages: 0,
    spf_pass: 0,
    dkim_pass: 0,
    dmarc_pass: 0,
    none: 0,
    quarantine: 0,
    reject: 0,
  };
  const meta = "feedback/report_metadata/";
  const policy = "feedback/policy_published/domain";
  const record = "feedback/record";
  const count = record + "/row/count";
  const evaluated = record + "/row/policy_evaluated/";
  const containers = new Set([
    "feedback/report_metadata",
    meta + "date_range",
    "feedback/policy_published",
    record + "/row",
    record + "/row/policy_evaluated",
  ]);
  const wanted = new Set([
    meta + "org_name",
    meta + "report_id",
    meta + "date_range/begin",
    meta + "date_range/end",
    policy,
    count,
    evaluated + "disposition",
    evaluated + "spf",
    evaluated + "dkim",
  ]);
  let key = "";
  let text = "";
  parser.on("doctype", () => {
    throw new Error("DTD refused");
  });
  parser.on("opentag", (tag) => {
    if (key || path.length >= 32 || tag.local.length > 128) {
      throw new Error("Invalid DMARC structure");
    }
    path.push(tag.local);
    const name = path.join("/");
    if (path.length === 1 && name !== "feedback") {
      throw new Error("Not feedback");
    }
    if (name === "feedback/report_metadata" || name === "feedback/policy_published") {
      identify();
    }
    if (containers.has(name)) {
      const target = name.startsWith(record + "/") ? row : fields;
      if (target.has(name)) {
        throw new Error("Duplicate DMARC container");
      }
      target.set(name, "");
    }
    if (wanted.has(name)) {
      key = name;
      text = "";
    }
  });
  function append(value: string) {
    if (key) {
      text += value;
      if (text.length > 1024) {
        throw new Error("DMARC field too long");
      }
    }
  }
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    if (key) {
      const target = key.startsWith(record + "/") ? row : fields;
      if (target.has(key)) {
        throw new Error("Duplicate DMARC field");
      }
      target.set(key, text.trim());
      key = "";
    }
    if (path.join("/") === record) {
      const n = integer(row.get(count));
      const disposition = row.get(evaluated + "disposition");
      const spf = aligned(row.get(evaluated + "spf"));
      const dkim = aligned(row.get(evaluated + "dkim"));
      if (
        !n ||
        !Number.isSafeInteger(totals.messages + n) ||
        (disposition !== "none" && disposition !== "quarantine" && disposition !== "reject")
      ) {
        throw new Error("Invalid DMARC record");
      }
      totals.messages += n;
      totals[disposition] += n;
      if (spf) {
        totals.spf_pass += n;
      }
      if (dkim) {
        totals.dkim_pass += n;
      }
      if (spf || dkim) {
        totals.dmarc_pass += n;
      }
      row.clear();
    }
    path.pop();
  });
  parser.write(xml).close();
  const domain = required(fields.get(policy));
  const begin = integer(fields.get(meta + "date_range/begin"));
  const end = integer(fields.get(meta + "date_range/end"));
  if (!totals.messages || end <= begin || end > 253_402_300_799 || /^[@*]/.test(domain)) {
    throw new Error("Invalid DMARC report");
  }
  const policy_domain = required(normalizeDomain(domain));
  const reporter = required(fields.get(meta + "org_name")).toLowerCase();
  const id = required(fields.get(meta + "report_id"));
  return {
    key: Bun.SHA256.hash(JSON.stringify([reporter, id, policy_domain, begin, end]), "hex"),
    policy_domain,
    begin,
    end,
    ...totals,
  };
}

export type Report = ReturnType<typeof parse>;
export interface Reports {
  reports: Array<Report>;
  error: string;
}

export function reportsIn(mail: ParsedMail): Reports | undefined {
  const reports: Array<Report> = [];
  const advertised = /^report domain:\s*\S+\s+submitter:\s*\S+\s+report-id:\s*\S+/i.test(
    mail.subject,
  );
  let input = MAX_INPUT;
  let output = MAX_XML;
  let error = "";
  let candidates = 0;
  for (const part of mail.attachments) {
    const name = part.filename;
    const bytes = part.bytes;
    const archive = (bytes[0] === 31 && bytes[1] === 139) || (bytes[0] === 80 && bytes[1] === 75);
    const binary =
      part.content_type === "application/octet-stream" &&
      (archive || /^\s*</.test(new TextDecoder().decode(bytes.subarray(0, 128))));
    const named = /^[^!]+![^!]+!\d+!\d+(?:![^!]+)?\.xml(?:\.gz|\.zip)?$/i.test(name);
    if (
      !binary &&
      !named &&
      !/\.(xml|gz|gzip|zip)$/i.test(name) &&
      !/(?:xml|gzip|zip)$/i.test(part.content_type)
    ) {
      continue;
    }
    let identified = named || (advertised && archive);
    input -= part.bytes.length;
    if (++candidates > 16 || input < 0 || output <= 0) {
      if (identified) {
        error = "size_limit";
      }
      continue;
    }
    try {
      const data = unpack(part.bytes, output);
      if (!data) {
        throw new Error("Unsupported archive");
      }
      output -= data.length;
      identified = named;
      const xml = new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (
        advertised &&
        /^\s*(?:<\?xml[^?]*\?>\s*)?(?:<!DOCTYPE\s+feedback\b|<feedback[\s/>])/.test(xml)
      ) {
        identified = true;
      }
      reports.push(
        parse(xml, () => {
          identified = true;
        }),
      );
    } catch {
      if (identified) {
        error = "invalid_or_oversized";
      }
    }
  }
  return reports.length || error ? { reports, error } : undefined;
}
