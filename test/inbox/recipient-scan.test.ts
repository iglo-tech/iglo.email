import { expect, test } from "bun:test";
import { parseMime } from "@/inbox/mime";

const local = "help@example.com";
const broken = "To: Bad <a@example.org, ";
for (const [label, field, expected] of [
  ["open bracket", "To: <a@example.org, help@example.com", true],
  ["folded Cc", "Cc: Bad <a@example.org,\r\n HELP@EXAMPLE.COM", true],
  ["malformed field", "Subject : x\r\nCc: help@example.com", true],
  ["quoted local", broken + '"help"@example.com', true],
  ["escaped quoted local", broken + String.raw`"he\lp"@example.com`, true],
  ["comment", broken + "help (desk)@example.com", true],
  [
    "nested and escaped comments",
    broken + String.raw`help (desk (one\) two)) @ (mail) example (office) . com`,
    true,
  ],
  ["fold after at", broken + "help@\r\n example.com", true],
  ["unterminated quote", broken + '"lost, help@example.com', true],
  ["unterminated comment", broken + "(lost, help@example.com", true],
  ["quoted foreign local", 'To: "help@example.com"@example.org', false],
  ["quoted display name", 'To: "help@example.com" <a@example.org>', false],
  ["nested comment", "To: a@example.org (desk (help@example.com))", false],
  ["obsolete local", "To: sales . help @ example . com", false],
  ["domain literal", "To: a@[help@example.com]", false],
] as const) {
  test("visible recipients with " + label, async () => {
    const mail = await parseMime(
      Buffer.from("From: sender@example.org\r\n" + field + "\r\n"),
      "routing",
    );
    expect(mail.failed).toBe(false);
    expect(mail.visibleRecipients?.includes(local)).toBe(expected);
  });
}

test("a quoted local part with an at sign names just one foreign address", async () => {
  const mail = await parseMime(Buffer.from('To: "help@example.com"@example.org\r\n'), "routing");
  expect(mail.visibleRecipients).toEqual(['"help@example.com"@example.org']);
});

test("visible recipients deduplicate after unquoting only plain dot-atoms", async () => {
  const mail = await parseMime(
    Buffer.from(
      'To: "HELP"@example.com, help@example.com, " help"@example.com, ""@example.com\r\n',
    ),
    "routing",
  );
  expect(mail.visibleRecipients).toEqual([local, '" help"@example.com', '""@example.com']);
});

test("obsolete dot-separated words and domain literals stay together", async () => {
  const mail = await parseMime(
    Buffer.from(broken + 'sales (desk) . "help" @ example . com, a@[IPv6:2001:db8::1]\r\n'),
    "routing",
  );
  expect(mail.visibleRecipients).toContain("sales.help@example.com");
  expect(mail.visibleRecipients).toContain("a@[ipv6:2001:db8::1]");
  expect(mail.visibleRecipients).not.toContain(local);
});

async function measure(bytes: Buffer) {
  const before = process.cpuUsage();
  const mail = await parseMime(bytes, "routing");
  const elapsed = process.cpuUsage(before);
  expect(mail.visibleRecipients).toContain(local);
  return elapsed.user + elapsed.system;
}

const median = (samples: Array<number>) => samples.sort((a, b) => a - b)[2]!;

test("unmatched comment openers scale linearly through a 1 MiB header", async () => {
  const tail = ' "help"@example.com\r\n';
  const header = (size: number) =>
    Buffer.from(broken + "(".repeat(size - broken.length - tail.length) + tail);
  const small = header(256 * 1024);
  const large = header(1024 * 1024);
  await measure(small);
  const short = [];
  const long = [];
  for (let i = 0; i < 5; i++) {
    short.push(await measure(small));
    long.push(await measure(large));
  }

  expect(median(long)).toBeLessThan(10 * median(short));
});
