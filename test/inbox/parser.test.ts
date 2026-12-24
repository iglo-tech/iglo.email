import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseInChild, parserArgument } from "@/inbox/parser";
import { TestClock } from "@/test/server/fixture";
import { ensureProductionBuild } from "@/test/production-build";
import { expectSwapped, hasSwap, takeMemory } from "@/test/swapped-memory";

// Each test starts processes, which takes long on a busy host. None of them asserts how long.
setDefaultTimeout(120_000);
const source = Buffer.from("Subject: Example\r\n\r\nOriginal body");
const script = (code: string) => [process.execPath, "-e", code];
const parser = 'import { runParser } from "@/inbox/parser"; await runParser();';

/**
 * After valid output, a child that writes to `size` MiB of private memory, moved to swap at once if
 * it has a file for its `peaks`. When it has all of it, it says so on stderr. One above the limit
 * then stays until it is killed.
 */
const greedy = (size: number, peaks?: string) => () =>
  Bun.spawn(
    script(
      parser +
        `
      ${takeMemory(size, peaks)}
      await Bun.write(Bun.stderr, "taken");
      if (${size} > 512) setInterval(() => {}, 1000);
    `,
    ),
    { stdin: source, stdout: "pipe", stderr: "pipe" },
  );

for (const swap of [false, true]) {
  const kind = swap ? "swapped out" : "resident";
  test.skipIf(swap && !hasSwap(1024))(
    `the watchdog kills a parser above 512 MiB of ${kind} memory even after valid output`,
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "iglo-parser-memory-"));
      const peaks = (name: string) => (swap ? join(directory, name) : undefined);
      try {
        const clock = new TestClock();
        expect((await parseInChild(source, clock, greedy(320, peaks("small")))).failed).toBe(false);

        const child = greedy(640, peaks("large"))();
        const kill = spyOn(child, "kill");
        const mail = parseInChild(source, clock, () => child);
        // The child has all its memory, or is dead already.
        await child.stderr.getReader().read();
        // The watchdog looks every 5 ms on this same event loop, so it has looked by then.
        await Bun.sleep(50);
        const killed = kill.mock.calls.length > 0;
        child.kill("SIGKILL");
        expect(killed).toBe(true);
        expect(await mail).toMatchObject({ failed: true, subject: "Example", text: "" });
        expect(clock.sleeping).toBe(0);
        if (swap) {
          // The small one had 192 of its 320 MiB in swap too: counted twice, it would be over 512.
          expectSwapped(join(directory, "small"), 128);
          expectSwapped(join(directory, "large"), 512);
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
}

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
