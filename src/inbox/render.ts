import { must } from "@/invariant";
import { decodeReferences } from "@/messaging/plain";

// Removed with everything inside them. Browsers and HTMLRewriter do not always agree where the ones
// that hold raw text end, and `svg` and `math` change how what follows them is read.
const DROPPED = new Set(
  `script iframe frame frameset object embed applet param base link meta svg math template audio
video source track canvas portal select option optgroup input datalist dialog
noscript noembed noframes xmp plaintext textarea title`.split(/\s+/),
);
const RAW_TEXT = new Set(
  "script style iframe noscript noembed noframes xmp plaintext textarea title".split(" "),
);
/** What a document keeps; any other element leaves only its content. */
const DOCUMENT_TAGS =
  `a abbr acronym address article aside b bdi bdo big blockquote br caption center cite code col
colgroup dd del details dfn dir div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header
hgroup hr i img ins kbd li main mark menu nav nobr ol p pre q rp rt ruby s samp section small span
strike strong style sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr`.split(
    /\s+/,
  );
const DOCUMENT_ATTRIBUTES =
  `abbr align alt bgcolor border cellpadding cellspacing class color cols colspan dir face
headers height hspace id lang noshade nowrap rows rowspan rules scope size span start style summary
title type valign value vspace width`.split(/\s+/);
/** What the composer's editor keeps (web/inbox); any other element leaves only its content. */
const FRAGMENT_TAGS =
  `a b blockquote br code div em h1 h2 h3 h4 h5 h6 hr i li ol p pre s span strike strong table tbody
td tfoot th thead tr u ul`.split(/\s+/);
/** The composer's own marks on a draft. A message being quoted is not the place to bring them from. */
const MARKERS = ["data-signature", "data-quote"];
/**
 * Everything a `<` can begin before the last pass. First the tags this file wrote, each with `mark`,
 * which no message can know: the elements and attributes above, values without `<` and `>`, and
 * addresses only of the schemes `link` and `image` give. Then end tags, any other tag, and nothing.
 */
const tags = (names: ReadonlyArray<string>, attributes: ReadonlyArray<string>) => (mark: string) =>
  new RegExp(
    String.raw`<(?:(${names.join("|")}) ${mark}=""((?: (?:(?:${attributes.join("|")})="[^"<>]*"|href="(?:https?:|mailto:|tel:)[^"<>]*"|(?:src|background)="(?:https:|data:image/)[^"<>]*"))*)[\s/]*>|/(?:([a-z][a-z0-9:_-]*)(?=[\s/>]))?[^>]*>|[a-z!?][^<>]*>|)`,
    "gi",
  );
/** Where a quote begins and ends, until it is known which one folds. No message can bring them. */
const QUOTE_MARKS = ["iglo-open", "iglo-close"];
const DOCUMENT = {
  names: new Set(DOCUMENT_TAGS),
  tags: tags([...DOCUMENT_TAGS, ...QUOTE_MARKS], [...DOCUMENT_ATTRIBUTES, "target", "rel", "n"]),
};
const FRAGMENT = {
  names: new Set(FRAGMENT_TAGS),
  tags: tags(FRAGMENT_TAGS, ["start", "colspan", "rowspan", ...MARKERS]),
};
const MAX_SPAN = 1000;
/** `colspan` and `rowspan` of a cell: a positive whole number, in digits alone. */
function span(value: string) {
  const cells = /^\s*(\d{1,9})\s*$/.exec(value)?.[1];
  return Number(cells) > 0 ? String(Math.min(Number(cells), MAX_SPAN)) : null;
}
/** They often come without an end tag, so where a quote in one ends is not known. */
const OFTEN_OPEN = new Set("p li dt dd".split(" "));
const UNCLOSED = new Set([...OFTEN_OPEN, ..."td tr tbody thead tfoot th".split(" ")]);
/** What can stand in such an element without ending it. */
const INLINE = new Set(
  "a abbr b big br code em font i img s small span strike strong sub sup u wbr".split(" "),
);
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
/** An element's attributes by lowercase name. The first of a repeated one counts, as in browsers. */
type Attributes = Map<string, string>;
function takeAttributes(element: Rewritten) {
  const found: Attributes = new Map();
  for (const [name, value] of Array.from(element.attributes)) {
    if (name !== undefined) {
      const key = name.toLowerCase();
      if (!found.has(key)) {
        found.set(key, decodeReferences(value ?? "", true));
      }
      element.removeAttribute(name);
    }
  }
  return found;
}
/** A style sheet that no reader can leave early: it has no `<` to end it with. */
function styleText(css: string) {
  return css.replaceAll(/<!--|-->/g, " ").replaceAll("<", String.raw`\3c `);
}
/**
 * The output with only the tags this file wrote, and the end tags of allowed elements. Whatever
 * HTMLRewriter took the message for, any other tag goes and any other `<` becomes text. Null when a
 * tag with the mark has a form this file does not write.
 */
