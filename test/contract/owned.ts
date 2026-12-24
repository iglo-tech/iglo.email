import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnGroup, stopGroup } from "@/test/reference/command";
import type { GroupChild } from "@/test/reference/command";
import {
  cpuProgress,
  listensOn,
  restartOnPort,
  startOnFreePort,
  stderrDrained,
} from "@/test/serve-port";
import { asBody } from "@/test/read-body";
import { untilState } from "@/test/wait";

async function stop(child: GroupChild, closed: Promise<number>): Promise<number> {
  if (child.exitCode === null && child.signalCode === null) {
    stopGroup(child);
  }
  const force = setTimeout(() => stopGroup(child, "SIGKILL"), 8000);
  try {
    return await closed;
  } finally {
    clearTimeout(force);
  }
}

/** The 8 s grace `stop` gives a child before SIGKILL, and 1 s more. */
const stopBudgetMs = 9000;

/**
 * The lifetime of a `withProduction` call inside a bun test (`bun run test` gives each test 30 s).
 * It ends before the test's own deadline, counted from `testStart` (the test body's `Date.now()`),
 * less the stop budget, so a child that outlives its run is stopped by that run and not after bun
 * has timed the test out. Its late abort would surface as an error that no test owns (B118c item 1).
 */
export function lifetimeWithinTest(testStart: number, testTimeoutMs = 30_000): number {
  return Math.max(1, testStart + testTimeoutMs - stopBudgetMs - Date.now());
}

export async function withProduction<T>(
  executable: string,
  signal: AbortSignal,
  run: (
    origin: string,
    signal: AbortSignal,
    restart: () => Promise<void>,
    dataDir: string,
  ) => Promise<T>,
  admin?: { user: string; password: string },
  // The lifetime of the run, `Infinity` for a caller that ends it itself. A bun test passes
  // `lifetimeWithinTest`; scripts keep the default.
  timeoutMs = 30_000,
  environment: Record<string, string> = {},
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "iglo-contract-production-"));
  // A run that outlives its lifetime is cancelled with an error that names the lifetime.
  const expiry = new AbortController();
  const outlived = () =>
    expiry.abort(new Error(`Compiled production run exceeded its ${timeoutMs} ms lifetime`));
  const expire = timeoutMs === Infinity ? undefined : setTimeout(outlived, timeoutMs);
  const lifetime = AbortSignal.any([signal, expiry.signal]);
  let child: GroupChild | undefined;
  let closed: Promise<number> | undefined;
  let completed = false;
  let result: T | undefined;
  let shutdownFailure: Error | undefined;
  try {
    const copy = join(directory, "iglo.email");
    await copyFile(executable, copy);
    // The first start takes a port from startOnFreePort, which retries on a new port when the
    // process reports its port in use. A restart reuses the port its predecessor just freed,
    // through restartOnPort, which retries on that same port because the origin must not change.
    let port = 0;
    let origin = "";
    const start = async (listenPort: number) => {
      lifetime.throwIfAborted();
      child = spawnGroup(
        copy,
        [
          "serve",
          "--host",
          "127.0.0.1",
          "--port",
          String(listenPort),
          "--data-dir",
          join(directory, "data"),
        ],
        {
          cwd: directory,
          env: {
            PATH: "",
            ...(admin
              ? { IGLO_EMAIL_ADMIN_USER: admin.user, IGLO_EMAIL_ADMIN_PASSWORD: admin.password }
              : {}),
            ...environment,
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let errors = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        errors = (errors + chunk.toString()).slice(-4000);
      });
      closed = new Promise<number>((resolve, reject) => {
        child!.once("error", reject);
        child!.once("close", (code) => resolve(code ?? 1));
      });
      // Attach a rejection handler immediately, even if readiness fails first.
      void closed.catch(() => {});
      // Readiness is the health answer from this very process. As in `healthWhenReady`, a slow start
      // that still uses CPU time is not cut off; one that stands still for 15 s fails by name, with
      // what was last seen.
      let observed = "starting";
      const running = child;
      await untilState(
        async () => {
          lifetime.throwIfAborted();
          if (running.exitCode !== null || running.signalCode !== null) {
            await stderrDrained(running);
            throw new Error(`Compiled production process exited before readiness: ${errors}`);
          }
          try {
            const response = await fetch(`${origin}/health`, {
              headers: { Connection: "close" },
              signal: AbortSignal.any([lifetime, AbortSignal.timeout(500)]),
            });
            const listening = running.pid !== undefined && listensOn(running.pid, listenPort);
            observed = `status ${response.status}, ${listening ? "listening" : "not listening"}`;
            if (
              response.status === 200 &&
              (await response.text()) === '{"data":true}\n' &&
              listening
            ) {
              return true;
            }
          } catch {
            lifetime.throwIfAborted();
            observed = "no answer";
          }
          return false;
        },
        {
          label: "Compiled production process readiness",
          progress: () => `${observed}, ${cpuProgress(running.pid)}`,
          stallMs: 15_000,
          intervalMs: 25,
        },
      );
    };
    // A start that fails leaves no process running: the child it spawned is stopped first.
    const launch = async (listenPort: number) => {
      try {
        await start(listenPort);
      } catch (error) {
        if (child && closed) {
          await stop(child, closed).catch(() => 0);
        }
        throw error;
      }
    };
    const restart = async () => {
      if (!child || !closed || (await stop(child, closed)) !== 0) {
        throw new Error("Compiled production restart shutdown failed");
      }
      await restartOnPort(port, launch);
    };
    await startOnFreePort(async (free) => {
      port = free;
      origin = `http://127.0.0.1:${port}`;
      await launch(free);
    });
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(lifetime.reason);
      lifetime.addEventListener("abort", abort, { once: true });
    });
    try {
      lifetime.throwIfAborted();
      result = await Promise.race([
        run(origin, lifetime, restart, join(directory, "data")),
        cancelled,
      ]);
    } finally {
      lifetime.removeEventListener("abort", abort);
    }
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      throw new Error("Compiled production process exited during the contract run");
    }
    completed = true;
  } finally {
    try {
      if (child && closed) {
        const code = await stop(child, closed);
        if (completed && code !== 0) {
          shutdownFailure = new Error(`Compiled production process shutdown failed (exit ${code})`);
        }
      }
    } finally {
      clearTimeout(expire);
      await rm(directory, { recursive: true, force: true });
    }
  }
  if (shutdownFailure) {
    throw shutdownFailure;
  }
  return result;
}

