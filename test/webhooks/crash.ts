// Kill the compiled build while a delivery is in flight, restart it, and the delivery arrives:
// same `id`, correctly signed, a duplicate allowed and a loss not. Then a SIGTERM with a hung
// receiver still exits cleanly. Part of `bun run contract:webhooks`.
import { registerLegacyPrimary } from "@/test/projects/legacy";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { provisionApiUser } from "@/test/contract/owned";
import {
  listensOn,
  portZeroRootUrl,
  reportedPort,
  restartOnPort,
  stderrDrained,
} from "@/test/serve-port";
import { signatureValid, startReceiver } from "@/test/webhooks/receiver";
import { readJson } from "@/test/read-body";
import { untilState } from "@/test/wait";
import { settingsRouter } from "@/test/contract/settings-split";
import { whileProgress } from "@/test/progress";

const admin = { user: "crash-admin", password: "crash-admin-password" };
const executable = resolve(import.meta.dir, "../../dist/iglo.email");
const directory = mkdtempSync(join(tmpdir(), "iglo-webhook-crash-"));
registerLegacyPrimary(join(directory, "d"));
// Set by the first start, which binds port 0 and names the port the OS gave it (D144); restarts
// reuse it through restartOnPort, since the origin above is kept. Every start has the same root URL.
let port = 0;
let origin = "";
let child: ChildProcess | undefined;
let errors = "";

async function start(listenPort: number) {
  // This attempt's stderr only: restartOnPort retries a start that reports its port in use, so an
  // earlier attempt's message must not make a later, different failure look like one.
  errors = "";
  child = spawn(
    executable,
    [
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      String(listenPort),
      "--root-url",
      portZeroRootUrl,
      "--data-dir",
      join(directory, "d"),
    ],
    {
      cwd: directory,
      env: {
        PATH: "",
        IGLO_EMAIL_ADMIN_USER: admin.user,
        IGLO_EMAIL_ADMIN_PASSWORD: admin.password,
      },
      stdio: ["ignore", listenPort === 0 ? "pipe" : "ignore", "pipe"],
    },
  );
  const attempt = child;
  attempt.stderr!.on("data", (chunk: Buffer) => {
    if (child === attempt) {
      errors = (errors + chunk.toString()).slice(-4000);
    }
  });
  if (listenPort === 0) {
    port = await reportedPort(attempt, 10_000).catch(async (error: unknown) => {
      await stderrDrained(attempt);
      throw new Error(`not ready: ${String(error)}: ${errors}`);
    });
    origin = `http://127.0.0.1:${port}`;
  }
  const bound = port;
  let observed = "starting";
  // An exit here is a failed start (the port in use, for one); /health alone could be another server's.
  await untilState(
    async () => {
      if (child!.exitCode !== null) {
        await stderrDrained(child!);
        throw new Error(`not ready: ${errors}`);
      }
      const response = await fetch(`${origin}/health`).catch(() => null);
      observed = `status ${response?.status ?? "none"}`;
      return response?.status === 200 && child!.pid !== undefined && listensOn(child!.pid, bound);
    },
    {
      label: "not ready",
      progress: () => observed,
      stallMs: 10_000,
      intervalMs: 20,
      // Read when the stall fires, so the failure carries the child's stderr as it is then.
      describe: () => `stderr: ${errors || "(none)"}`,
    },
  );
}
const exit = (process: ChildProcess) =>
  new Promise<number | null>((done) => {
    if (process.exitCode !== null || process.signalCode !== null) {
      done(process.exitCode);
    } else {
      process.once("exit", (code) => done(code));
    }
  });

let release = () => {};
const held = new Promise<void>((resolve) => {
  release = resolve;
});
const receiver = startReceiver(async () => {
  await held;
  return new Response("too late");
});
try {
  await start(0);
  const { user, token } = await provisionApiUser(origin, admin);
  const authorization = `Basic ${btoa(`${user}:${token}`)}`;
  // B139 (D154): each settings call reaches its side, the instance keys with the admin's session.
  const routed = settingsRouter({ mode: "normal", baseUrl: origin }, undefined, admin);
  const api = async (path: string, method = "GET", body?: unknown) => {
    const response = await routed(`${origin}${path}`, {
      method,
      headers: { authorization, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, 200, path);
    return (await readJson<{ data: Record<string, any> }>(response)).data;
  };
  // The receiver is on loopback, which the default refuses (D122): this operator turns the block off.
  await api("/api/settings/webhooks.block_private_addresses", "PUT", false);
  const { secret } = await api("/api/webhooks", "POST", {
    url: receiver.url(),
    events: ["subscriber.blocklisted"],
  });
  const subscriber = await api("/api/subscribers", "POST", {
    email: "crash@example.test",
    name: "Crash",
  });
  await api(`/api/subscribers/${subscriber.id}/blocklist`, "PUT", {});
  await receiver.waitFor(1);

  child!.kill("SIGKILL");
  await exit(child!);
  await restartOnPort(port, start);
  await receiver.waitFor(2);
  const [first, second] = receiver.received;
  assert.equal(second!.body.id, first!.body.id);
  assert.equal(second!.text, first!.text);
  assert(signatureValid(second!, secret));
  console.log("in-flight delivery arrived after SIGKILL and restart, same id");

  // SIGTERM with an attempt hanging: the loop stops, the attempt times out, the exit is clean.
  receiver.respond(async () => {
    await held;
    return new Response("late");
  });
  const before = receiver.received.length;
  const hang = await api("/api/subscribers", "POST", { email: "hang@example.test", name: "Hang" });
  await api(`/api/subscribers/${hang.id}/blocklist`, "PUT", {});
  await receiver.waitFor(before + 1);
  const started = Date.now();
  child!.kill("SIGTERM");
  const limits = { label: "bounded shutdown", idleMs: 12_000, cpuMs: 12_000 };
  const ended = whileProgress(exit(child!), limits);
  assert.equal(await ended, 0, errors);
  console.log(`SIGTERM with a hung receiver exited 0 after ${Date.now() - started} ms`);
} finally {
  release();
  child?.kill("SIGKILL");
  await receiver.close();
  rmSync(directory, { recursive: true, force: true });
}
console.log("PASS webhook crash");
