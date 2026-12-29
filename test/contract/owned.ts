import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnGroup, stopGroup } from "@/test/reference/command";
import type { GroupChild } from "@/test/reference/command";
import { listensOn, restartOnPort, startOnFreePort, stderrDrained } from "@/test/serve-port";
import { asBody } from "@/test/read-body";
import { untilProgress, watchProgress } from "@/test/progress";
import type { ProgressOptions } from "@/test/progress";
import { TEST_TIMEOUT_MS } from "@/../scripts/test";

/** Watches this server alone: what else its test runs at the same time says nothing about it. */
const only = ({ pid }: GroupChild) => ({
  pids: () => (pid === undefined ? [] : [pid]),
  isOnlyPids: true,
});

type Limits = Pick<ProgressOptions, "idleMs" | "cpuMs">;

/** Stops a server and answers its exit code. One that hangs or spins is killed, and `stall` says so. */
export async function stop(child: GroupChild, closed: Promise<number>, limits: Limits = {}) {
  let stall = "";
  if (child.exitCode === null && child.signalCode === null) {
    stopGroup(child);
  }
  // A stop that hangs or spins is ended; one that waits for a CPU or the disk only takes longer.
  const settled = watchProgress({
    label: "Compiled production process stop",
    ...only(child),
    idleMs: 8000,
    cpuMs: 8000,
    ...limits,
    onStall: (message) => {
      stall = message;
      stopGroup(child, "SIGKILL");
    },
  });
  try {
    return { code: await closed, stall };
  } finally {
    settled();
  }
}

/** The 8 s a child may hang in `stop` before SIGKILL, and 1 s more. */
const stopBudgetMs = 9000;

/**
 * The lifetime of a `withProduction` call inside a bun test, which has `TEST_TIMEOUT_MS`
 * (scripts/test.ts).
 * It ends before the test's own deadline, counted from `testStart` (the test body's `Date.now()`),
 * less the stop budget, so a child that outlives its run is stopped by that run and not after bun
 * has timed the test out. Its late abort would surface as an error that no test owns (B118c item 1).
 */
export function lifetimeWithinTest(testStart: number): number {
  return Math.max(1, testStart + TEST_TIMEOUT_MS - stopBudgetMs - Date.now());
}

/**
 * Resolves once this very process answers that it is healthy. However slow the host, a start may only
 * be idle and compute for so long in all: no answer but the healthy one starts either count anew.
 */
export async function untilHealthy(
  child: GroupChild,
  port: number,
  signal: AbortSignal,
  errors: () => string,
  limits: Limits = {},
): Promise<void> {
  let observed = "starting";
  let answer = "no answer yet";
  await untilProgress(
    async () => {
      signal.throwIfAborted();
      if (child.exitCode !== null || child.signalCode !== null) {
        await stderrDrained(child);
        throw new Error(`Compiled production process exited before readiness: ${errors()}`);
      }
      // Only this process is asked, so an answer may take as long as it likes: should the process
      // end, so does the request.
      if (child.pid === undefined || !listensOn(child.pid, port)) {
        observed = "not listening";
        return false;
      }
      try {
        observed = `listening, ${answer}`;
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          headers: { Connection: "close" },
          signal,
        });
        answer = `status ${response.status}`;
        observed = `listening, ${answer}`;
        return response.status === 200 && (await response.text()) === '{"data":true}\n';
      } catch {
        signal.throwIfAborted();
        observed = "no answer";
        return false;
      }
    },
    {
      label: "Compiled production process readiness",
      describe: () => observed,
      ...only(child),
      ...limits,
    },
  );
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
  timeoutMs = TEST_TIMEOUT_MS,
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
    registerLegacyPrimary(join(directory, "data"));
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
      await untilHealthy(child, listenPort, lifetime, () => errors);
    };
    // A start that fails leaves no process running: the child it spawned is stopped first.
    const launch = async (listenPort: number) => {
      try {
        await start(listenPort);
      } catch (error) {
        if (child && closed) {
          await stop(child, closed).catch(() => undefined);
        }
        throw error;
      }
    };
    const restart = async () => {
      const stopped = child && closed && (await stop(child, closed));
      if (stopped?.code !== 0) {
        throw new Error(
          `Compiled production restart shutdown failed${stopped?.stall ? `: ${stopped.stall}` : ""}`,
        );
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
        const { code, stall } = await stop(child, closed);
        if (completed && code !== 0) {
          shutdownFailure = new Error(
            `Compiled production process shutdown failed (exit ${code})${stall ? `: ${stall}` : ""}`,
          );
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
  const page = await fetch(`${origin}/_/admin/login`);
  const html = await page.text();
  const nonce = /name="nonce"\s+value="([^"]+)"/.exec(html)?.[1];
  const nonceCookie = page.headers
    .getSetCookie()
    .find((item) => item.startsWith("nonce="))
    ?.split(";", 1)[0];
  if (page.status !== 200 || !nonce || !nonceCookie) {
    throw new Error("Unable to obtain production login form");
  }
  const login = await fetch(`${origin}/_/admin/login`, {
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
