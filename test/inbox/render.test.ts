// B192c: the message renderer without a browser: what it lets through, and SES's reply. The browser
// proof is test/e2e/specs/inbox-document.e2e.js.
import { expect, test } from "bun:test";
// @ts-expect-error The corpus is plain JavaScript, shared with the Playwright specs.
import { corpus } from "@/test/e2e/hostile-html.js";
// @ts-expect-error Plain JavaScript, shared with the Playwright specs.
import { fuzz, selfClosed } from "@/test/inbox/hostile-markup.js";
import { documentBody, documentPage, sanitizeFragment } from "@/inbox/render";
import { sesAcceptance } from "@/inbox/ses";
import { asBody } from "@/test/read-body";

const page = async (html: string, images = false, text = "") =>
  documentPage(documentBody({ html, text, inline: new Map() }), images).text();
const body = (document: string) => document.slice(document.indexOf("<body>") + 6);
/** Elements that join their neighbours into a tag when they are removed. */
const joined = [
  "<<!-- -->img src=x onerror=alert(1)>",
  "<<svg></svg>img src=x onerror=alert(1)>",
  "<p><<form></form>script>alert(1)</script>",
];
const hostile = [...asBody<Array<string>>(Object.values(corpus).flat()), ...joined];
const RUNS =
  /^(?:script|iframe|frame|object|embed|base|meta|form|svg|math|link)(?: |$)| (?:on[a-z]+|srcdoc)=| \w+=\s*javascript:/i;
/** Every element as a parser sees it: markup inside a style or a title is only text. */
function elements(html: string) {
  const found: Array<string> = [];
  new HTMLRewriter()
    .on("*", {
      element(element) {
        const attributes = [...element.attributes].map(
          ([name, value]) => ` ${name}=${value.trimStart().slice(0, 11)}`,
        );
        found.push(element.tagName + attributes.join(""));
      },
    })
    .transform(html);
  return found;
}
const policy = (images: boolean) =>
  documentPage("", images).headers.get("content-security-policy") ?? "";
const nonce = (value: string) => /'nonce-([^']+)'/.exec(value)?.[1];

test("nothing that runs survives, and cleaning again changes nothing", async () => {
  expect(hostile.length).toBeGreaterThan(20);
  for (const html of hostile) {
    for (const cleaned of [body(await page(html, true)), sanitizeFragment(html)]) {
      expect(elements(cleaned).filter((element) => RUNS.test(element))).toEqual([]);
    }
    const once = sanitizeFragment(html);
    expect(sanitizeFragment(once)).toBe(once);
  }
});

