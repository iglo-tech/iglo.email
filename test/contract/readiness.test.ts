import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { untilHealthy, withProduction } from "@/test/contract/owned";
import { spawnGroup, stopGroup } from "@/test/reference/command";
import { captureOutput } from "@/test/serve-port";

const SERVE = (answer: string) => `
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => ${answer} });
console.log("listening on port " + server.port);
`;

/** What the wait says of a server that runs `source` and may be idle for `idleMs` and compute for 1 s. */
async function waitFor(source: string, idleMs = 1000): Promise<unknown> {
  const directory = mkdtempSync(join(tmpdir(), "iglo-readiness-"));
  const script = join(directory, "server.ts");
  writeFileSync(script, source);
  const child = spawnGroup(process.execPath, [script], {
    cwd: directory,
    env: {},
    stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    const port = await captureOutput(child).port;
    const limits = { idleMs, cpuMs: 1000 };
    return await untilHealthy(child, port, new AbortController().signal, () => "", limits).then(
      () => "healthy",
      String,
    );
  } finally {
    stopGroup(child, "SIGKILL");
    rmSync(directory, { recursive: true });
  }
}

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
  const busy = Array.from({ length: 4 }, () => Bun.spawn(["sh", "-c", "while :; do :; done"]));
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

/** What a run says of a healthy server that does this when it is told to stop. */
async function stopping(work: string): Promise<unknown> {
  const directory = mkdtempSync(join(tmpdir(), "iglo-stopping-"));
  const server = join(directory, "server");
  const source = `#!${process.execPath}
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response(\`{"data":true}\\n\`) });
process.on("SIGTERM", () => { ${work} });
`;
  writeFileSync(server, source);
  chmodSync(server, 0o755);
  try {
    const { signal } = new AbortController();
    return await withProduction(
      server,
      signal,
      () => Promise.resolve("stopped"),
      undefined,
      Infinity,
    ).catch(String);
  } finally {
    rmSync(directory, { recursive: true });
  }
}
const KILLED = "Error: Compiled production process shutdown failed (exit 1)";

test("a server may take its time to stop, whatever runs beside it", async () => {
  const slow = "setTimeout(() => process.exit(0), 4000)";
  expect(await besideBusyOnes(() => stopping(slow))).toBe("stopped");
}, 120_000);

test("a stop that hangs and one that spins are ended", async () => {
  const both = [stopping(""), stopping("while (performance.now() < Infinity) {}")];
  expect(await Promise.all(both)).toEqual([KILLED, KILLED]);
}, 120_000);
