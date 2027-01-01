import { isArrayBuffer } from "node:util/types";
import PostalMime, { decodeWords } from "postal-mime";
import type { Address as MimeAddress } from "postal-mime";
import { recipientTokens, visibleTokens } from "@/inbox/recipient-scan";
import type { Address } from "@/inbox/types";
import type { Reports } from "@/deliverability/dmarc";
import { asciiAddress, asciiDomain } from "@/validation/settings";

export const MAX_RAW = 40 * 1024 * 1024;
const MAX_BODY = 1024 * 1024;
const MAX_NAME = 512;

export function plain(value: string) {
  return value.replaceAll(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim();
}
const strippedCharacters = /[\p{Cc}\p{Bidi_Control}]/u;

/**
 * The parsed subject bounded in `plain()`'s own units (#411): trimmed first, as `plain()` trims,
 * and cut after the 2000th character `plain()` would keep, counting UTF-16 code units as
 * `slice(0, 2000)` does. Stripped characters inside the window ride along for the filter rules,
 * but padding made of them — bidi controls, controls, edge whitespace — cannot push the words
 * that reach the shown subject out of the window the rules judge.
 */
function boundedRawSubject(decoded: string): string {
  const trimmed = decoded.trim();
  let kept = 0;
  let end = 0;
  for (const character of trimmed) {
    end += character.length;
    if (!strippedCharacters.test(character)) {
      kept += character.length;
    }
    if (kept >= 2000) {
      break;
    }
  }
  return trimmed.slice(0, end);
}
export function normalize(value: string) {
  return plain(value).toLowerCase();
}
export function untag(address: string) {
  const value = normalize(address);
  if (value.includes('"')) {
    return value;
  }
  const plus = value.indexOf("+");
  const at = value.indexOf("@", plus + 1);
  return plus >= 0 && at >= 0 ? value.slice(0, plus) + value.slice(at) : value;
}
export function routingAddress(value: string) {
  // Only an @ outside quoted words separates the local part from the domain.
  const quoted =
    value.includes('"') && /^((?:[^@"\\]|"(?:[^"\\]|\\.)*")+)@([^@"]+)$/.exec(value.trim());
  if (quoted && quoted[1] && quoted[2]) {
    const local = quoted[1];
    const bare = local.replaceAll(/\\(.)|"/g, "$1");
    const atom =
      /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/i.test(bare) &&
      !bare.startsWith(".") &&
      !bare.endsWith(".") &&
      !bare.includes("..");
    return asciiAddress((atom ? bare.toLowerCase() : local) + "@" + normalize(quoted[2]));
  }
  return asciiAddress(normalize(value));
}
/** Without the dots and spaces at its end, in linear time: a pattern backtracks on hostile runs. */
export function withoutTrailingDots(value: string) {
  let end = value.length;
  while (end > 0 && (value[end - 1] === "." || value[end - 1] === " ")) {
    end--;
  }
  return value.slice(0, end);
}

/**
 * Who a sender is to the sender rules, the volume windows and the spam samples: one value however
 * the address is spelled. Quotes the local part doesn't need are dropped, the domain is in ASCII
 * form without trailing dots, and it follows the last `@` even in a malformed address.
 */
export function senderIdentity(value: string) {
  const address = routingAddress(value).toLowerCase();
  const at = address.lastIndexOf("@");
  const domain = at < 0 ? "" : asciiDomain(withoutTrailingDots(address.slice(at + 1)));
  return { address: domain ? `${address.slice(0, at + 1)}${domain}` : address, domain };
}
export function cleanAddress({ name, address }: Address): Address {
  return { name: plain(name).slice(0, MAX_NAME), address: normalize(address).slice(0, 512) };
}
function addresses(list: Array<MimeAddress> = []) {
  return list
    .flatMap((a) => a.group ?? [a])
    .slice(0, 250)
    .map(cleanAddress);
}

export function snippet(text: string) {
  return plain(text.slice(0, 1024).replaceAll(/\s+/gu, " ")).slice(0, 200);
}
/** The words of markup without elements that hide theirs: what `sanitizeFragment` returns. */
export function textOfClean(html: string) {
  const entities = new Map(
    Object.entries({
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
      nbsp: " ",
    }),
  );
  return html
    .slice(0, 2 * MAX_BODY)
    .replaceAll(/<[^<>]*>/g, " ")
    .replaceAll(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[0-9a-f]{1,6});/gi, (_, code: string) => {
      const n = Number(code.slice(1).replace(/^x/i, "0x"));
      return (
        entities.get(code.toLowerCase()) ??
        (n > 0 && n <= 0x10_ff_ff ? String.fromCodePoint(n) : "")
      );
    })
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_BODY);
}
export function textOf(html: string) {
  return textOfClean(
    new HTMLRewriter()
      .on("script,style,head", {
        element(element) {
          element.remove();
        },
      })
      .transform(html.slice(0, 2 * MAX_BODY)),
  );
}
/** Without brackets, in its own spelling: other mail clients match ids case by case. */
export function messageId(value = "") {
  return plain(value).replaceAll(/^<|>$/g, "").slice(0, 998);
}
export interface Part {
  filename: string;
  content_type: string;
  content_id: string;
  disposition: string;
  bytes: Uint8Array;
}
export interface ParsedMail {
  dmarc?: Reports;
  identity: string | null;
  from: Address;
  /** Its From field can't be read as exactly the one address shown. */
  unclearSender?: boolean;
  visibleRecipients?: Array<string>;
  to: Array<Address>;
  cc: Array<Address>;
  bcc: Array<Address>;
  replyTo: Array<Address>;
  subject: string;
  /**
   * The subject before `plain()` strips control and bidi characters, bounded in `plain()`'s units
   * (#411, `boundedRawSubject`): the filter rules judge this one, because the stripped controls
   * are among the invisible characters they look for. Never stored or shown — the store keeps
   * `plain(subject)`.
   */
  rawSubject?: string;
  /**
   * The top-level bulk headers (#409), captured for the filter alone and never stored or shown:
   * the first non-empty `List-Unsubscribe` value cut like a message id (998), the first
   * `Precedence` value lowercased and cut like a content type (256), and the first `X-Mailer`
   * value cut like a display name (512), each `plain()`-stripped. PostalMime has already
   * bounded the headers it hands over (256 KiB), so a huge header is only cut here — it widens
   * neither the child's memory nor its output. `X-Mailer` is identity only: it never fires a
   * rule by itself.
   */
  listUnsubscribe?: string;
  precedence?: string;
  xMailer?: string;
  date: string;
  id: string;
  inReplyTo: string;
  references: Array<string>;
  text: string;
  html: string;
  attachments: Array<Part>;
  failed: boolean;
  truncated: boolean;
}
/**
 * The From fields of a message as any reader could find them: a lone CR may end a line, a line that
 * is no field may be skipped, and the header lasts until every reader agrees that it ended.
 */
function fromFields(raw: Uint8Array): Array<string> {
  const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const strict = bytes.indexOf("\r\n\r\n");
  const ends = [bytes.indexOf("\n\n"), bytes.indexOf("\n\r\n")].filter((end) => end >= 0);
  let end = ends.length ? Math.min(...ends) : bytes.length;
  const line = bytes.indexOf("\r\n");
  if (line >= 0 && line < end) {
    end = strict < 0 ? bytes.length : strict;
  }
  if (end > 1024 * 1024) {
    return [];
  }
  return new TextDecoder()
    .decode(bytes.subarray(0, end))
    .replaceAll("\0", "")
    .replaceAll(/(?:\r\n|\r|\n)[ \t]/g, " ")
    .split(/\r\n|\r|\n/)
    .flatMap((field) => /^[^!-~]*from[^!-~]*:(.*)$/isu.exec(field)?.[1] ?? []);
}
/**
 * Whether the message can only be read as sent by `shown`. SES judged a domain it read from the same
 * header, perhaps otherwise: unless nothing can be read two ways, nobody knows which.
 */
function namesOneSender(raw: Uint8Array, shown: Address, name: string) {
  const fields = fromFields(raw);
  let hides = name.length > MAX_NAME;
  // The reader sees what a quoted name or an encoded word says, but not a comment.
  const value = (fields[0] ?? "").replaceAll(
    /"(?:[^"\\]|\\.)*"|\((?:[^()\\]|\\.)*\)|=\?[^\s?"(),:;<>]+\?[bq]\?[^\s?"(),:;<>]*\?=/gi,
    (part) => {
      hides ||= part.startsWith("(") && part.includes("@");
      return " x ";
    },
  );
  const match = /^(?:([^<>"()\\]*)<\s*([^\s<>]+)\s*>|\s*([^\s<>]+))(?:\s+x)*\s*$/.exec(value);
  const address = match?.[2] ?? match?.[3] ?? "";
  const words = match?.[1] ?? "";
  return (
    fields.length === 1 &&
    !hides &&
    /^[^\p{Cc}\s"(),:;<>@[\]\\]+@(?:[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?(?:\.(?!$)|$)){2,}$/u.test(
      address,
    ) &&
    !(words.includes("@") && /[,:;]/.test(words)) &&
    asciiAddress(normalize(address)) === asciiAddress(shown.address)
  );
}
function ids(header = "") {
  const value = header.trim();
  if (/^[^\s()<>@,;:"]+@[^\s()<>@,;:"]+$/.test(value) && value.length <= 998) {
    return [value];
  }
  const tokens = /\\.|[()]|<[^<>\s]{1,998}>/g;
  const unmatched: Array<number> = [];
  for (const match of value.matchAll(tokens)) {
    if (match[0] === "(") {
      unmatched.push(match.index);
    } else if (match[0] === ")") {
      unmatched.pop();
    }
  }
  let depth = 0;
  let skipped = 0;
  const values: Array<string> = [];
  for (const match of value.matchAll(tokens)) {
    const token = match[0];
    if (match.index === unmatched[skipped]) {
      skipped++;
    } else if (token === "(") {
      depth++;
    } else if (token === ")") {
      depth = Math.max(0, depth - 1);
    } else if (!depth && token.startsWith("<")) {
      if (values.length === 100) {
        values.splice(1, 1);
      }
      values.push(token.slice(1, -1));
    }
  }
  return values;
}
/** The first non-empty top-level `key` header PostalMime handed over, `plain()`-stripped and cut. */
function capturedHeader(
  headers: ReadonlyArray<{ readonly key: string; readonly value: string }>,
  key: string,
  limit: number,
): string {
  for (const header of headers) {
    if (header.key !== key) {
      continue;
    }
    const value = plain(header.value).slice(0, limit);
    if (value) {
      return value;
    }
  }
  return "";
}

const MAX_EMBEDDED = 10 * 1024 * 1024;

/** The pictures the message shows in its own text; every other part is listed as an attachment. */
export function embeddedParts(mail: ParsedMail, blocked: boolean) {
  const used = new Set([...mail.html.matchAll(/cid:([^"'<>\s)]+)/gi)].map((match) => match[1]));
  let budget = MAX_EMBEDDED;
  const embedded = new Set<ParsedMail["attachments"][number]>();
  for (const part of mail.attachments) {
    if (
      !blocked &&
      part.content_id &&
      /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(part.content_type) &&
      part.bytes.length <= budget &&
      used.has(part.content_id)
    ) {
      budget -= part.bytes.length;
      embedded.add(part);
    }
  }
  return embedded;
}

export async function failedMail(raw: Uint8Array): Promise<ParsedMail> {
  const prefix = new TextDecoder().decode(raw.subarray(0, 32 * 1024));
  const fields = (prefix.split(/\r?\n\r?\n/, 1)[0] ?? "")
    .replaceAll(/\r?\n[ \t]+/g, " ")
    .split(/\r?\n/)
    .filter((line) =>
      /^(from|subject|date|message-id|to|cc|reply-to|in-reply-to|references|list-unsubscribe|precedence|x-mailer):/i.test(
        line,
      ),
    )
    .map((line) => line.slice(0, 4096));
  const mail = await parse(new TextEncoder().encode(fields.join("\r\n") + "\r\n\r\n"), true);
  return { ...mail, failed: true, unclearSender: true };
}

type ParseMode = "message" | "routing" | "import";

export async function parseMime(raw: Uint8Array, mode: ParseMode = "message") {
  return parse(raw, false, mode);
}

function contentHash(content: ArrayBuffer, root: boolean, charset: string | null | undefined) {
  const bytes = new Uint8Array(content);
  const text = charset !== undefined;
  if (
    text &&
    charset !== null &&
    !/^(us-ascii|utf-8|iso-8859-[0-9]+|windows-125[0-9]|koi8-[ru]|iso-2022-(jp[12]?|jp-[123]|kr|cn|cn-ext)|euc-(jp|kr|cn|tw)|gb2312|gbk|gb18030|big5|shift[_-]jis)$/.test(
      charset,
    )
  ) {
    return Bun.SHA256.hash(bytes, "hex");
  }
  let end = bytes.length;
  if (root && bytes[end - 1] === 10) {
    end--;
    if (bytes[end - 1] === 13) {
      end--;
    }
  }
  const body = bytes.subarray(0, end);
  const first = text ? body.indexOf(13) : -1;
  if (first < 0) {
    return Bun.SHA256.hash(body, "hex");
  }
  const normalized = body.slice();
  let offset = first;
  for (let i = first; i < end; i++) {
    if (body[i] === 13 && body[i + 1] === 10) {
      continue;
    }
    normalized[offset++] = body[i] ?? 0;
  }
  return Bun.SHA256.hash(normalized.subarray(0, offset), "hex");
}

function record(value: unknown): value is {
  childNodes?: unknown;
  contentType?: unknown;
  contentDisposition?: unknown;
  contentId?: unknown;
  content?: unknown;
  parsed?: unknown;
  value?: unknown;
  params?: unknown;
  charset?: unknown;
  format?: unknown;
  delsp?: unknown;
  filename?: unknown;
  name?: unknown;
} {
  return !!value && typeof value === "object";
}
function structured(header: unknown) {
  if (!record(header) || !record(header.parsed)) {
    return;
  }
  const { value, params } = header.parsed;
  if (typeof value === "string" && record(params)) {
    return { value, params };
  }
}

// PostalMime 4.2 retains the transfer-decoded tree internally. If its shape changes,
// fall back to raw replay rather than deduplicating on rendered or partial content.
function leafDigests(parser: PostalMime) {
  const parts: Array<Array<string | null>> = [];
  function visit(node: unknown, root = false): boolean {
    if (!record(node) || !Array.isArray(node.childNodes)) {
      return false;
    }
    if (node.childNodes.length) {
      return node.childNodes.every((child) => visit(child));
    }
    const type = structured(node.contentType),
      disposition = structured(node.contentDisposition);
    const cid = node.contentId ?? "";
    if (!type || !disposition || typeof cid !== "string" || !isArrayBuffer(node.content)) {
      return false;
    }
    const name = disposition.params.filename || type.params.name || "";
    if (typeof name !== "string") {
      return false;
    }
    const parameters: Array<string | null> = [];
    if (type.value.startsWith("text/")) {
      const { charset, format, delsp } = type.params;
      for (const value of [charset, format, delsp]) {
        if (value !== undefined && typeof value !== "string") {
          return false;
        }
        parameters.push(value?.toLowerCase() ?? null);
      }
    }
    parts.push([
      type.value,
      decodeWords(name),
      cid.trim().replaceAll(/^<|>$/g, ""),
      disposition.value,
      ...parameters,
      contentHash(node.content, root, parameters[0]),
    ]);
    return true;
  }
  return "root" in parser && visit(parser.root, true) && parts.length ? parts : null;
}

async function parse(
  raw: Uint8Array,
  headersOnly: boolean,
  mode: ParseMode = "message",
): Promise<ParsedMail> {
  if (raw.length > MAX_RAW) {
    throw new RangeError("Message too large");
  }
  try {
    const parser = new PostalMime({
      forceRfc822Attachments: true,
      maxNestingDepth: 32,
      maxHeadersSize: mode === "routing" ? MAX_RAW : 256 * 1024,
      maxPartCount: 512,
    });
    const mail = await parser.parse(raw);
    const decodedId = ids(mail.messageId)[0] ?? "";
    const id = messageId(decodedId);
    const parts = id && !headersOnly && mail.headers.length ? leafDigests(parser) : null;
    const identity = parts
      ? Bun.SHA256.hash(
          JSON.stringify([
            decodedId.toLowerCase(),
            mail.date ?? "",
            mail.from,
            mail.subject ?? "",
            parts,
          ]),
          "hex",
        )
      : null;
    const html = (mail.html ?? "").slice(0, 2 * MAX_BODY);
    const body = mail.text?.slice(0, MAX_BODY);
    const text = body?.trim() ? body : textOf(html);
    const attachments = mail.attachments.map((a) => ({
      filename: plain(a.filename ?? "").slice(0, 512) || "attachment",
      content_type: normalize(a.mimeType).slice(0, 256),
      content_id: plain(a.contentId ?? "")
        .replaceAll(/^<|>$/g, "")
        .slice(0, 998),
      disposition: a.disposition === "inline" ? "inline" : "attachment",
      bytes: ArrayBuffer.isView(a.content)
        ? a.content
        : typeof a.content === "string"
          ? new TextEncoder().encode(a.content)
          : new Uint8Array(a.content),
    }));
    const from = addresses(mail.from ? [mail.from] : [])[0] ?? { name: "", address: "" };
    const result: ParsedMail = {
      identity,
      from,
      unclearSender: !namesOneSender(raw, from, mail.from?.name ?? ""),
      to: addresses(mail.to),
      cc: addresses(mail.cc),
      bcc: addresses(mail.bcc),
      replyTo: addresses(mail.replyTo),
      subject: plain(mail.subject ?? "").slice(0, 2000),
      rawSubject: boundedRawSubject(mail.subject ?? ""),
      listUnsubscribe: capturedHeader(mail.headers, "list-unsubscribe", 998),
      precedence: capturedHeader(mail.headers, "precedence", 256).toLowerCase(),
      xMailer: capturedHeader(mail.headers, "x-mailer", 512),
      date: mail.date ?? "",
      id,
      inReplyTo: messageId(ids(mail.inReplyTo)[0]),
      references: ids(mail.references).map(messageId),
      text,
      html,
      attachments,
      failed: !mail.headers.length,
      truncated: (mail.html?.length ?? 0) > html.length || (mail.text?.length ?? 0) > MAX_BODY,
    };
    if (mode === "routing") {
      const found = new Set<string>();
      // PostalMime can shorten an obsolete local part or join two addresses
      // after an unmatched '<'. Its display list must not add recipients.
      for (const token of visibleTokens(raw)) {
        found.add(routingAddress(token));
      }
      result.visibleRecipients = [...found];
    } else if (mode === "import") {
      // A shortened display list or a malformed address can hide a second identity.
      const shown = new Set(
        [...result.to, ...result.cc].map(({ address }) => asciiAddress(address)),
      );
      const found = new Set<string>();
      for (const { key, value } of mail.headers) {
        if (key === "to" || key === "cc") {
          for (const token of recipientTokens(value)) {
            found.add(routingAddress(token));
          }
        }
      }
      if (shown.size === found.size && shown.isSubsetOf(found)) {
        result.visibleRecipients = [...found];
      }
    }
    return result;
  } catch {
    if (!headersOnly) {
      return failedMail(raw);
    }
    return {
      identity: null,
      from: { name: "", address: "" },
      unclearSender: true,
      to: [],
      cc: [],
      bcc: [],
      replyTo: [],
      subject: "",
      listUnsubscribe: "",
      precedence: "",
      xMailer: "",
      date: "",
      id: "",
      inReplyTo: "",
      references: [],
      text: "",
      html: "",
      attachments: [],
      failed: true,
      truncated: false,
    };
  }
}
