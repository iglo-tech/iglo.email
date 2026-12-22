// HTML that enters the composer (docs/design/16-inbox.md, section 9). The composer runs in the
// app's origin, so quoted mail, drafts and signatures are cleaned here again before TipTap parses
// them, whatever the server did.
import DOMPurify from "dompurify";
import type { Address, Message } from "@/inbox/types";
import { formatAddress } from "@/web/inbox/lib/addresses";

const options = {
  ALLOWED_TAGS: [
    ..."a b blockquote br code div em h1 h2 h3 h4 h5 h6 hr i li ol p pre s span strike strong".split(
      " ",
    ),
    ..."table tbody td tfoot th thead tr u ul".split(" "),
  ],
  ALLOWED_ATTR: ["href", "start", "data-signature"],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP: /^(?:https?|mailto|tel):/i,
};

export const cleanHtml = (html: string): string => DOMPurify.sanitize(html, options);

/** Quoted mail without marks of a signature, so only the writer's own counts as one. */
const cleanQuote = (html: string): string =>
  DOMPurify.sanitize(html, { ...options, ALLOWED_ATTR: ["href", "start"] });

export const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const LINE = "p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th, br, hr";

/** The words of some HTML, for a preview, for comparing versions and for finding out if it is empty. */
export function textOf(html: string): string {
  const parsed = new DOMParser().parseFromString(cleanHtml(html), "text/html");
  for (const line of parsed.querySelectorAll(LINE)) {
    line.after(" ");
  }
  return (parsed.body.textContent ?? "").replaceAll(/\s+/g, " ").trim();
}

const SAME_AS = new Map([
  ["b", "strong"],
  ["i", "em"],
  ["strike", "s"],
]);
const BLOCKS = new Set(["body", "div", "blockquote", "ul", "ol", "table", "tbody", "tr"]);

/**
 * One way to write what some HTML shows: text, formatting, links and layout. Two versions that look
 * the same compare as equal, though a server may write the same elements differently.
 */
export function canonicalHtml(html: string): string {
  const write = (node: Node): string => {
    if (node.nodeType !== Node.ELEMENT_NODE) {
      const text = (node.nodeValue ?? "").replaceAll(/\s+/g, " ");
      const isBetweenBlocks = text === " " && BLOCKS.has(node.parentElement?.localName ?? "");
      return isBetweenBlocks ? "" : escapeHtml(text);
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked by its type above
    const element = node as Element;
    const inner = [...element.childNodes].map(write).join("");
    if (element.localName === "span") {
      return inner;
    }
    const name = SAME_AS.get(element.localName) ?? element.localName;
    const start = element.getAttribute("start") ?? "1";
    const details = `${escapeHtml(element.getAttribute("href") ?? "")}${start === "1" ? "" : ` ${start}`}`;
    // An empty paragraph is written with a line break in it or without.
    return `<${name} ${details}>${name === "p" && inner === "<br ></br>" ? "" : inner}</${name}>`;
  };
  return write(new DOMParser().parseFromString(cleanHtml(html), "text/html").body);
}

export const signatureBlock = (signature: string): string =>
  textOf(signature) ? `<div data-signature="">${cleanHtml(signature)}</div>` : "";

const quotedDate = (value: string) =>
  new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

export const replyQuote = (message: Message, html: string): string =>
  `<p><br></p><p>On ${escapeHtml(quotedDate(message.message_at))}, ${escapeHtml(formatAddress(message.from))} wrote:</p><blockquote>${cleanQuote(html)}</blockquote>`;

const people = (list: ReadonlyArray<Address>) => escapeHtml(list.map(formatAddress).join(", "));

export function forwardedBlock(message: Message, html: string): string {
  const lines = [
    "---------- Forwarded message ----------",
    `From: ${people([message.from])}`,
    `Date: ${escapeHtml(quotedDate(message.message_at))}`,
    `Subject: ${escapeHtml(message.subject)}`,
    `To: ${people(message.to)}`,
    ...(message.cc.length > 0 ? [`Cc: ${people(message.cc)}`] : []),
  ];
  return `<p><br></p><p>${lines.join("<br>")}</p>${cleanQuote(html)}`;
}
