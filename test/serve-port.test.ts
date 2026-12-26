// Readiness of a child process is a stall window on its CPU time, not a total budget (B118g): a start
// that is slow but still working keeps its window open, and one that hangs fails by name at the stall.
// Each child binds port 0 and names its port on a line, as the executable does (D144).
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  captureOutput,
  exitOf,
  healthWhenReady,
  readyOnPortZero,
  reportedPort,
  stopChild,
  whileRunning,
} from "@/test/serve-port";
import { endsWithParent } from "@/test/ends-with-parent";

/**
 * A child that binds port 0, names the port, and then does not answer for `ms`: it is busy (uses
 * CPU, and its event loop serves nothing) or it is idle (each answer waits without CPU).
 */
function child(mode: "busy" | "idle", ms: number) {
  const code =
    mode === "busy"
      ? `(async () => {
           const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
           await Bun.write(Bun.stdout, "listening on port " + server.port + "\\n");
           const end = Date.now() + ${ms}; while (Date.now() < end) {}
         })();`
      : `const ready = Bun.sleep(${ms});
         const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async () => { await ready; return new Response("ok"); } });
         process.stdout.write("listening on port " + server.port + "\\n");`;
  return Bun.spawn({
    cmd: endsWithParent(process.execPath, "-e", code),
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("a child that is still working past the stall window is ready, not cut off by its total time", async () => {
  const started = child("busy", 2500);
  try {
    const port = await reportedPort(started);
    expect((await healthWhenReady(started, port, 1000)).status).toBe(200);
  } finally {
    await stopChild(started, "SIGKILL");
  }
});

test("a child that hangs without work fails at the stall window, by name", async () => {
  const started = child("idle", 6000);
  try {
    const port = await reportedPort(started);
    const failure = await healthWhenReady(started, port, 1000).then(() => "ready", String);
    expect(failure).toMatch(/Server ready: hangs, no progress in/);
  } finally {
    await stopChild(started, "SIGKILL");
  }
});

// Mutation: an error in the body counts as no answer yet, and the second answer is taken.
test("a first answer that breaks off in its body fails, though the next would be good", async () => {
  const started = Bun.spawn(
    endsWithParent(process.execPath, join(import.meta.dir, "truncated-health.ts")),
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    const port = await reportedPort(started);
    const failure = await healthWhenReady(started, port).then(() => "ready", String);
    expect(failure).toContain("closed unexpectedly");
    const next = await healthWhenReady(started, port);
    expect(await next.text()).toBe('{"data":true}\n');
  } finally {
    await stopChild(started, "SIGKILL");
  }
});

// The server's CPU time moves all the while, as that of an idle one does now and then. Mutations: the
// wait ends at the headers, or what the server uses during an open request counts as progress.
test("an answer whose body never ends fails at the stall window, by name", async () => {
  const started = running(`
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(
      new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(1)) }),
    ) });
    console.log("listening on port " + server.port);
    setInterval(() => {
      const from = performance.now();
      while (performance.now() - from < 20) {}
    }, 400);
    setTimeout(() => process.exit(9), 30_000);`);
  try {
    const port = await reportedPort(started);
    const failure = await healthWhenReady(started, port, 1000).then(() => "ready", String);
    expect(failure).toMatch(/Server ready: hangs, no progress in/);
  } finally {
    await stopChild(started, "SIGKILL");
  }
});

// Its CPU time moves for ever, so only a budget of it ends the wait. Mutation: no budget, and this waits on.
test("a start that spins fails by name once it has used its CPU time", async () => {
  const silent = running("while (true) {}");
  try {
    const noPort = await reportedPort(silent, 60_000, 1000).then(String, String);
    expect(noPort).toMatch(/The start spins: not ready after \d+ ms of CPU time/);
  } finally {
    await stopChild(silent, "SIGKILL");
  }
  // Its first request stays open. Mutation: the budget is looked at only between two requests.
  const deaf = child("busy", 600_000);
  try {
    const port = await reportedPort(deaf);
    const noAnswer = await healthWhenReady(deaf, port, 60_000, 1000).then(() => "ready", String);
    expect(noAnswer).toMatch(/The start spins: not ready after \d+ ms of CPU time/);
  } finally {
    await stopChild(deaf, "SIGKILL");
  }
});

/** A stdout that writes `chunks` one by one, as reads of a pipe can split one line. */
function stdoutOf(chunks: Array<string>) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
        await Bun.sleep(10);
      }
      controller.close();
    },
  });
}

