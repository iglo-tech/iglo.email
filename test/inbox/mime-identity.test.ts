import { expect, test } from "bun:test";
import { parseMime } from "@/inbox/mime";

async function identity(parameters: string, bytes: Buffer) {
  const mail = await parseMime(
    Buffer.from(
      "Message-ID: <text@example.org>\r\nContent-Type: text/plain" +
        parameters +
        "\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
        bytes.toString("base64"),
    ),
  );
  expect(mail.identity).not.toBeNull();
  return mail.identity;
}

test("every decoded text byte matters except permitted line endings", async () => {
  for (const charset of [
    "",
    "us-ascii",
    "utf-8",
    "iso-8859-2",
    "windows-1252",
    "utf-16le",
    "utf-16be",
    "shift_jis",
    "koi8-r",
    "iso-2022-jp",
    "euc-kr",
    "gb2312",
    "gbk",
    "gb18030",
    "big5",
    "unknown",
    "utf-32",
  ]) {
    const params = charset ? "; charset=" + charset : "";
    const exact = ["utf-16le", "utf-16be", "unknown", "utf-32"].includes(charset);
    const key = (body: string) => identity(params, Buffer.from(body));
    const original = Buffer.from("A\rB\nC \tZ");
    const first = await identity(params, original);
    for (let i = 0; i < original.length; i++) {
      for (let byte = 0; byte < 256; byte++) {
        if (byte === original[i]) {
          continue;
        }
        const changed = Buffer.from(original);
        changed[i] = byte;
        expect(await identity(params, changed)).not.toBe(first);
      }
    }
    for (const [a, b] of [
      ["A\r\nB", "A\nB"],
      ["A\n", "A"],
      ["A\r\n", "A"],
    ] as const) {
      expect((await key(a)) === (await key(b))).toBe(!exact);
    }
    for (const suffix of ["\r", " ", "\t", "\n\n"]) {
      expect(await key("A" + suffix)).not.toBe(await key("A"));
    }
  }
});

test("each declared text parameter matters, including absence, except for case and quotes", async () => {
  const body = Buffer.from("Example");
  for (const [key, a, b] of [
    ["charset", "utf-8", "iso-8859-1"],
    ["format", "fixed", "flowed"],
    ["delsp", "no", "yes"],
  ] as const) {
    const declared = await identity("; " + key + "=" + a, body);
    expect(await identity("", body)).not.toBe(declared);
    expect(await identity("; " + key + "=" + b, body)).not.toBe(declared);
    expect(await identity("; " + key + '="' + a.toUpperCase() + '"', body)).toBe(declared);
  }
});
