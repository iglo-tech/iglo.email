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

export const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** The words of some HTML, for comparing two versions and for finding out whether it is empty. */
export function textOf(html: string): string {
  const parsed = new DOMParser().parseFromString(cleanHtml(html), "text/html");
  return (parsed.body.textContent ?? "").replaceAll(/\s+/g, " ").trim();
}

export const signatureBlock = (signature: string): string =>
  textOf(signature) ? `<div data-signature="">${cleanHtml(signature)}</div>` : "";

const quotedDate = (value: string) =>
  new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

export const replyQuote = (message: Message, html: string): string =>
  `<p><br></p><p>On ${escapeHtml(quotedDate(message.message_at))}, ${escapeHtml(formatAddress(message.from))} wrote:</p><blockquote>${cleanHtml(html)}</blockquote>`;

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
  return `<p><br></p><p>${lines.join("<br>")}</p>${cleanHtml(html)}`;
}