const TAGS = new Set(
  `a abbr acronym address article aside b bdi bdo big blockquote br caption center cite code col
colgroup dd del details dfn dir div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header
hgroup hr i img ins kbd li main mark menu nav nobr ol p pre q rp rt ruby s samp section small span
strike strong style sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr`.split(
    /\s+/,
  ),
);
const ATTRIBUTES =
  /^(?: (?!on|src(?:doc|set)|href|src|background)[a-z-]+(?:="[^"<>]*")?| (?:href|src|background)="(?:https:|mailto:|data:image)[^"<>]*")*$/;
/** Every `<` that does not begin a tag the sanitizer may write. */
function stray(html: string) {
  return html
    .split("<")
    .slice(1)
    .filter((rest) => {
      const tag = /^(?:\/([a-z0-9]+)|([a-z0-9]+)((?: [a-z-]+(?:="[^"<>]*")?)*))>/.exec(rest);
      return !tag || !TAGS.has(tag[1] ?? tag[2] ?? "") || !ATTRIBUTES.test(tag[3] ?? "");
    });
}
test("every < of the output begins a tag the sanitizer wrote, whatever a style hides", async () => {
  for (const html of asBody<Array<string>>(selfClosed)) {
    const shown = body(await page(html));
    expect({ html, stray: stray(shown) }).toEqual({ html, stray: [] });
    expect(shown).toContain("<p>Hello</p>");
    expect(shown).toContain("<p>there</p>");
    expect(sanitizeFragment(html)).toBe("<p>Hello</p><p>there</p>");
  }
  const random = asBody<(count: number, seed: number) => Array<string>>(fuzz);
  for (const html of random(4000, 192)) {
    const shown = body(documentBody({ html, text: "", inline: new Map() }));
    // A link without a target came from the message as it was.
    const links = shown.match(/<a [^>]* href="[a-z][^>]*>/g) ?? [];
    expect({
      html,
      stray: stray(shown),
      links: links.filter((a) => !a.includes(' rel="')),
    }).toEqual({ html, stray: [], links: [] });
    expect(sanitizeFragment(html, false)).not.toContain("<div data-quote");
    const kept = sanitizeFragment(html);
    expect({ html, stray: stray(kept), style: kept.includes("<style") }).toEqual({
      html,
      stray: [],
      style: false,
    });
  }
});

test("ordinary markup is still shown: comments, old style wrappers, repeated attributes", async () => {
  const html = `<!DOCTYPE html PUBLIC "x"><?xml:namespace prefix = o /><html><head><title>T</title><style type="text/css"><!-- .a > b { color: red } @media (width<600px) { p { margin: 0 } } --></style></head><body bgcolor="#fff"><![if !mso]><!--[if mso]><p>no</p><![endif]--><P CLASS=a class=b>1 < 2 <o:p>&nbsp;</o:p></P ><table><tr><td background="javascript:1" background="javascript:2" width=600>x</b></td x></tr></table><![endif]></body></html>`;
  const shown = body(await page(html, false, "text only"));
  expect(shown.replaceAll(/\s+/g, " ")).toBe(
    String.raw`<style> .a > b { color: red } @media (width\3c 600px) { p { margin: 0 } } </style><div bgcolor="#fff"><p class="a">1 &lt; 2 &nbsp;</p><table><tr><td width="600">x</b></td></tr></table></div>`,
  );
});

const NEWSLETTER = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN"><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Winter news</title><meta charset="utf-8"><!--[if mso]><style>td{font-family:Arial}</style><![endif]--><style type="text/css">body{margin:0} .btn a{color:#fff} td > p{margin:0}
@media only screen and (max-width:600px){.w{width:100%!important}}</style></head><body><STYLE><!-- .late{color:red} --></STYLE><table class="w" width="600"><tr><td><p>Hello customer</p><span class="btn"><a href="https://shop.example/buy"><button type="button">Buy now</button></a></span></td></tr></table></body></html>`;
test("a newsletter keeps its styles when shown, and leaves none of them in a quote", async () => {
  const shown = body(await page(NEWSLETTER));
  expect(shown).toContain(".btn a{color:#fff}");
  expect(shown).toContain(">Buy now</a>");
  for (const written of [true, false]) {
    expect(sanitizeFragment(NEWSLETTER, written)).toBe(
      '<table><tr><td><p>Hello customer</p><span><a href="https://shop.example/buy">Buy now</a></span></td></tr></table>',
    );
  }
  expect(sanitizeFragment("<p>Hello</p><style>p{color:red}")).toBe("<p>Hello</p>");
});

test("an end tag that runs into the next tag is no reason to show source", async () => {
  const html = "<div><b>One</b></div<br><p>Two</p></p <i>three</i>";
  for (const cleaned of [body(await page(html, false, "text only")), sanitizeFragment(html)]) {
    expect(cleaned).toContain("<b>One</b>");
    expect(cleaned).toContain("<p>Two</p>");
    expect(cleaned).toContain("three");
    expect(stray(cleaned)).toEqual([]);
  }
});

test("a tag of the message's own cannot pass inside an end tag's attribute", async () => {
  for (const own of ['<a href="https://e.example/">x</a>', '<div data-quote="">x</div>']) {
    const html = `<p>One</p></x a='>${own}'><p>Two</p>`;
    const shown = body(await page(html, false, "text only"));
    for (const cleaned of [shown, sanitizeFragment(html), sanitizeFragment(html, false)]) {
      expect(cleaned).toMatch(/^<p>One<\/p>x(?:<\/a>|<\/div>)'><p>Two<\/p>$/);
    }
  }
});

test("what a newsletter hides stays out of a quote, and what follows stays in", () => {
  const seen = "<p>Hello</p>";
  for (const style of [
    "display:none",
    "display: none !important; mso-hide:all",
    "font-size:0;max-height:0px;overflow:hidden",
    "height:0;overflow:hidden",
    "opacity:0",
    "opacity:0.0;color:transparent",
    "visibility:hidden",
  ]) {
    for (const hidden of [
      `<div style="${style}">In <b>short</b><div>more</div></div>`,
      `<span style="${style}">In short</span>`,
      `<table style="${style}"><tr><td>In short</td></tr></table>`,
    ]) {
      expect(sanitizeFragment(hidden + seen, false)).toBe(seen);
      expect(sanitizeFragment(hidden + seen)).toContain("short");
    }
    // A paragraph may never end; the next one is not hidden with it.
    for (const end of ["</p>", ""]) {
      const html = `<p style="${style}">In <b>short</b>${end}${seen}`;
      expect(sanitizeFragment(html, false)).toBe(`<p>${end}${seen}`);
    }
  }
  for (const style of [
    "display:none;display:block",
    "font-size:0",
    "opacity:0.9",
    "max-height:0",
    "height:0.5em;overflow:hidden",
  ]) {
    expect(sanitizeFragment(`<div style="${style}">x</div>`, false)).toBe("<div>x</div>");
  }
});

test("an answer below a quote in a paragraph that never ends stays in sight", async () => {
  const html = '<p>Hi</p><p class="gmail_quote">On Monday Ana wrote<p>My answer</p>';
  expect(body(await page(html))).not.toContain("<details");
});

test("an element that cannot have content neither fails nor opens a quote", async () => {
  for (const html of [
    '<p>Hi</p><br class="gmail_quote"><p>there</p>',
    '<p>Hi</p><img class="gmail_quote"><p>there</p>',
    "<p>Hi</p><svg><title/></svg><p>there</p>",
    "<p>Hi</p><svg><style/></svg><p>there</p>",
  ]) {
    const document = body(await page(html));
    expect(document).toContain("<p>there</p>");
    expect(document).not.toContain("<details");
    expect(sanitizeFragment(html)).toContain("<p>there</p>");
  }
});

test("marks and cell spans stay in what the user writes, and marks not in a quote", () => {
  const cells =
    '<table><tr><td colspan="2" rowspan=" 03 ">a</td><th colspan="9999">b</th><td colspan="0" rowspan="-1">c</td><td colspan="1e3">d</td></tr></table>';
  const kept =
    '<table><tr><td colspan="2" rowspan="3">a</td><th colspan="1000">b</th><td>c</td><td>d</td></tr></table>';
  const html = `<div data-signature="">S</div><p colspan="2" data-quote="">p</p><div data-quote="x">x</div><div data-quote="" onclick="x()">${cells}<script>1</script></div>`;
  expect(sanitizeFragment(html)).toBe(
    `<div data-signature="">S</div><p>p</p><div>x</div><div data-quote="">${kept}</div>`,
  );
  expect(sanitizeFragment(html, false)).toBe(`<div>S</div><p>p</p><div>x</div><div>${kept}</div>`);
});

test("links end before punctuation, and inline images are found in styles", async () => {
  const text = body(await page("", false, "See (https://example.com/a?b=1). Or ana@example.net!"));
  expect(text).toContain('(<a href="https://example.com/a?b=1"');
  expect(text).toContain("</a>). Or <a");
  const inline = new Map([["logo@x", "data:image/png;base64,AA=="]]);
  const html = `<p style="background:url( 'cid:logo@x' )">a</p><p style="background:url(cid:other)">b</p>`;
  const shown = documentBody({ html, text: "", inline });
  expect(shown).toContain("data:image/png;base64,AA==");
  expect(shown).toContain("background:none");
});

test("the document's policy: its own script by nonce, a sandbox, images only when asked", async () => {
  expect(policy(false)).toContain("sandbox allow-scripts");
  expect(policy(false)).not.toContain("allow-same-origin");
  expect(policy(false)).not.toContain("https:");
  expect(policy(true)).toMatch(/img-src[^;]*https:/);
  expect(nonce(policy(false))).toBeTruthy();
  expect(nonce(policy(false))).not.toBe(nonce(policy(false)));
});

test("a flood of tags is shown as text, quickly", async () => {
  const document = await page("<b>x".repeat(300_000), false, "x".repeat(300_000));
  expect(body(document)).not.toContain("<b>");
  expect(body(document)).toContain("xxx");
});

test("only an SES endpoint's reply names the id recipients see", () => {
  const id = "0100018f1c2d3e4f-0a1b2c3d-1111-2222-3333-444455556666-000000";
  const visible = (host: string, reply = `250 Ok ${id}`) =>
    sesAcceptance(reply, host)?.visibleId ?? null;
  expect(visible("email-smtp.us-east-1.amazonaws.com")).toBe(`<${id}@email.amazonses.com>`);
  expect(visible("email-smtp.eu-west-1.amazonaws.com")).toBe(`<${id}@eu-west-1.amazonses.com>`);
  expect(visible("EMAIL-SMTP-FIPS.us-west-2.amazonaws.com")).toBe(
    `<${id}@us-west-2.amazonses.com>`,
  );
  expect(visible("vpce-0a1b-2c3d.email-smtp.eu-central-1.vpce.amazonaws.com")).toBe(
    `<${id}@eu-central-1.amazonses.com>`,
  );
  expect(visible("smtp.example.com")).toBeNull();
  expect(visible("email-smtp.eu-west-1.amazonaws.com.example.net")).toBeNull();
  expect(visible("email-smtp.eu-west-1.amazonaws.com", "250 2.0.0 Queued")).toBeNull();
});