// A read can end inside the line. The port is read from a whole line only, so the part before the
// break does not give a wrong port. Mutation: the line pattern without its newline gives port 3.
test("a port line split inside the number gives the whole port", async () => {
  const output = captureOutput({ stdout: stdoutOf(["listening on port 3", "5195\n"]) });
  expect(await output.port).toBe(35_195);
  expect(await output.text).toBe("listening on port 35195\n");
});

test("a port line with no newline before stdout ends names no port", async () => {
  const output = captureOutput({ stdout: stdoutOf(["listening on port 3"]) });
  expect(await output.port.catch(String)).toContain("Server exited before it reported its port");
});

// The port wait is a stall window on the child's CPU time: a child that stays alive and never names
// its port fails by name. Mutation: the wait without its stall window, and the test times out.
test("a child that never names its port fails at the stall window, by name", async () => {
  const started = Bun.spawn({
    cmd: endsWithParent(process.execPath, "-e", "setTimeout(() => {}, 60_000)"),
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const failure = await reportedPort(started, 1000).then(() => "named", String);
    expect(failure).toContain("Server did not report its port within 1 s");
  } finally {
    await stopChild(started, "SIGKILL");
  }
});

test("a start on port 0 that exits first fails at once, with its stderr", async () => {
  const started = Bun.spawn({
    cmd: [process.execPath, "-e", "console.error('bind refused'); process.exit(3)"],
    stdout: "pipe",
    stderr: "pipe",
  });
  const failure = await readyOnPortZero(started).then(() => "ready", String);
  expect(failure).toContain("Server exited before it reported its port");
  expect(failure).toContain("bind refused");
});

/** A child that runs `code`, both streams piped. */
const running = (code: string) =>
  Bun.spawn({ cmd: endsWithParent(process.execPath, "-e", code), stdout: "pipe", stderr: "pipe" });
const never = new Promise<never>(() => {});
const IDLE = "console.error('last words'); setInterval(() => {}, 60_000)";

test("work that needs a child fails at once when the child exits first, with its stderr", async () => {
  const started = running("console.error('bind refused'); process.exit(3)");
  const failure = await whileRunning(started, "the start", never).then(() => "done", String);
  expect(failure).toBe("Error: the start: the process exited with code 3: bind refused");
});

test("work that needs a child fails when the child hangs, with the reason and its stderr", async () => {
  const failure = await whileRunning(running(IDLE), "the start", never, { idleMs: 500 }).then(
    () => "done",
    String,
  );
  expect(failure).toContain("the start: hangs, no progress in");
  expect(failure).toEndWith(": last words");
});

// Mutation: stderr is read to its end, and this waits until the grandchild has ended.
test("a failure does not wait for a grandchild that holds stderr open", async () => {
  const started = running(`
    console.error("last words");
    Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    process.exit(3);`);
  const from = performance.now();
  const failure = await whileRunning(started, "the start", never).then(() => "done", String);
  expect(failure).toBe("Error: the start: the process exited with code 3: last words");
  expect(performance.now() - from).toBeLessThan(20_000);
});

test("a child that should end but hangs fails by name; one that ends gives its exit code", async () => {
  expect(await exitOf(running("process.exit(3)"), "the run")).toBe(3);
  const failure = await exitOf(running(IDLE), "the run", { idleMs: 500 }).then(String, String);
  expect(failure).toContain("the run: hangs, no progress in");
});

test("a start ended by a signal fails at once, with its stderr", async () => {
  const started = running("console.error('last words'); process.kill(process.pid, 'SIGKILL')");
  const failure = await healthWhenReady(started, 1, 60_000).then(() => "ready", String);
  expect(failure).toContain("Server exited before it became ready: last words");
});
