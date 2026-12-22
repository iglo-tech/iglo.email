import { must } from "@/invariant";
import { decodeReferences } from "@/messaging/plain";

// Removed with everything inside them. HTMLRewriter reads the second row as raw text whatever the
// browser does with it, so nothing in there can be trusted to be what it looks like.
const DROPPED = new Set(
  `script iframe frame frameset object embed applet param base link meta svg math template audio
video source track canvas portal select option optgroup input button datalist dialog
noscript noembed noframes xmp plaintext textarea title`.split(/\s+/),
);
const RAW_TEXT = new Set(
  "script style iframe noscript noembed noframes xmp plaintext textarea title".split(" "),
);
const DOCUMENT_ATTRIBUTES = new Set(
  `abbr align alt background bgcolor border cellpadding cellspacing class color cols colspan dir face
headers height hspace id lang noshade nowrap rows rowspan rules scope size span start style summary
title type valign value vspace width`.split(/\s+/),
);
const UNWRAPPED = new Set(["html", "head", "form", "fieldset", "label", "map"]);
/** What the composer's editor keeps (web/inbox); any other element leaves only its content. */
const FRAGMENT_TAGS = new Set(
  `a b blockquote br code div em h1 h2 h3 h4 h5 h6 hr i li ol p pre s span strike strong table tbody
td tfoot th thead tr u ul`.split(/\s+/),
);
const FRAGMENT_ATTRIBUTES = new Set(["start"]);
/** The composer's own marks on a draft. A message being quoted is not the place to bring them from. */
const MARKERS = ["data-signature", "data-quote"];
const MAX_SPAN = 1000;
/** `colspan` and `rowspan` of a cell: a positive whole number, in digits alone. */
function span(value: string) {
  const cells = /^\s*(\d{1,9})\s*$/.exec(value)?.[1];
  return Number(cells) > 0 ? String(Math.min(Number(cells), MAX_SPAN)) : null;
}
const QUOTE_CLASSES =
  /(?:^|\s)(?:gmail_quote|yahoo_quoted|protonmail_quote|tutanota_quote)(?:\s|$)/;

export function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
function link(value: string) {
  const url = URL.parse(value.startsWith("//") ? "https:" + value : value);
  return url && ["http:", "https:", "mailto:", "tel:"].includes(url.protocol) ? url.href : null;
}
/** An image the policy may load: its own data, or an address, always asked for over TLS. */
function image(value: string, inline: (cid: string) => string | undefined) {
  const source = value.trim();
  if (/^cid:/i.test(source)) {
    return inline(source.slice(4)) ?? null;
  }
  if (/^data:image\/(?:png|jpe?g|gif|webp|avif|bmp)[;,]/i.test(source)) {
    return source;
  }
  const url = URL.parse(source.startsWith("//") ? "https:" + source : source);
  if (url?.protocol === "http:" && !url.port) {
    url.protocol = "https:";
  }
  return url?.protocol === "https:" ? url.href : null;
}

/** A page of nothing but tags is no page to read, and a browser is slow to build it. */
const MAX_TAGS = 200_000;
type Rewritten = HTMLRewriterTypes.Element;
/**
 * One pass over the markup. `visit` decides about an element that is not dropped. Every `<` of the
 * text is written as `&lt;`: once an element between them is gone, "<" and "img onerror=…" would
 * otherwise meet and become a tag. Null when the markup ends inside a tag or a comment that no
 * ending closes, where the reader of the result could see something else than this pass did, or has too
 * many tags.
 */
