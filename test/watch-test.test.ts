// The watch over a whole test, on a run of its own: a test that hangs has to fail.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const never = "new Promise(() => { setInterval(() => {}, 1000); })";

test("a hang is told by its name, or ends the test, and the next test runs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "iglo-watch-test-"));
  try {
    writeFileSync(
      join(directory, "hangs.test.ts"),
      `import { afterEach, beforeEach, test } from "bun:test";
import { watchTest } from ${JSON.stringify(resolve(import.meta.dir, "watch-test.ts"))};
let watch;
let closed = 0;
beforeEach(() => { watch = watchTest({ idleMs: 1000, onStall: () => console.log("let go") }); });
afterEach(async () => {
  if (++closed === 3) {
    await watch.named("the close", () => ${never}).catch((error) => console.log(String(error)));
  }
  watch.stop();
});
test("named", async () => {
  try { await watch.named("GET /slow", () => ${never}); } finally { console.log("finally"); }
});
test("polled", () => watch.until("the queue", async () => {
  await watch.named("GET /queue", async () => {});
  return false;
}));
test("bare", () => ${never});
test("healthy", async () => {
  for (let i = 0; i < 6; i++) await watch.named("a step", () => Bun.sleep(300));
});
`,
    );
    const child = Bun.spawn([process.execPath, "test", "--timeout=25000", "./hangs.test.ts"], {
      cwd: directory,
      env: { PATH: process.env.PATH ?? "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(await child.exited, err).toBe(1);
    expect(err).toMatch(/hangs, no progress .*\(0 steps; waiting for GET \/slow\)/);
    expect(err).toMatch(/hangs, no progress .*waiting for the queue/);
    expect(err).toMatch(/hangs, no progress .*waiting for something it awaits itself/);
    expect(out).toMatch(/hangs, no progress .*waiting for the close/);
    expect(out).toContain("finally");
    expect(out.match(/let go/g)).toHaveLength(4);
    expect(err.match(/^\(fail\)/gm)).toHaveLength(3);
    expect(err).toContain("1 pass");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
