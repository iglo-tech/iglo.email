import { expect, test } from "bun:test";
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
  ["a domain without DMARC", { spf: "PASS", dkim: "FAIL", dmarc: "GRAY" }, "unconfirmed"],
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
