import { expect, test } from "bun:test";
import { parseMime } from "@/inbox/mime";
import { shownMarkup } from "@/inbox/render";
import { linksOf, senderReport } from "@/inbox/sender";

const report = (
  from: string,
  verdicts: Parameters<typeof senderReport>[1],
  name = "",
  replyTo: Array<string> = [],
) =>
  senderReport(
    { from: { name, address: from }, reply_to: replyTo.map((address) => ({ name: "", address })) },
    verdicts,
  );
const parsed = (head: string) =>
  parseMime(new TextEncoder().encode(`${head}\r\nSubject: Hi\r\n\r\nHi\r\n`));
const pass = { spf: "PASS", dkim: "PASS", dmarc: "PASS" };

test.each([
  ["a borrowed address whose server may not send for it", { spf: "FAIL", dmarc: "FAIL" }, "forged"],
  ["a softly failed server", { spf: "SOFTFAIL", dkim: "GRAY", dmarc: "FAIL" }, "forged"],
  ["a domain that asks to refuse it", { spf: "PASS", dmarc: "FAIL", policy: "REJECT" }, "forged"],
  [
    "a broken forward that kept its signature",
    { spf: "FAIL", dkim: "PASS", dmarc: "FAIL" },
    "unverified",
  ],
  ["checks of another domain only", { spf: "PASS", dkim: "PASS", dmarc: "FAIL" }, "unverified"],
  ["checks without a result", { spf: "GRAY", dkim: "GRAY", dmarc: "GRAY" }, "unverified"],
  ["a domain without DMARC", { spf: "PASS", dkim: "GRAY", dmarc: "GRAY" }, "unconfirmed"],
  ["a failed check without DMARC", { spf: "PASS", dkim: "FAIL", dmarc: "GRAY" }, "unverified"],
  ["DMARC alone", { dmarc: "PASS" }, "verified"],
  ["no checks", {}, "unchecked"],
] as const)("%s", (_, verdicts, level) => {
  expect(report("billing@shop.example", verdicts).level).toBe(level);
});

test("a name that shows somebody else is called out even when the address is proven", () => {
  expect(report("x@evil.example", pass, "PayPal Support")).toMatchObject({
    level: "suspicious",
    claims: "PayPal",
    domain: "evil.example",
  });
  expect(report("x@evil.example", pass, "service@bank.example")).toMatchObject({
    level: "suspicious",
    claims: "service@bank.example",
  });
  expect(report("service@mail.paypal.com", pass, "PayPal")).toMatchObject({
    level: "verified",
    claims: null,
  });
  expect(report("news@mail.shop.example", pass, "team@shop.example").level).toBe("verified");
  // The stronger finding wins.
  expect(report("x@evil.example", { spf: "FAIL", dmarc: "FAIL" }, "PayPal").level).toBe("forged");
});

test("answers that go to another site are named, those to the same site are not", () => {
  expect(report("a@shop.co.uk", pass, "", ["b@other.co.uk"]).reply_to).toBe("b@other.co.uk");
  expect(report("a@mail.shop.co.uk", pass, "", ["b@shop.co.uk"]).reply_to).toBeNull();
  expect(report("a@shop.com.", pass, "", ["b@other.com."]).reply_to).toBe("b@other.com.");
  expect(report("", {}).domain).toBe("");
});

test("links are counted by host, and words that name another site are disguised", () => {
  const links = linksOf(
    [
      '<a href="https://a.example/1?x=1&amp;y=2">Pay</a>',
      '<a href="https://a.example/2">https://<b>bank.example</b>/login</a>',
      '<a href="https://www.shop.com">shop.com</a>',
      '<a href="https://nodejs.org">Node.js</a>',
      '<a href="https://xn--pypal-4ve.com">paypal.com</a>',
      '<a href="mailto:a@b.example">a@b.example</a><a name="x">no link</a>',
    ].join(""),
  );
  expect(links.hosts[0]).toEqual({ host: "a.example", count: 2 });
  expect(links.hosts.map(({ host }) => host)).toEqual([
    "a.example",
    "www.shop.com",
    "nodejs.org",
    "xn--pypal-4ve.com",
  ]);
  expect(links.disguised).toEqual([
    { shown: "bank.example", host: "a.example" },
    { shown: "paypal.com", host: "xn--pypal-4ve.com" },
  ]);
});

