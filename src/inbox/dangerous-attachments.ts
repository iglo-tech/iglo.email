// Dangerous attachments (#407): executable and script files by their final extension, and HTML
// or SVG attachments that carry an http(s) link in an href or src attribute. Archives are never
// opened: a zip that contains an executable inside is an ordinary zip here.
import { withoutTrailingDots } from "@/inbox/mime";
import type { Part } from "@/inbox/mime";

export type AttachmentPart = Pick<Part, "filename" | "content_type" | "bytes">;

const dangerousExtensions = new Set([
  "exe",
  "scr",
  "bat",
  "cmd",
  "ps1",
  "vbs",
  "js",
  "hta",
  "iso",
  "img",
]);
const htmlExtensions = new Set(["html", "htm", "svg"]);

/** How much of an HTML or SVG attachment is scanned for links: the first mebibyte, in bytes. */
export const HTML_SCAN_BYTES = 1024 * 1024;

// Each run of spaces has one way to match, or a mebibyte of them would hold the server.
const externalLink = /\b(?:href|src)\s*=\s*(?:["']\s*)?https?:\/\//iu;

/**
 * The final extension of a filename, lowercased, or null when it has none. Trailing dots and
 * spaces go first (Windows opens `invoice.exe.` and `invoice.exe ` as the executable), and only
 * the basename counts, so a directory named `dir.exe` does not brand the file inside it.
 */
export function finalExtension(filename: string): string | null {
  const base = withoutTrailingDots(filename.split(/[\\/]/).pop() ?? "");
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : null;
}

function isHtmlOrSvg(part: AttachmentPart, extension: string | null): boolean {
  const type = part.content_type.split(";", 1)[0]?.trim().toLowerCase();
  return (
    type === "text/html" ||
    type === "image/svg+xml" ||
    (extension !== null && htmlExtensions.has(extension))
  );
}

/**
 * Why this attachment set asks for spam, or null when nothing in it is dangerous. The first
 * dangerous attachment in order decides the reason. HTML and SVG bodies are scanned for an
 * href or src to an http or https address, but only within the first `HTML_SCAN_BYTES` bytes.
 */
export function dangerousAttachmentReason(
  attachments: ReadonlyArray<AttachmentPart>,
): string | null {
  for (const part of attachments) {
    const extension = finalExtension(part.filename);
    if (extension !== null && dangerousExtensions.has(extension)) {
      return `attachment "${part.filename}" has a dangerous extension`;
    }
    if (isHtmlOrSvg(part, extension)) {
      const scanned = new TextDecoder().decode(part.bytes.subarray(0, HTML_SCAN_BYTES));
      if (externalLink.test(scanned)) {
        return `attachment "${part.filename}" is HTML or SVG with an external link`;
      }
    }
  }
  return null;
}
