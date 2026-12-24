// The watch over a whole test, on a run of its own: a test that hangs has to fail.
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LAST_RESORT_MS } from "@/test/progress";

// Each run below ends its own tests.
setDefaultTimeout(LAST_RESORT_MS);

const watchTest = JSON.stringify(resolve(import.meta.dir, "watch-test.ts"));
const never = "new Promise(() => { setInterval(() => {}, 1000); })";

/** Runs `source` as a test file and returns what it printed. It has to fail. */
async function failing(source: string) {
  const directory = mkdtempSync(join(tmpdir(), "iglo-watch-test-"));
  try {
    writeFileSync(join(directory, "hangs.test.ts"), source);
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
    return { out, err };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a hang is told by its name, or ends the test, and the next test runs", async () => {
  const { out, err } = await failing(`import { afterEach, beforeEach, test } from "bun:test";
import { watchTest } from ${watchTest};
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
`);
  expect(err).toMatch(/hangs, no progress .*\(0 steps; waiting for GET \/slow\)/);
  expect(err).toMatch(/hangs, no progress .*waiting for the queue/);
  expect(err).toMatch(/hangs, no progress .*waiting for something it awaits itself/);
  expect(out).toMatch(/hangs, no progress .*waiting for the close/);
  expect(out).toContain("finally");
  expect(out.match(/let go/g)).toHaveLength(4);
  expect(err.match(/^\(fail\)/gm)).toHaveLength(3);
  expect(err).toContain("1 pass");
});

test("what a test began is undone however it ended, all its failures are told, and the next test runs", async () => {
  const { out, err } = await failing(`import { test } from "bun:test";
import { closing, watchEachTest } from ${watchTest};
const watch = watchEachTest({ idleMs: 1000 });
const hang = () => ${never};
test("rejected start", async () => {
  watch.cleanup("the data", () => console.log("undone: rejected"));
  await watch.named("the start", async () => { throw new Error("no start"); });
});
test("healthy", async () => {
  for (let i = 0; i < 6; i++) await watch.named("a step", () => Bun.sleep(300));
});
test("bare hang", async () => {
  watch.cleanup("the data", () => console.log("undone: first"));
  watch.cleanup("the server", () => console.log("undone: second"));
  try { await hang(); } finally { console.log("never"); }
});
test("rejected request, hanging close", async () => {
  watch.cleanup("the data", () => console.log("undone: after a hang"));
  watch.cleanup("the close", hang);
  await watch.named("the request", async () => { throw new Error("no answer"); });
});
test("both fail", () =>
  closing(
    async () => { throw new Error("the work failed"); },
    async () => { throw new Error("the close failed"); },
  ));
`);
  for (const line of ["rejected", "first", "second", "after a hang"]) {
    expect(out).toContain(`undone: ${line}`);
  }
  expect(out.indexOf("undone: second")).toBeLessThan(out.indexOf("undone: first"));
  expect(out).not.toContain("never");
  for (const told of ["no start", "no answer", "the work failed", "the close failed"]) {
    expect(err).toContain(told);
  }
  expect(err).toMatch(/hangs, no progress .*waiting for something it awaits itself/);
  expect(err).toMatch(/hangs, no progress .*waiting for the close/);
  expect(err).toContain("(pass) healthy");
  expect(err).toContain("1 pass");
});
