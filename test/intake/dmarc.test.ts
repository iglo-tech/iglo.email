import { test, expect } from "bun:test";
import { gzipSync } from "node:zlib";
import { PRIMARY, projectSession, projectCall } from "@/test/projects/lifecycle-fixture";
import { asBody, readJson } from "@/test/read-body";
import { fixture, team, other, message, minute } from "@/test/intake/fixture";

function record(count: number, disposition: string, spf: string, dkim: string) {
  return `<record><row><source_ip>192.0.2.1</source_ip><count>${count}</count><policy_evaluated><disposition>${disposition}</disposition><spf>${spf}</spf><dkim>${dkim}</dkim></policy_evaluated></row><identifiers><header_from>example.com</header_from></identifiers></record>`;
}
function xml(id: string) {
  return `<feedback><report_metadata><org_name>Receiver</org_name><report_id>${id}</report_id><date_range><begin>1700000000</begin><end>1700086400</end></date_range></report_metadata><policy_published><domain>Example.COM</domain></policy_published>${record(7, "none", "pass", "fail")}${record(2, "reject", "fail", "fail")}${record(3, "quarantine", "fail", "pass")}</feedback>`;
}
function mail(
  data: Uint8Array,
  name = "report.xml",
  subject = "Report domain: example.com Submitter: receiver.example Report-ID: 1",
) {
  return [
    "From: sender@example.net",
    "To: " + team,
    "Subject: " + subject,
    "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=part",
    "",
    "--part",
    "Content-Type: text/plain",
    "",
    "See attachment",
    "--part",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="' + name + '"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(data).toString("base64"),
    "--part--",
    "",
  ].join("\r\n");
}

const path = "/api/deliverability/dmarc";
async function stats(f: Awaited<ReturnType<typeof fixture>>, host = PRIMARY) {
  const result = await projectCall(f.live, host, await projectSession(f.live, host), "GET", path);
  expect(result.status).toBe(200);
  return asBody<{ data: { results: Array<unknown>; total: number; failed: number } }>(
    JSON.parse(result.text),
  ).data;
}

// Python zipfile, ZIP_DEFLATED, one report.xml containing xml("zip").
const zip = Buffer.from(
  "UEsDBBQAAAAIAGpfnV3du5VSJwEAANIDAAAKAAAAcmVwb3J0LnhtbNWTyU7DMBCG3yhuC6IgjeaCOCIkXiCa2pN2aLxgO2V5ehzSpoH2ABckfPHM79k+2YaG2axIbxEiBx9zbTmToUwIPq5rR5bxkTXLjiOoUTpEi8F3CaCOLpRkriO5dYla8Voczpez/QI1KMDODPL11WUv9z6oaao6mSf4VvRbHbpVK2nDfStvqVS7eyUbWq5uH+5LjUEDdRoeWfvY7/4FIfkuaq4l4PxmUc2qRTUHdRRB+85lXIIajEN33lHblTH77pKCT5LFO3Tecek9USCFBgOlVKoWC8xWLDYkbQnrzXHASUX1OZkYdlka4ZgQNkyGY91Eb5H3nNpbUNMDUF9y1Aj6e+DFD4EjP7HOZ5AHxP+EfPFD5OeOytvMcvamv2MPN/9n2Gr8xx9QSwECFAMUAAAACABqX51d3buVUicBAADSAwAACgAAAAAAAAAAAAAAgAEAAAAAcmVwb3J0LnhtbFBLBQYAAAAAAQABADgAAABPAQAAAAA=",
  "base64",
);

test("routed reports survive restart, dedupe across mailboxes and wrappers, and stay project local", async () => {
  const f = await fixture();
  try {
    const main = f.project();
    try {
      main.saveMailbox({ address: "second@example.com" });
    } finally {
      main.db.close();
    }
    const raw = mail(Buffer.from(xml("shared")), "sample.bin", "Aggregate results");
    f.s3.put("one", raw);
    expect(
      await f.notify("one", [team, "second@example.com", other, "alias+tag@example.com"]),
    ).toBe(200);
    await f.wait(() => !f.s3.has("one"));
    f.s3.put("two", mail(gzipSync(xml("shared")), "report.xml.gz"));
    expect(await f.notify("two", ["catch@example.com"])).toBe(200);
    await f.wait(() => !f.s3.has("two"));
    f.s3.put("zip", mail(zip, "report.zip"));
    expect(await f.notify("zip", [team])).toBe(200);
    await f.wait(() => !f.s3.has("zip"));
    f.s3.put("sweep", mail(gzipSync(xml("sweep")), "report.gz"), 80);
    await f.restart();
    await f.wait(() => !f.s3.has("sweep"));
    for (const p of f.live.instance.inboxes()) {
      expect(p.unread(0).unread).toBe(0);
    }
    const data = await stats(f);
    expect(data).toMatchObject({ total: 3, failed: 0 });
    expect(data.results).toHaveLength(3);
    for (const row of data.results) {
      expect(row).toMatchObject({
        policy_domain: "example.com",
        period_begin: 1_700_000_000,
        period_end: 1_700_086_400,
        messages: 12,
        spf_pass: 7,
        dkim_pass: 3,
        dmarc_pass: 10,
        none: 7,
        reject: 2,
        quarantine: 3,
      });
    }
    expect(await stats(f, "alpha.example.com")).toMatchObject({ total: 1, failed: 0 });
  } finally {
    await f.close();
  }
});