function seal(html: string, allowed: typeof DOCUMENT, mark: string) {
  // So every end tag below finds its end, and one that runs into another tag takes it along, as in
  // a browser.
  if (html.lastIndexOf("<") > html.lastIndexOf(">")) {
    return null;
  }
  let broken = false;
  const sealed = html.replaceAll(
    allowed.tags(mark),
    (found, name?: string, attributes?: string, end?: string) => {
      if (name !== undefined) {
        return `<${name.toLowerCase()}${attributes}>`;
      }
      broken ||= found.includes(mark);
      if (found === "<") {
        return "&lt;";
      }
      return end && allowed.names.has(end.toLowerCase()) ? `</${end.toLowerCase()}>` : "";
    },
  );
  return broken ? null : sealed;
}
/**
 * One pass over the markup, in which HTMLRewriter only says what it sees: `visit` gets each element
 * of `allowed` without its attributes and puts back those to keep, comments and doctypes go, and
 * every `<` of text is written so that it is no tag. Null when the markup ends inside a tag or a
 * comment that no ending closes, has too many tags, or does not pass `seal`.
 */
function rewrite(
  html: string,
  allowed: typeof DOCUMENT,
  /** Returns true for an element whose text is to go, although it may never end. */
  visit: (element: Rewritten, name: string, attributes: Attributes, mark: string) => boolean,
  onText: () => void,
) {
  if (html.split("<", MAX_TAGS + 1).length > MAX_TAGS) {
    return null;
  }
  const end = "e" + crypto.randomUUID();
  const mark = "m" + crypto.randomUUID();
  const dropped = (name: string) =>
    DROPPED.has(name) || (name === "style" && !allowed.names.has(name));
  for (const closing of ["", ">", '">', "'>", "-->", "</style>"]) {
    let complete = false;
    let raw = "";
    let muted = false;
    let css = "";
    const result = new HTMLRewriter()
      .on("*", {
        element(element) {
          const name = element.tagName.toLowerCase();
          if (name === end) {
            complete = true;
            element.remove();
            return;
          }
          // A style has no elements: HTMLRewriter is mistaken about where it is.
          if (raw === "style") {
            element.remove();
            return;
          }
          if (RAW_TEXT.has(name) && element.canHaveContent) {
            raw = name;
            element.onEndTag(() => {
              raw = "";
            });
          }
          muted &&= INLINE.has(name);
          if (dropped(name)) {
            element.remove();
          } else if (!muted && (name === "body" || allowed.names.has(name))) {
            const attributes = takeAttributes(element);
            element.setAttribute(mark, "");
            if (visit(element, name, attributes, mark)) {
              muted = true;
              element.onEndTag(() => {
                muted = false;
              });
            }
          } else {
            element.removeAndKeepContent();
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
          if (raw === "style" && !dropped(raw)) {
            css += chunk.text;
            if (chunk.lastInTextNode) {
              chunk.replace(styleText(css), { html: true });
              css = "";
            } else {
              chunk.remove();
            }
            return;
          }
          if (raw) {
            return;
          }
          if (muted) {
            chunk.remove();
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
    if (complete || dropped(raw)) {
      return seal(result, allowed, mark);
    }
  }
  return null;
}
/** Whether an element's own style keeps it out of sight, as newsletters do with their preheader. */
function hidden(attributes: Attributes) {
  const style = new Map(
    (attributes.get("style") ?? "").split(";").map((declaration) => {
      const [name = "", value = ""] = declaration.toLowerCase().split(":", 2);
      return [name.trim(), value.replace("!important", "").trim()];
    }),
  );
  const none = (name: string) => /^0*(?:\.0+|0)(?:px|pt|em|rem|%)?$/.test(style.get(name) ?? "");
  return (
    attributes.has("hidden") ||
    style.get("display") === "none" ||
    style.get("visibility") === "hidden" ||
    none("opacity") ||
    (style.get("overflow") === "hidden" && (none("max-height") || none("height")))
  );
}
function put(element: Rewritten, name: string, value: string | null | undefined) {
  if (value !== null && value !== undefined) {
    element.setAttribute(name, escapeHtml(value));
  }
}

/**
 * Markup for the composer, without images and styles. `written` is what the user keeps, a draft or a
 * signature, with the composer's marks; without it, a message to quote loses them and what its
 * reader never saw.
 */
export function sanitizeFragment(html: string, written = true) {
  return (
    rewrite(
      html,
      FRAGMENT,
      (element, name, attributes) => {
        if (name === "body") {
          element.removeAndKeepContent();
          return false;
        }
        if (!written && hidden(attributes)) {
          if (OFTEN_OPEN.has(name)) {
            return true;
          }
          element.remove();
          return false;
        }
        put(element, "start", attributes.get("start"));
        if (name === "a") {
          put(element, "href", link(attributes.get("href") ?? ""));
        }
        if (name === "td" || name === "th") {
          for (const key of ["colspan", "rowspan"]) {
            put(element, key, span(attributes.get(key) ?? ""));
          }
        }
        if (written && name === "div") {
          for (const mark of MARKERS) {
            put(element, mark, attributes.get(mark) === "" ? "" : null);
          }
        }
        return false;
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
  let depth = 0;
  let quotes = 0;
  let before = false;
  let after = false;
  const result = rewrite(
    html,
    DOCUMENT,
    (element, name, attributes, mark) => {
      if (name === "style") {
        return false;
      }
      const quote = name === "blockquote" || QUOTE_CLASSES.test(attributes.get("class") ?? "");
      for (const key of DOCUMENT_ATTRIBUTES) {
        put(element, key, attributes.get(key));
      }
      if (name === "a") {
        const target = link(attributes.get("href") ?? "");
        put(element, "href", target);
        if (target) {
          put(element, "target", "_blank");
          put(element, "rel", "noopener noreferrer");
        }
      }
      if (name === "img") {
        put(element, "src", image(attributes.get("src") ?? "", inline));
      }
      put(element, "background", image(attributes.get("background") ?? "", inline));
      const style = attributes.get("style");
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
      if (quote && element.canHaveContent && !UNCLOSED.has(name)) {
        if (depth === 0) {
          quotes++;
          after = false;
          element.before(`<iglo-open ${mark}="" n="${quotes}">`, { html: true });
        }
        depth++;
        element.onEndTag((tag) => {
          depth--;
          if (depth === 0) {
            after = false;
            tag.after(`<iglo-close ${mark}="" n="${quotes}">`, { html: true });
          }
        });
      }
      return false;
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
    result.replaceAll(/<iglo-(open|close) n="(\d+)">/g, (_, edge: string, n: string) =>
      Number(n) !== quotes || after
        ? ""
        : edge === "close"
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
@media(max-width:640px){table,td,th,div,p,[style*="width"]:not(img){width:auto!important;min-width:0!important;max-width:100%!important}table *:not(pre,code){white-space:normal!important}table[width="100%"],table[style^="width:100%"],table[style*=";width:100%"]{width:100%!important}img{max-width:100%!important;min-width:0!important;height:auto!important}}`;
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
export function fallbackBody(text: string, busy: boolean) {
  const reason = busy
    ? "Too many messages were being opened at once, so this one could not be shown in full. Reload to try again. Below is its text only."
    : "This message could not be shown in full. Below is its text only; you can download the original.";
  return page(
    TEXT_SCHEME,
    `<p><em>${reason}</em></p><div class="iglo-text">${escapeHtml(text)}</div>`,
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