test.each([
  ["Pay\u200BPal", "PayPal"],
  ["service@\u200Bbank.com", "service@bank.com"],
  ["service\uFF20paypa1.com", "service@paypa1.com"],
  ["openai.com Billing", "openai.com"],
  ["security@bank.info.pl", "security@bank.info.pl"],
  ["PayPal™", "PayPal"],
  ["X.com Security", "X.com"],
  ["P\u0430yPal", "PayPal"],
  ["PayPa\u04C0", "PayPal"],
  ["Micr\u{1D6D0}s\u{1D6D0}ft", "Microsoft"],
  ["P\u{1D6FC}yPal", "PayPal"],
  ["G\u03C3\u03C3gle", "Google"],
  ["Pa\u03B3Pal", "PayPal"],
  ["Micr\u0585s\u0585ft", "Microsoft"],
  ["Micr\u2C9Fs\u2C9Fft", "Microsoft"],
  ["\u13AApple", "Apple"],
  ["\u0410\u0440\u0440\u04CF\u0435 Support", "Apple"],
  ["\u0410\u0440\u0440\u0406\u0435", "Apple"],
  ["\u0420\u0430\u0443\u0420\u0430\u04CF", "PayPal"],
  ["\u0396\u039F\u0397\u039F", "Zoho"],
  ["\uA4EE\uA4D1\uA4D1\uA4E1\uA4F0", "Apple"],
  ["PayPaI", "PayPal"],
  ["Micr0soft", "Microsoft"],
  ["App1e", "Apple"],
  ["Gi\u0442Hub", "Gi\u0442Hub"],
  ["Git\u13BBub", "Git\u13BBub"],
  ["Mi\u03F2rosoft", "Mi\u03C2rosoft"],
  ["\u03F9isco", "\u03A3isco"],
  ["Pa\u04AFPal", "Pa\u04AFPal"],
  ["Mic\u0433osoft", "Mic\u0433osoft"],
])("the name %j is read as it looks", (name, claims) => {
  expect(report("x@evil.info.pl", pass, name)).toMatchObject({ level: "suspicious", claims });
});

test("names of products, people and the sender's own sites claim nothing", () => {
  for (const name of [
    "Node.js Weekly",
    "Dr. Smith",
    "J.de Vries",
    "A.J.de Vries",
    "Grupo Modelo S.A.de C.V.",
    "IFN-\u03B3",
    "Олег Support",
    "Павел Горшков",
    "Γιώργος Παπαδόπουλος",
    "Zażółć",
    "\u30BD\u30CB\u30FCStore",
    "ร้านApple1",
    "APPIE",
    "Ben 10",
    "\u00B5Torrent",
    "\u0394x",
    "Prof.Dr. Nowak",
    "Shop.com",
    "www.shop.com",
  ]) {
    expect(report("news@mail.shop.com", pass, name).level).toBe("verified");
  }
  expect(report("service@paypal.de", pass, "PayPal").level).toBe("verified");
  expect(report("no-reply@teams.mail.microsoft", pass, "Microsoft Teams").level).toBe("verified");
});

test("nothing is confirmed without exactly one sender", () => {
  expect(report("", pass).level).toBe("unverified");
  expect(report("", { spf: "PASS", dmarc: "GRAY" }).level).toBe("unverified");
  expect(report("a@shop.example", { ...pass, unclear_sender: true })).toMatchObject({
    level: "unverified",
    unclear_sender: true,
  });
});

const long = `X-Long: ${"a".repeat(300 * 1024)}`;
test.each([
  "From: billing@openai.example, x@evil.test",
  "From: billing@openai.example\r\nFrom: x@evil.test",
  "From: billing@openai.example\r\nFrom : x@evil.test",
  "From: billing@openai.example., x@evil.test",
  'From: billing@"openai.example", x@evil.test',
  "From: <billing@openai..example>, x@evil.test",
  "From: billing@openai.example.",
  "From: x@evil.test, OpenAI <billing@openai.example>",
  "From: Team: x@evil.test, billing@openai.example;",
  'From: (" ) x@evil.test, (") <billing@openai.example>',
  "From: <billing@openai.example> <x@evil.test>",
  `From: billing@openai.example\r\n${long}\r\nFrom: x@evil.test`,
  `From: billing@openai.example, "${"a".repeat(5000)}" <x@evil.test>\r\n${long}`,
  "From: Shop",
  "X-None: 1",
  "From: OpenAI <billing@openai.example>\r\nX\r\nFrom: x@evil.test",
  "From: OpenAI <billing@openai.example>\r\n<!--\r\nFrom: x@evil.test\r\nX-A: -->",
  "X-A: 1\rFrom: x@evil.test\r\nFrom: OpenAI <billing@openai.example>",
  "From: OpenAI <billing@openai.example>\r\r\nFrom: x@evil.test",
  "From: OpenAI <billing@openai.example>\r\nX-A: 1\n\nX-B: 1\r\nFrom: x@evil.test",
  "From: OpenAI <billing@openai.example>\r\nFrom\0: x@evil.test",
  "From: OpenAI <billing@openai.example>\r\nF\0rom: x@evil.test",
  "From: OpenAI <billing@openai.example>\r\nFrom\v: x@evil.test",
  "From: OpenAI <billing@openai.example>\r\n\vFrom: x@evil.test",
  "From: OpenAI <billing@openai.example>\r\n\u00A0From: x@evil.test",
  "From: OpenAI (<x@evil.test>) <billing@openai.example>",
  `From: "${"a".repeat(600)} <x@evil.test>, " <billing@openai.example>`,
  String.raw`From: \"a<x@evil.test>,"<billing@openai.example>`,
])("%.60j is not read as one sender", async (from) => {
  expect((await parsed(from)).unclearSender).toBeTrue();
});

