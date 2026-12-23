import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseInChild, parserArgument } from "@/inbox/parser";
import { TestClock } from "@/test/server/fixture";
import { ensureProductionBuild } from "@/test/production-build";

// Each test starts processes, which takes long on a busy host. None of them asserts how long.
setDefaultTimeout(120_000);
const source = Buffer.from("Subject: Example\r\n\r\nOriginal body");
const script = (code: string) => [process.execPath, "-e", code];
const parser = 'import { runParser } from "@/inbox/parser"; await runParser();';

/**
 * After valid output, a child that writes to `size` MiB of private memory. With `swap` it asks the
 * kernel to move each piece to swap at once; without swap space that changes nothing. It says
 * so on stderr when it has all of it. One above the limit then stays until it is killed.
 */
const greedy = (size: number, swap: boolean) => () =>
  Bun.spawn(
    script(
      parser +
        `
      import { dlopen } from "bun:ffi";
      const libc = dlopen("libc.so.6", {
        mmap: { args: ["u64", "u64", "i32", "i32", "i32", "i64"], returns: "ptr" },
        memset: { args: ["ptr", "i32", "u64"], returns: "ptr" },
        madvise: { args: ["ptr", "u64", "i32"], returns: "i32" },
      }).symbols;
      const [READ_WRITE, PRIVATE_ANONYMOUS, MADV_PAGEOUT] = [3, 0x22, 21];
      const piece = 16 * 1024 * 1024;
      for (let taken = 0; taken < ${size}; taken += 16) {
        const at = libc.mmap(0, piece, READ_WRITE, PRIVATE_ANONYMOUS, -1, 0);
        libc.memset(at, 1, piece);
        if (${swap}) libc.madvise(at, piece, MADV_PAGEOUT);
      }
      await Bun.write(Bun.stderr, "taken");
      if (${size} > 512) setInterval(() => {}, 1000);
    `,
    ),
    { stdin: source, stdout: "pipe", stderr: "pipe" },
  );

test.each([
  ["resident", false],
  ["swapped out", true],
] as const)(
  "the watchdog kills a parser above 512 MiB of %s memory even after valid output",
  async (_, swap) => {
    const clock = new TestClock();
    expect((await parseInChild(source, clock, greedy(320, swap))).failed).toBe(false);

    const child = greedy(640, swap)();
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
  },
);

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