function rewrite(html: string, visit: (element: Rewritten) => void, onText: () => void) {
  if (html.split("<", MAX_TAGS + 1).length > MAX_TAGS) {
    return null;
  }
  const end = "e" + crypto.randomUUID();
  for (const closing of ["", ">", '">', "'>", "-->", "</style>"]) {
    let complete = false;
    let raw = "";
    const result = new HTMLRewriter()
      .on("*", {
        element(element) {
          const name = element.tagName.toLowerCase();
          if (name === end) {
            complete = true;
            element.remove();
            return;
          }
          if (RAW_TEXT.has(name) && element.canHaveContent) {
            raw = name;
            element.onEndTag(() => {
              raw = "";
            });
          }
          if (DROPPED.has(name)) {
            element.remove();
          } else {
            visit(element);
          }
        },
      })
      .onDocument({
        doctype(doctype) {
          doctype.remove();
        },
        comments(comment) {
          comment.remove();
        },
        text(chunk) {
          if (raw) {
            return;
          }
          if (chunk.text.trim()) {
            onText();
          }
          if (chunk.text.includes("<")) {
            chunk.replace(chunk.text.replaceAll("<", "&lt;"), { html: true });
          }
        },
      })
      .transform(`${html}${closing}<${end}></${end}>`);
    // Raw text that never ends takes the rest of the message with it, and it is removed.
    if (complete || DROPPED.has(raw)) {
      return result;
    }
  }
  return null;
}
function keepAttributes(element: Rewritten, allowed: ReadonlySet<string>) {
  for (const [name] of Array.from(element.attributes)) {
    if (name !== undefined && !allowed.has(name.toLowerCase())) {
      element.removeAttribute(name);
    }
  }
}
function attribute(element: Rewritten, name: string) {
  const value = element.getAttribute(name);
  return value === null ? null : decodeReferences(value, true);
}
function put(element: Rewritten, name: string, value: string | null) {
  element.removeAttribute(name);
  if (value !== null) {
    element.setAttribute(name, escapeHtml(value));
  }
}

/**
 * Markup for the composer, without images and styles. `written` is what the user keeps, a draft or a
 * signature, with the composer's marks; without it, a message to quote loses them.
 */
export function sanitizeFragment(html: string, written = true) {
  return (
    rewrite(
      html,
      (element) => {
        const name = element.tagName.toLowerCase();
        if (name === "style") {
          element.remove();
        } else if (FRAGMENT_TAGS.has(name)) {
          const href = name === "a" ? attribute(element, "href") : null;
          const cell = name === "td" || name === "th";
          const spans = ["colspan", "rowspan"].flatMap((key) => {
            const value = cell ? element.getAttribute(key) : null;
            return value === null ? [] : [[key, span(value)] as const];
          });
          const marks =
            written && name === "div"
              ? MARKERS.filter((mark) => element.getAttribute(mark) === "")
              : [];
          keepAttributes(element, FRAGMENT_ATTRIBUTES);
          if (href !== null) {
            put(element, "href", link(href));
          }
          for (const [key, value] of [...spans, ...marks.map((mark) => [mark, ""] as const)]) {
            put(element, key, value);
          }
        } else {
          element.removeAndKeepContent();
        }
      },
      () => {},
    ) ?? textFragment(html)
  );
}
/**
 * A draft's markup for `plainText`, which sets the cells of a row apart by a space only: here a bar
 * goes between them, and a paragraph around a cell's text does not break the row.
 */
export function rowsForText(html: string) {
  let first = true;
  return new HTMLRewriter()
    .on("tr", {
      element() {
        first = true;
      },
    })
    .on("td,th", {
      element(cell) {
        if (!first) {
          cell.prepend("| ");
        }
        first = false;
      },
    })
    .on("td>p:first-child,th>p:first-child", {
      element(paragraph) {
        paragraph.removeAndKeepContent();
      },
    })
    .transform(html);
}
export function textFragment(text: string) {
  return text.trim() ? `<p>${escapeHtml(text.trim()).replaceAll(/\r\n?|\n/g, "<br>")}</p>` : "";
}

const DETAILS = '<summary aria-label="Quoted text" title="Quoted text">•••</summary>';