/**
 * The admin login form, as a browser sends it: returns the session and CSRF cookies, with the CSRF
 * token that a request sends in its header.
 */
export async function adminLogin(origin: string, admin: { user: string; password: string }) {
  const page = await fetch(`${origin}/admin/login`);
  const html = await page.text();
  const nonce = /name="nonce"\s+value="([^"]+)"/.exec(html)?.[1];
  const nonceCookie = page.headers
    .getSetCookie()
    .find((item) => item.startsWith("nonce="))
    ?.split(";", 1)[0];
  if (page.status !== 200 || !nonce || !nonceCookie) {
    throw new Error("Unable to obtain production login form");
  }
  const login = await fetch(`${origin}/admin/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: nonceCookie },
    body: new URLSearchParams({
      username: admin.user,
      password: admin.password,
      nonce,
      next: "/api/profile",
    }),
  });
  const session = login.headers
    .getSetCookie()
    .find((item) => item.startsWith("session="))
    ?.split(";", 1)[0];
  const csrf = login.headers
    .getSetCookie()
    .find((item) => item.startsWith("csrf="))
    ?.split(";", 1)[0];
  if (login.status !== 302 || !session || !csrf) {
    throw new Error("Unable to log into production bootstrap account");
  }
  return { cookie: `${session}; ${csrf}`, token: csrf.slice("csrf=".length) };
}

// Provision only through the compiled process's real login and protected user API.
export async function provisionApiUser(origin: string, admin: { user: string; password: string }) {
  const { cookie, token } = await adminLogin(origin, admin);
  const user = "m13-contract-api";
  const response = await fetch(`${origin}/api/users`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": token,
    },
    body: JSON.stringify({ username: user, type: "api", status: "enabled", user_role_id: 1 }),
  });
  if (response.status !== 200) {
    throw new Error("Unable to create production contract API credential");
  }
  let data: { data?: { username?: unknown; password?: unknown } };
  try {
    data = asBody<{ data?: { username?: unknown; password?: unknown } }>(await response.json());
  } catch {
    throw new Error("Invalid production contract API credential");
  }
  if (
    data.data?.username !== user ||
    typeof data.data.password !== "string" ||
    !/^[A-Za-z0-9]{48}$/.test(data.data.password)
  ) {
    throw new Error("Invalid production contract API credential");
  }
  return { user, token: data.data.password };
}
