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
  ALLOWED_ATTR: ["href", "start", "colspan", "rowspan", "data-signature"],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP: /^(?:https?|mailto|tel):/i,
  // DOMPurify would hold their numbers against the rule for addresses.
  ADD_URI_SAFE_ATTR: ["start", "colspan", "rowspan"],
};

export const cleanHtml = (html: string): string => DOMPurify.sanitize(html, options);

const parse = (html: string): HTMLElement =>
  new DOMParser().parseFromString(html, "text/html").body;

/**
 * The original below a reply or forward: the last block of the draft, which the composer shows and
 * sends as it is. Marks inside it are dropped, so nothing in it passes for a quote or a signature.
 */
const quoteBlock = (intro: string, original: string): string =>
  `<div data-quote=""><p><br></p>${intro}${DOMPurify.sanitize(original, {
    ...options,
    ALLOWED_ATTR: ["href", "start", "colspan", "rowspan"],
  })}</div>`;

/** A draft's HTML in two parts, both clean. */
export interface DraftParts {
  /** What the writer edits. */
  readonly own: string;
  /** The original after it, or nothing. */
  readonly quote: string;
}

export function splitQuote(html: string): DraftParts {
  const body = parse(
    DOMPurify.sanitize(html, {
      ...options,
      ALLOWED_ATTR: [...options.ALLOWED_ATTR, "data-quote"],
    }),
  );
  const last = body.lastElementChild;
  if (!last?.matches("div[data-quote]") || last.nextSibling?.nodeValue?.trim()) {
    return { own: cleanHtml(html), quote: "" };
  }
  last.remove();
  return { own: cleanHtml(body.innerHTML), quote: last.outerHTML };
}

export const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const LINE = "p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th, br, hr";

/** Clean HTML for the editor, which has no tables: a row becomes a line, with " | " between cells. */
export function editorHtml(html: string): string {
  const body = parse(cleanHtml(html));
  // From the inside out, so a table in a cell is text by the time its row is written.
  for (const table of [...body.querySelectorAll("table")].toReversed()) {
    const lines = [...table.rows].flatMap((row) => {
      const cells = [...row.cells];
      const [only] = cells;
      if (cells.length === 1 && only) {
        // Mail and web pages use such rows for layout, so their paragraphs stay.
        const block = document.createElement("div");
        block.append(...only.childNodes);
        return [block];
      }
      const line = document.createElement("p");
      for (const [index, cell] of cells.entries()) {
        for (const part of cell.querySelectorAll(LINE)) {
          part.replaceWith(...part.childNodes, " ");
        }
        line.append(...(index > 0 ? [" | "] : []), ...cell.childNodes);
      }
      return [line];
    });
    table.replaceWith(...lines);
  }
  return body.innerHTML;
}

/** The words of some HTML, for a preview, for comparing versions and for finding out if it is empty. */
export function textOf(html: string): string {
  const body = parse(cleanHtml(html));
  for (const line of body.querySelectorAll(LINE)) {
    line.after(" ");
  }
  return (body.textContent ?? "").replaceAll(/\s+/g, " ").trim();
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
    const numbers = ["start", "colspan", "rowspan"].flatMap((attribute) => {
      const value = element.getAttribute(attribute) ?? "1";
      return value === "1" ? [] : [`${attribute}=${escapeHtml(value)}`];
    });
    const details = [escapeHtml(element.getAttribute("href") ?? ""), ...numbers].join(" ");
    // An empty paragraph is written with a line break in it or without.
    return `<${name} ${details}>${name === "p" && inner === "<br ></br>" ? "" : inner}</${name}>`;
  };
  return write(parse(cleanHtml(html)));
}

export const signatureBlock = (signature: string): string =>
  textOf(signature) ? `<div data-signature="">${cleanHtml(signature)}</div>` : "";

const quotedDate = (value: string) =>
  new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

export const replyQuote = (message: Message, html: string): string =>
  quoteBlock(
    `<p>On ${escapeHtml(quotedDate(message.message_at))}, ${escapeHtml(formatAddress(message.from))} wrote:</p>`,
    `<blockquote>${html}</blockquote>`,
  );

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
  return quoteBlock(`<p>${lines.join("<br>")}</p>`, html);
}
