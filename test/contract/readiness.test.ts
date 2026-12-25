import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stop, untilHealthy } from "@/test/contract/owned";
import { spawnGroup, stopGroup } from "@/test/reference/command";
import type { GroupChild } from "@/test/reference/command";
import { captureOutput } from "@/test/serve-port";
import { endsWithParent } from "@/test/ends-with-parent";

// Every wait here ends by itself, and on a small part of a CPU each takes long.

const SERVE = (answer: string) => `
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => ${answer} });
console.log("listening on port " + server.port);
`;

/** Runs `source` as a server until `work` is done with it. */
async function withServer<T>(
  source: string,
  work: (child: GroupChild, port: number) => Promise<T>,
): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "iglo-readiness-"));
  const script = join(directory, "server.ts");
  writeFileSync(script, source);
  const [command, ...args] = endsWithParent(process.execPath, script);
  const child = spawnGroup(command, args, {
    cwd: directory,
    env: {},
    stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    return await work(child, await captureOutput(child).port);
  } finally {
    stopGroup(child, "SIGKILL");
    rmSync(directory, { recursive: true });
  }
}

/** What the wait says of a server that runs `source` and may be idle for `idleMs` and compute for 1 s. */
const waitFor = (source: string, idleMs = 1000): Promise<string> =>
  withServer(source, (child, port) => {
    const limits = { idleMs, cpuMs: 1000 };
    const { signal } = new AbortController();
    return untilHealthy(child, port, signal, () => "", limits).then(() => "healthy", String);
  });

test("a server that answers that it is healthy is ready", async () => {
  expect(await waitFor(SERVE('new Response(`{"data":true}\\n`)'))).toBe("healthy");
});

test("a healthy server may take its time over an answer", async () => {
  const healthy = 'Bun.sleep(1000).then(() => new Response(`{"data":true}\\n`))';
  expect(await waitFor(SERVE(healthy), 10_000)).toBe("healthy");
});

test("a server that always answers 503 is given up, however often it answers", async () => {
  const source = `function refuse() {
  const end = performance.now() + 20;
  while (performance.now() < end) {}
  return new Response("", { status: 503 });
}${SERVE("refuse()")}`;
  expect(await waitFor(source)).toMatch(/readiness: (hangs|spins).*listening, status 503/);
});

test("a server that computes for ever is given up", async () => {
  const source = `${SERVE('new Response("")')}
setTimeout(() => {
  while (performance.now() < Infinity) {}
}, 50);
`;
  expect(await waitFor(source)).toMatch(/readiness: spins/);
});

test("a server whose answers keep changing is given up", async () => {
  const source = `let count = 0;${SERVE('new Response("", { status: 500 + (count++ % 97) })')}`;
  expect(await waitFor(source)).toMatch(/readiness: (hangs|spins)/);
});

/** Four processes of this test that compute all the while `work` runs. */
async function besideBusyOnes<T>(work: () => Promise<T>): Promise<T> {
  const busy = Array.from({ length: 4 }, () =>
    Bun.spawn(endsWithParent("sh", "-c", "while :; do :; done")),
  );
  try {
    return await work();
  } finally {
    for (const child of busy) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
}

test("a healthy server isn't blamed for what runs beside it while it starts", async () => {
  const healthy = 'Bun.sleep(2000).then(() => new Response(`{"data":true}\\n`))';
  expect(await besideBusyOnes(() => waitFor(SERVE(healthy), 10_000))).toBe("healthy");
});

/** How a server that does `work` when it is told to stop comes to its end; `meanwhile` runs once it is told. */
async function stopping(
  work: string,
  limits?: Parameters<typeof stop>[2],
  meanwhile: () => void = () => {},
) {
  return withServer(
    `process.on("SIGTERM", () => { ${work} });${SERVE('new Response("")')}`,
    (child) => {
      const closed = new Promise<number>((resolve) => {
        child.once("close", (code) => resolve(code ?? 1));
      });
      const stopped = stop(child, closed, limits);
      meanwhile();
      return stopped;
    },
  );
}

test("a server may take its time to stop, whatever runs beside it", async () => {
  const slow = "setTimeout(() => process.exit(0), 4000)";
  expect(await besideBusyOnes(() => stopping(slow))).toEqual({ code: 0, stall: "" });
});

test("a stop that hangs is ended for being idle", async () => {
  const { code, stall } = await stopping("", { idleMs: 1000 });
  expect(code).not.toBe(0);
  expect(stall).toContain("stop: hangs, ");
});

test("a stop that hangs is ended for being idle also while this process writes to the disk", async () => {
  // On a disk: a file in memory takes no blocks. A quarter of the idle time would let it end by itself.
  const directory = mkdtempSync("/var/tmp/iglo-stop-");
  let written = 0;
  const writing = setInterval(() => {
    writeFileSync(join(directory, String(written++)), new Uint8Array(4096));
  }, 50);
  try {
    const late = "setTimeout(() => process.exit(0), 3500)";
    const { code, stall } = await stopping(late, { idleMs: 1000 });
    expect(code).not.toBe(0);
    expect(stall).toContain("stop: hangs, ");
    expect(written).toBeGreaterThan(5);
  } finally {
    clearInterval(writing);
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Computes in this process's main thread for `ms`. */
function compute(ms: number) {
  let now = performance.now();
  const end = now + ms;
  while (now < end) {
    now = performance.now();
  }
}

test("a stop that hangs is ended for being idle also while this process computes", async () => {
  // Nine tenths of the time. Were they left out, the server would end by itself first.
  const computing = setInterval(() => compute(45), 50);
  try {
    const late = "setTimeout(() => process.exit(0), 3500)";
    const { code, stall } = await stopping(late, { idleMs: 1000 });
    expect(code).not.toBe(0);
    expect(stall).toContain("stop: hangs, ");
  } finally {
    clearInterval(computing);
  }
});

test("a server that stops while this process is held up isn't blamed for the late look", async () => {
  const slow = "setTimeout(() => process.exit(0), 2000)";
  const stopped = stopping(slow, { idleMs: 1000 }, () => compute(1900));
  expect(await stopped).toEqual({ code: 0, stall: "" });
});

test("a stop that spins is ended for its CPU time", async () => {
  const endless = "while (performance.now() < Infinity) {}";
  const { code, stall } = await stopping(endless, { cpuMs: 1000 });
  expect(code).not.toBe(0);
  expect(stall).toContain("stop: spins, ");
});