function sanitizeDocument(html: string, inline: (cid: string) => string | undefined) {
  const mark = "q" + crypto.randomUUID();
  let depth = 0;
  let quotes = 0;
  let before = false;
  let after = false;
  const result = rewrite(
    html,
    (element) => {
      const name = element.tagName.toLowerCase();
      if (name === "style") {
        keepAttributes(element, new Set());
        return;
      }
      if (UNWRAPPED.has(name)) {
        element.removeAndKeepContent();
        return;
      }
      const href = ["a", "area"].includes(name) ? attribute(element, "href") : null;
      const src = name === "img" ? attribute(element, "src") : null;
      const quote = name === "blockquote" || QUOTE_CLASSES.test(attribute(element, "class") ?? "");
      keepAttributes(element, DOCUMENT_ATTRIBUTES);
      if (href !== null) {
        const target = link(href);
        put(element, "href", target);
        if (target) {
          element.setAttribute("target", "_blank");
          element.setAttribute("rel", "noopener noreferrer");
        }
      }
      if (src !== null) {
        put(element, "src", image(src, inline));
      }
      const background = attribute(element, "background");
      if (background !== null) {
        put(element, "background", image(background, inline));
      }
      const style = attribute(element, "style");
      if (style && /cid:/i.test(style)) {
        put(
          element,
          "style",
          // Without "(" in the id, no attempt reads past the next one, so nested ones stay linear.
          style.replaceAll(/url\(\s*["']?cid:([^"'()\s]+)["']?\s*\)/gi, (_, cid: string) => {
            const data = inline(cid);
            return data ? `url("${data}")` : "none";
          }),
        );
      }
      if (name === "body") {
        element.tagName = "div";
      }
      if (
        quote &&
        element.canHaveContent &&
        !["td", "tr", "tbody", "thead", "tfoot", "th", "li"].includes(name)
      ) {
        if (depth === 0) {
          quotes++;
          after = false;
          element.before(`<${mark} n="${quotes}">`, { html: true });
        }
        depth++;
        element.onEndTag((tag) => {
          depth--;
          if (depth === 0) {
            after = false;
            tag.after(`</${mark} n="${quotes}">`, { html: true });
          }
        });
      }
    },
    () => {
      if (depth) {
        return;
      }
      if (!quotes) {
        before = true;
      }
      after = true;
    },
  );
  // Only the quote a message ends with folds: an answer written between quoted parts stays readable.
  return (
    result &&
    result.replaceAll(
      new RegExp(`<(/?)${mark} n="(\\d+)">`, "g"),
      (_, closing: string, n: string) =>
        Number(n) !== quotes || after
          ? ""
          : closing
            ? "</details>"
            : `<details class="iglo-quote"${before || quotes > 1 ? "" : " open"}>${DETAILS}`,
    )
  );
}

