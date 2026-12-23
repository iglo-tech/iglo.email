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

const clean = (html: string, attributes: ReadonlyArray<string> = options.ALLOWED_ATTR) =>
  DOMPurify.sanitize(html, { ...options, ALLOWED_ATTR: [...attributes], RETURN_DOM: true }) ??
  document.createElement("body");

/** What the element holds, as HTML that parses to the same again. */
function write(element: Element): string {
  for (const code of element.querySelectorAll("pre")) {
    // A parser drops one line break at the start.
    if (code.textContent?.startsWith("\n") && code.firstChild?.nodeType === Node.TEXT_NODE) {
      code.prepend("\n");
    }
  }
  return element.innerHTML;
}

export const cleanHtml = (html: string): string => write(clean(html));

/**
 * The original below a reply or forward: the last block of the draft, which the composer shows and
 * sends as it is. Marks inside it are dropped, so nothing in it passes for a quote or a signature.
 */
const quoteBlock = (intro: string, original: string): string =>
  `<div data-quote=""><p><br></p>${intro}${write(clean(original, ["href", "start", "colspan", "rowspan"]))}</div>`;

/** A draft's HTML in two parts, both clean. */
export interface DraftParts {
  /** What the writer edits. */
  readonly own: string;
  /** The original after it, or nothing. */
  readonly quote: string;
}

export function splitQuote(html: string): DraftParts {
  const body = clean(html, [...options.ALLOWED_ATTR, "data-quote"]);
  const last = body.lastElementChild;
  if (!last?.matches("div[data-quote]") || last.nextSibling?.nodeValue?.trim()) {
    return { own: cleanHtml(html), quote: "" };
  }
  last.remove();
  return { own: cleanHtml(write(body)), quote: `<div data-quote="">${write(last)}</div>` };
}

export const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const LINE = "p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th, br, hr";

/**
 * Clean HTML for the editor. It has no tables: a row becomes a line, with " | " between cells. Its
 * code is text only, and spaces and line breaks in that are kept.
 */
export function editorHtml(html: string): string {
  const body = clean(html);
  for (const block of body.querySelectorAll("pre")) {
    for (const line of block.querySelectorAll(LINE)) {
      line.after("\n");
    }
    const code = document.createElement("code");
    code.textContent = block.textContent;
    block.replaceChildren(code);
  }
  for (const code of body.querySelectorAll<HTMLElement>("code")) {
    code.style.whiteSpace = "pre";
  }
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
  return write(body);
}

/** The words of some HTML, for a preview, for comparing versions and for finding out if it is empty. */
export function textOf(html: string): string {
  const body = clean(html);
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
 * the same compare as equal, though a server may write the same elements differently. Spaces and line
 * breaks count in code only, where they are part of the text.
 */
export function canonicalHtml(html: string): string {
  const describe = (node: Node, isCode: boolean): string => {
    if (node.nodeType !== Node.ELEMENT_NODE) {
      if (isCode) {
        return escapeHtml(node.nodeValue ?? "");
      }
      const text = (node.nodeValue ?? "").replaceAll(/\s+/g, " ");
      const isBetweenBlocks = text === " " && BLOCKS.has(node.parentElement?.localName ?? "");
      return isBetweenBlocks ? "" : escapeHtml(text);
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked by its type above
    const element = node as Element;
    const isCodeInside = isCode || element.matches("pre, code");
    const inner = [...element.childNodes].map((child) => describe(child, isCodeInside)).join("");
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
  return describe(clean(html), false);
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