test("kept reports are complete on repair and expire without a mailbox copy", async () => {
  const f = await fixture();
  try {
    await f.set("s3_keep_days", 1);
    const kept = "/api/instance/inbox/kept";
    const list = async () =>
      (
        await readJson<{ data: Array<{ repair: { status: string; skipped: number } | null }> }>(
          await f.call("GET", kept),
        )
      ).data;
    f.s3.put("kept", mail(Buffer.from(xml("kept"))));
    expect(await f.notify("kept", [team])).toBe(200);
    await f.wait(async () => (await list()).length === 1);
    await f.restart();
    expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
    await f.wait(async () => (await list())[0]?.repair?.status === "complete");
    expect((await list())[0]?.repair?.skipped).toBe(1);
    f.clock.advance(1441 * minute);
    await f.wait(() => !f.s3.has("kept"));
    expect(await stats(f)).toMatchObject({ total: 1, failed: 0 });
    const project = f.project();
    try {
      expect(project.threads({}).threads).toHaveLength(0);
    } finally {
      project.db.close();
    }
  } finally {
    await f.close();
  }
});

test("broken reports leave diagnostics, ordinary XML and DMARC discussion remain mail", async () => {
  const f = await fixture();
  try {
    const reportName = "receiver.example!example.com!1700000000!1700086400.xml";
    const oversized = gzipSync(Buffer.alloc(9 * 1024 * 1024));
    const cases = [
      mail(Buffer.from("bad"), reportName + ".gz", "Aggregate results"),
      mail(Buffer.from(xml("bad").replace("<count>2", "<count>-2"))),
      mail(Buffer.from(xml("rows").replace("<count>2</count>", "<count>17</count></row><row>"))),
      mail(
        Buffer.from(
          xml("policies").replace("<spf>fail", "</policy_evaluated><policy_evaluated><spf>fail"),
        ),
      ),
      mail(Buffer.from('<!DOCTYPE feedback [<!ENTITY x "no">]>' + xml("doctype")), reportName),
      mail(oversized, reportName + ".gz"),
      mail(zip.subarray(0, 100), reportName + ".zip"),
    ];
    for (const [i, raw] of cases.entries()) {
      const id = "broken" + i;
      f.s3.put(id, raw);
      expect(await f.notify(id, [team])).toBe(200);
      await f.wait(() => !f.s3.has(id));
    }
    expect(await stats(f)).toMatchObject({
      total: 0,
      failed: cases.length,
      failures: expect.arrayContaining([
        expect.objectContaining({ error: "invalid_or_oversized" }),
      ]),
    });
    const unread = () =>
      f.live.instance
        .inboxes()
        .find((p) => p.slug === "main")
        ?.unread(0).unread;
    expect(unread()).toBe(0);
    f.s3.put("invoice", mail(Buffer.from("<invoice/>"), "invoice.xml", "DMARC report discussion"));
    f.s3.put("talk", message("DMARC report", "Authentication-Results: mx.example; dmarc=pass\r\n"));
    const subject = "Report domain: example.org Submitter: mx.example.org Report-ID: 42";
    f.s3.put(
      "question",
      "From: sender@example.net\r\nTo: " +
        team +
        "\r\nSubject: " +
        subject +
        "\r\n\r\nWhat does this mean?",
    );
    f.s3.put("other-xml", mail(Buffer.from("<invoice/>"), "invoice.xml", subject));
    // Python zipfile, one deflated invoice.pdf.
    const invoiceZip = Buffer.from(
      "UEsDBBQAAAAIANJmnV00il6eCgAAAAgAAAALAAAAaW52b2ljZS5wZGZTDXBx0zXUMwUAUEsBAhQDFAAAAAgA0madXTSKXp4KAAAACAAAAAsAAAAAAAAAAAAAAIABAAAAAGludm9pY2UucGRmUEsFBgAAAAABAAEAOQAAADMAAAAAAA==",
      "base64",
    );
    f.s3.put("pdf", mail(invoiceZip, "invoice.zip", subject));
    f.s3.put("order", mail(Buffer.from("PK order number 42"), "order.bin", subject));
    f.s3.put("gzip", mail(oversized, "archive.gz", subject));
    f.s3.put(
      "survey",
      mail(Buffer.from("<feedback><score>5</score></feedback>"), "survey.xml", subject),
    );
    const ordinary = ["invoice", "talk", "question", "other-xml", "pdf", "order", "gzip", "survey"];
    for (const id of ordinary) {
      expect(await f.notify(id, [team])).toBe(200);
      await f.wait(() => !f.s3.has(id));
    }
    expect(unread()).toBe(ordinary.length);
    expect(await stats(f)).toMatchObject({ total: 0, failed: cases.length });
  } finally {
    await f.close();
  }
});