function linked(line: string) {
  const parts: Array<string> = [];
  let last = 0;
  for (const match of line.matchAll(
    /https?:\/\/[^\s<>"]+|[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,8}/giu,
  )) {
    let end = match[0].length;
    while (end > 0 && `.,;:!?'")]}`.includes(match[0].charAt(end - 1))) {
      end--;
    }
    const found = match[0].slice(0, end);
    const href = link(/^https?:/i.test(found) ? found : "mailto:" + found);
    if (href) {
      parts.push(
        escapeHtml(line.slice(last, match.index)),
        `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(found)}</a>`,
      );
      last = match.index + found.length;
    }
  }
  return parts.join("") + escapeHtml(line.slice(last));
}
function textDocument(text: string) {
  const lines = text.replaceAll(/\r\n?/g, "\n").trimEnd().split("\n");
  let quote = lines.length;
  while (quote > 0 && /^\s*(?:>|$)/.test(must(lines[quote - 1], "line"))) {
    quote--;
  }
  const own = lines.slice(0, quote).map(linked).join("\n");
  const quoted = lines.slice(quote).map(linked).join("\n");
  return `<div class="iglo-text">${own}</div>${
    quoted
      ? `<details class="iglo-quote"${own.trim() ? "" : " open"}>${DETAILS}<div class="iglo-text">${quoted}</div></details>`
      : ""
  }`;
}

// An important rule in a layer wins over the message's own important rules: a message that sizes
// itself after the frame would otherwise keep the frame at whatever height it has.
const STYLE = `@layer iglo{html,body{height:auto!important;min-height:0!important;max-height:none!important;position:static!important;display:block!important}}
html{overflow-x:auto;-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;padding:1px 0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow-wrap:break-word}
img{max-width:100%}pre{white-space:pre-wrap}
.iglo-text{white-space:pre-wrap;overflow-wrap:anywhere}
.iglo-quote>summary{display:inline-block;margin:8px 0;padding:0 10px;border:1px solid;border-radius:10px;cursor:pointer;opacity:.65;list-style:none;font:14px/20px sans-serif}
.iglo-quote>summary::-webkit-details-marker{display:none}
@media(max-width:640px){table,td,th,div,p,[style*="width"]:not(img){width:auto!important;min-width:0!important;max-width:100%!important}table *:not(pre,code){white-space:normal!important}img{max-width:100%!important;min-width:0!important;height:auto!important}}`;
const SCRIPT = `(()=>{const e=document.documentElement,p=()=>parent.postMessage({type:"iglo-inbox-height",height:Math.ceil(Math.max(e.getBoundingClientRect().height,document.body?document.body.scrollHeight:0))},"*");new ResizeObserver(p).observe(e);addEventListener("load",p)})()`;

export interface DocumentInput {
  html: string;
  text: string;
  /** The inline images by Content-ID, as `data:` URLs. */
  inline: ReadonlyMap<string, string>;
}
/** 10 MB of inline images as `data:` text. One image used often counts each time. */
const MAX_INLINE_TEXT = 14 * 1024 * 1024;
const page = (scheme: string, body: string) =>
  `<style>${STYLE}${scheme}</style></head><body>${body}`;
/** Plain text follows the reader's colors. */
const TEXT_SCHEME = ":root{color-scheme:light dark}a{color:light-dark(#1d4ed8,#7ab0ff)}";
/** HTML mail expects a white page behind the colors it brings. */
const HTML_SCHEME =
  ":root{color-scheme:light}body{background:#fff;color:#1a1a1a}@media(prefers-color-scheme:dark){body{padding:16px}}";

/** The message's own part of its document. It can take long, so it runs in a child process. */
export function documentBody({ html, text, inline }: DocumentInput) {
  let left = MAX_INLINE_TEXT;
  const image = (cid: string) => {
    const data = inline.get(cid);
    if (!data || data.length > left) {
      return undefined;
    }
    left -= data.length;
    return data;
  };
  const clean = html.trim() ? sanitizeDocument(html, image) : null;
  return clean === null ? page(TEXT_SCHEME, textDocument(text)) : page(HTML_SCHEME, clean);
}
/** What a message shows when `documentBody` did not finish: its words, in one linear pass. */
export function fallbackBody(text: string) {
  return page(
    TEXT_SCHEME,
    `<p><em>This message could not be shown in full. Below is its text only; you can download the original.</em></p><div class="iglo-text">${escapeHtml(text)}</div>`,
  );
}
/**
 * The document of one message (docs/design/16-inbox.md, section 9). Our script comes first and the
 * message last: markup that never ends cannot reach the nonce, nor join what would follow it.
 */
export function documentPage(body: Uint8Array<ArrayBuffer> | string, images: boolean) {
  const nonce = crypto.getRandomValues(new Uint8Array(18)).toBase64();
  return new Response(
    new Blob([
      `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script nonce="${nonce}">${SCRIPT}</script>`,
      body,
    ]),
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:${images ? " https:" : ""}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    },
  );
}
