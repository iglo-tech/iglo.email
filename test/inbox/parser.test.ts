import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseInChild, parserArgument } from "@/inbox/parser";
import { TestClock } from "@/test/server/fixture";
import { ensureProductionBuild } from "@/test/production-build";

const source = Buffer.from("Subject: Example\r\n\r\nOriginal body");
const script = (code: string) => [process.execPath, "-e", code];
const parser = 'import { runParser } from "@/inbox/parser"; await runParser();';

test("the RSS watchdog kills a parser above 512 MiB even after valid output", async () => {
  const root = mkdtempSync(join(tmpdir(), "inbox-rss-"));
  const file = join(root, "page");
  try {
    // Each mapping counts toward Linux RSS while sharing the same 1 MiB of physical pages.
    writeFileSync(file, Buffer.alloc(1024 * 1024, 1));
    const clock = new TestClock();
    const command = (count: number) =>
      script(
        parser +
          `
      const maps = [];
      let sum = 0;
      for (let i = 0; i < ${count}; i++) {
        const bytes = Bun.mmap(${JSON.stringify(file)}, { shared: false });
        maps.push(bytes);
        for (let j = 0; j < bytes.length; j += 4096) sum += bytes[j];
      }
      if (!sum) process.exit(1);
      if (maps.length > 512) setTimeout(() => process.exit(maps.length ? 0 : 1), 2000);
    `,
      );
    expect((await parseInChild(source, clock, command(320))).failed).toBe(false);
    expect(await parseInChild(source, clock, command(520))).toMatchObject({
      failed: true,
      subject: "Example",
      text: "",
    });
    expect(clock.sleeping).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the production executable parses mail on stdin", async () => {
  await ensureProductionBuild();
  const executable = resolve(import.meta.dir, "../../dist/iglo.email");
  const mail = await parseInChild(source, new TestClock(), [executable, parserArgument]);
  expect(mail.failed).toBe(false);
  expect(mail.text.trim()).toBe("Original body");
});

test("a missing parser and invalid output both preserve safe headers", async () => {
  for (const command of [
    [join(tmpdir(), crypto.randomUUID())],
    script('process.stdout.write("not a parsed email")'),
  ]) {
    expect(await parseInChild(source, new TestClock(), command)).toMatchObject({
      subject: "Example",
      failed: true,
      text: "",
    });
  }
});

test("a parser that exits nonzero cannot supply the message even with valid output", async () => {
  for (const code of [0, 1]) {
    const mail = await parseInChild(
      source,
      new TestClock(),
      script(parser + "process.exit(" + code + ");"),
    );
    expect(mail.failed).toBe(code !== 0);
    expect(mail.text.trim()).toBe(code === 0 ? "Original body" : "");
  }
});

test("the parser inherits no parent HOME or test flags", async () => {
  expect(process.env.IGLO_TEST_FAST_PASSWORD_HASH).toBe("1");
  const command = script(
    "if(process.env.HOME || process.env.IGLO_TEST_FAST_PASSWORD_HASH) process.exit(1);" + parser,
  );
  const mail = await parseInChild(source, new TestClock(), command);
  expect(mail.failed).toBe(false);
  expect(mail.text.trim()).toBe("Original body");
});