test.each([
  "From: jane@acme.example",
  "From: <jane@acme.example>",
  "From: Jane Doe <jane@acme.example>",
  "From: Doe, Jane <jane@acme.example>",
  String.raw`From: "Doe, Jane \"JD\"" <jane@acme.example>`,
  'From: "jane@acme.example" <jane@acme.example>',
  "From: jane@acme.example <jane@acme.example>",
  "From: Jane @ Acme <jane@acme.example>",
  "From: jane@acme <jane@acme.example>",
  "From: =?utf-8?Q?Jane_@_Acme?= <jane@acme.example>",
  "From: =?utf-8?Q?team@acme.example?=\r\n =?utf-8?B?xbzDs8WCdw==?= <jane@acme.example>",
  "From: jane@acme.example (Jane, of Acme)",
  "From: Zażółć <jane@żółw.example>",
  "From: Jane <Jane.Doe+News@Mail-1.ACME.example>",
  "From: Jane\r\n <jane@acme.example>\r\nX-From: a@b.example\r\nbroken line",
])("%j is read as one sender", async (from) => {
  expect((await parsed(from)).unclearSender).toBeFalse();
});

test("a From in the body of an ordinary message changes nothing", async () => {
  for (const end of ["\r\n", "\n"]) {
    const lines = [
      "From: Jane <jane@acme.example>",
      "Subject: Fwd",
      "",
      "From: x@evil.test",
      "",
      "",
    ];
    const { unclearSender } = await parseMime(new TextEncoder().encode(lines.join(end)));
    expect(unclearSender).toBeFalse();
  }
});

test("an odd From field is read in time", async () => {
  for (const run of ['"', "(", "=?a?q?", "a.", "<", "x ", "a@a."]) {
    const started = performance.now();
    await parsed(`From: ${run.repeat(50_000 / run.length)}`);
    expect(performance.now() - started, run).toBeLessThan(5000);
  }
});

const shown = (words: string) =>
  linksOf(`<a href="https://evil.example">${words}</a>`).disguised.map((link) => link.shown);
test("words hidden behind entities, odd dots and national endings still name a site", () => {
  for (const words of [
    "paypal&#46;com",
    "&nbsp;paypal.com&nbsp;",
    "pay&shy;pal.com",
    "paypal.com.",
    "paypal&period;com",
    "paypal&ZeroWidthSpace;.com",
    "paypal&NoBreak;.com",
    "https:&sol;&sol;paypal.com",
    "paypal.com<style>x{}</style>",
    "paypal\u3002com",
  ]) {
    expect(shown(words), words).toEqual(["paypal.com"]);
  }
  expect(shown("mojbank.cz")).toEqual(["mojbank.cz"]);
  expect(shown("allegro.fr")).toEqual(["allegro.fr"]);
  expect(shown("readme.md")).toEqual([]);
  expect(linksOf('<a href="https://evil.github.io">bank.github.io</a>').disguised).toEqual([
    { shown: "bank.github.io", host: "evil.github.io" },
  ]);
});

test("markup that cannot be cleaned has the links of the text shown instead", () => {
  const broken = '<a href="https://evil.example">x</a><svg><![CDATA[';
  expect(linksOf(shownMarkup(broken, "see https://evil.example/now")).hosts).toEqual([
    { host: "evil.example", count: 1 },
  ]);
});
