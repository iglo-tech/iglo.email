// Ports for a process under test.
//
// A server started with `--port 0` (D144) binds a port the OS chooses and names it on one stdout
// line, so no port is picked before the start and no other process can take it first:
// `readyOnPortZero` waits for that line and for /health on the port it names. That is the way to
// start a server in a test.
//
// `startOnFreePort` remains for the starts that must be given their port before they start: a
// root URL that names the port (it is set before the bind), a restart on the origin a caller keeps,
// or a fixed-port case. A port that a test probes and releases can be taken by another test before
// the process binds it. So such a start that fails because its port is in use is retried on a fresh
// port, and a server counts as the one started only when that very process listens on the port:
// another server can hold the port and answer /health while this process is still starting.
//
// The guarantee depends on `Bun.serve` running without `reusePort` (src/server/server.ts). With
// SO_REUSEPORT, two servers can bind the same port, so a start would no longer fail when its port
// is taken, and `listensOn` would not prove which process owns the port. Do not add `reusePort`
// to the server without changing both the retry and `listensOn`.
import type { ChildProcess } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { createServer } from "node:net";
import { watchProgress } from "@/test/progress";
import type { ProgressOptions } from "@/test/progress";
import { untilState } from "@/test/wait";
import { withBody } from "@/test/idle-fetch";

const attempts = 5;

/**
 * For a child that has exited: its stderr up to the end of the stream. The exit event can come
 * before the last output is read, and the bind failure is in that output.
 */
export async function stderrDrained(child: ChildProcess): Promise<void> {
  const stream = child.stderr;
  if (!stream || stream.readableEnded || stream.destroyed) {
    return;
  }
  await Promise.race([
    new Promise((done) => {
      stream.once("end", done);
    }),
    Bun.sleep(1000),
  ]);
}

async function freeLoopbackPort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const address = socket.address();
  if (!address || typeof address === "string") {
    throw new Error("Unable to reserve a loopback port");
  }
  await new Promise<void>((resolve, reject) => {
    socket.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}

/**
 * Whether a start failed because its port was in use. The executable says "Is port N in use?" when
 * its bind fails; its data-directory lock says "is in use by another" and must not match.
 */
export function isPortInUse(error: unknown): boolean {
  return /\bport \d+ in use\b|EADDRINUSE|address already in use/i.test(String(error));
}

/**
 * Calls `start` with a free loopback port. A start that fails because its port is in use is called
 * again with another port, up to five attempts; any other failure is thrown at once. `start` stops
 * its own process before it throws.
 */
export async function startOnFreePort<T>(start: (port: number) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const port = await freeLoopbackPort();
    try {
      return await start(port);
    } catch (error) {
      if (attempt >= attempts || !isPortInUse(error)) {
        throw error;
      }
    }
  }
}

/**
 * Calls `start` again on `port`, the port its predecessor just released. A restart cannot move to
 * another port: callers keep the origin they were given. Another test can take the freed port
 * before the restart binds it, so a start that fails because the port is in use is retried on the
 * same port, after a short pause that grows with each attempt, up to five attempts. Any other
 * failure is thrown at once, and `start` stops its own process before it throws.
 */
export async function restartOnPort<T>(
  port: number,
  start: (port: number) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await start(port);
    } catch (error) {
      if (attempt >= attempts || !isPortInUse(error)) {
        throw error;
      }
      await Bun.sleep(50 * attempt);
    }
  }
}

/**
 * Whether process `pid` itself listens on loopback `port`. Linux reads /proc; macOS, the owner's
 * workstation, asks lsof for the listening sockets of that one process.
 */
export function listensOn(pid: number, port: number): boolean {
  return process.platform === "darwin" ? listensOnWithLsof(pid, port) : listensOnProc(pid, port);
}

/** macOS: lsof lists the TCP listeners of `pid` on `port`; it prints that pid only if it has one. */
function listensOnWithLsof(pid: number, port: number): boolean {
  const result = Bun.spawnSync({
    cmd: ["/usr/sbin/lsof", "-nP", "-a", "-p", String(pid), `-iTCP:${port}`, "-sTCP:LISTEN", "-t"],
    stdout: "pipe",
    stderr: "ignore",
  });
  const printed = result.stdout.toString().split("\n");
  return printed.some((line) => line.trim() === String(pid));
}

/** Linux: /proc/net/tcp* lists the sockets listening on `port`, and the pid's fds map to them. */
function listensOnProc(pid: number, port: number): boolean {
  try {
    const hex = port.toString(16).toUpperCase().padStart(4, "0");
    const inodes = new Set<string>();
    for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      let text = "";
      try {
        text = readFileSync(table, "utf-8");
      } catch {
        // A table this host does not have (no IPv6) lists no sockets.
      }
      for (const line of text.split("\n").slice(1)) {
        const [, local, , state, , , , , , inode] = line.trim().split(/\s+/);
        if (state === "0A" && local?.endsWith(`:${hex}`) && inode) {
          inodes.add(inode);
        }
      }
    }
    if (inodes.size === 0) {
      return false;
    }
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (match && inodes.has(match[1]!)) {
          return true;
        }
      } catch {
        // A descriptor that is not a socket, or that closed after the listing, is skipped.
      }
    }
  } catch {
    // No descriptor table for this pid: it cannot be listening here.
  }
  return false;
}

/**
 * The CPU time `pid` has used so far, as a string that changes while the process works. A readiness
 * wait uses it as its progress: a start that is slow but still computing keeps its stall window open,
 * and a start that hangs without CPU fails when the window ends (B118g). Linux reads utime and stime
 * from /proc; macOS asks ps for the cumulative time. A process that is gone reads as "gone".
 */
export function cpuProgress(pid: number | undefined): string {
  if (pid === undefined) {
    return "starting";
  }
  if (process.platform === "darwin") {
    const result = Bun.spawnSync({
      cmd: ["/bin/ps", "-o", "time=", "-p", String(pid)],
      stdout: "pipe",
      stderr: "ignore",
    });
    return result.stdout.toString().trim() || "gone";
  }
  try {
    // The fields after the command name, which is in parentheses: field 3 (state) is the first.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // utime is field 14 and stime field 15 of /proc/<pid>/stat.
    return `${fields[11]}+${fields[12]}`;
  } catch {
    return "gone";
  }
}

/**
 * The CPU time a start may use: many times what a healthy one was seen to need. A start that spins
 * moves its CPU time for ever, so that alone would never end the wait.
 */
const START_CPU_MS = 60_000;

/** The progress of a start: the CPU time of `pid`. Throws once a start that is not ready has used too much. */
export function startProgress(pid: number | undefined, limitMs = START_CPU_MS): string {
  const used = cpuProgress(pid);
  const [user, system] = used.split("+").map(Number);
  // Ticks of 10 ms; macOS and a process that is gone give no such number.
  const ms = ((user ?? Number.NaN) + (system ?? Number.NaN)) * 10;
  if (ms >= limitMs) {
    throw new Error(`The start spins: not ready after ${ms} ms of CPU time`);
  }
  return used;
}

/** The part of a spawned process that these helpers use: `Bun.spawn` returns it. */
export interface Child {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly exited: Promise<number>;
  readonly stdout?: ReadableStream<Uint8Array> | number | null | undefined;
  readonly stderr: ReadableStream<Uint8Array> | number | null | undefined;
  kill(signal?: number | NodeJS.Signals): void;
}

/**
 * The part of a child that names its port: its pid and a piped stdout. A `Bun.spawn` child has it,
 * and so has a `node:child_process` child, whose stdout is an async iterable too.
 */
export interface PortReporter {
  readonly pid?: number | undefined;
  readonly stdout?: AsyncIterable<Uint8Array> | number | null | undefined;
}

/** What a child with a piped stdout wrote: the port it named, and the whole text once it ends. */
export interface CapturedOutput {
  /** The port of the `listening on port N` line (D144). Rejects when stdout ends without one. */
  readonly port: Promise<number>;
  /** The whole stdout, resolved when the stream ends (the child has exited). */
  readonly text: Promise<string>;
}

// A whole line only: a line read in two parts must not give the port from its first part.
const boundPortLine = /^listening on port (\d+)\n/m;

/**
 * Reads a child's stdout once, for both its port line and its whole text. A child started on port 0
 * names the port the OS gave it on that line (D144), so the port is known only once it has written
 * the line. The text is the same stream read in full, so no output is lost to the port read.
 */
export function captureOutput(child: PortReporter): CapturedOutput {
  const stream = child.stdout;
  if (!stream || typeof stream === "number") {
    throw new Error("captureOutput needs a child whose stdout is piped");
  }
  const named = Promise.withResolvers<number>();
  // A caller that never awaits the port must not see an unhandled rejection when stdout ends first.
  named.promise.catch(() => {});
  const text = (async () => {
    const decoder = new TextDecoder();
    let written = "";
    let found = false;
    for await (const chunk of stream) {
      written += decoder.decode(chunk, { stream: true });
      const line = found ? null : boundPortLine.exec(written);
      if (line) {
        found = true;
        named.resolve(Number(line[1]));
      }
    }
    written += decoder.decode();
    named.reject(new Error(`Server exited before it reported its port. Its output: ${written}`));
    return written;
  })();
  return { port: named.promise, text };
}

/** Starts `captureOutput` for the child's stdout, so `port` and `text` are read from one stream. */
const captured = new WeakMap<PortReporter, CapturedOutput>();
export function outputOf(child: PortReporter): CapturedOutput {
  let output = captured.get(child);
  if (!output) {
    output = captureOutput(child);
    captured.set(child, output);
  }
  return output;
}

/**
 * The port a child started on port 0 names on its stdout line (D144). The wait is a stall window on
 * the child's CPU time, as in `healthWhenReady` (B118g): a start that is slow but still working is
 * not cut off, and one that stops without naming its port fails by name once `stallMs` has passed
 * with no CPU time used. One that spins fails once it has used `startCpuMs`. A child that exits first
 * fails at once, when its stdout ends.
 */
export async function reportedPort(
  child: PortReporter,
  stallMs = 15_000,
  startCpuMs = START_CPU_MS,
): Promise<number> {
  let port: number | undefined;
  let failure: unknown;
  outputOf(child).port.then(
    (value) => {
      port = value;
    },
    (error: unknown) => {
      failure = error;
    },
  );
  await untilState(
    () => {
      if (port !== undefined) {
        return true;
      }
      if (failure !== undefined) {
        throw failure;
      }
      return false;
    },
    {
      label: `Server did not report its port within ${stallMs / 1000} s of no CPU progress`,
      progress: () => startProgress(child.pid, startCpuMs),
      stallMs,
      intervalMs: 25,
    },
  );
  return port!;
}

/** The root URL of a test start on port 0: it is set before the bind, so it names no port (D144). */
export const portZeroRootUrl = "http://127.0.0.1";

/** The stderr a failed `readyOnPortZero` start wrote, as written, or undefined when none was read. */
export function startStderr(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("startStderr" in error)) {
    return undefined;
  }
  return typeof error.startStderr === "string" ? error.startStderr : undefined;
}

/**
 * Waits for a child started with `--port 0 --root-url <url>` (D144) to name its port and answer
 * /health on it, and returns the port. Each wait is a stall window of `stallMs` on the child's CPU
 * time. A start that fails is killed and reaped before its error is thrown, with the child's stderr
 * in its message when it is still unread; `startStderr` gives that stderr as written.
 */
export async function readyOnPortZero(
  child: Child,
  stallMs = 15_000,
): Promise<{ port: number; health: Response }> {
  try {
    const port = await reportedPort(child, stallMs);
    return { port, health: await healthWhenReady(child, port, stallMs) };
  } catch (error) {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
    await child.exited;
    const stream = child.stderr;
    const stderr =
      typeof stream === "object" && stream !== null && !stream.locked
        ? await new Response(stream).text()
        : "";
    if (!stderr.trim()) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(`${reason}: ${stderr.trim()}`, { cause: error }), {
      startStderr: stderr,
    });
  }
}

/**
 * Kills `child` once it hangs or spins: a busy host only makes it take longer. Returns what ends the
 * watch and gives the reason, empty when the child was not killed.
 */
function killWhenStalled(
  child: Pick<Child, "pid" | "kill">,
  label: string,
  limits: Pick<ProgressOptions, "idleMs" | "cpuMs"> = {},
): () => string {
  let stall = "";
  const settled = watchProgress({
    label,
    pids: () => (child.pid === undefined ? [] : [child.pid]),
    isOnlyPids: true,
    ...limits,
    onStall: (message) => {
      stall = message;
      child.kill("SIGKILL");
    },
  });
  return () => {
    settled();
    return stall;
  };
}

/**
 * What a child that has ended wrote to stderr, trimmed. Another process it started can hold the
 * stream open, so this gives what has come once nothing more comes for a second.
 */
async function lastWords(stderr: Child["stderr"]): Promise<string> {
  if (typeof stderr !== "object" || stderr === null || stderr.locked) {
    return "";
  }
  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  const next = () => Promise.race([reader.read(), Bun.sleep(1000)]);
  let written = "";
  for (let part = await next(); part && !part.done; part = await next()) {
    written += decoder.decode(part.value, { stream: true });
  }
  void reader.cancel().catch(() => {});
  return written.trim();
}

/** The exit code of a child that ends by itself. One that hangs or spins is killed, and fails by name. */
export async function exitOf(
  child: Child,
  label: string,
  limits: Pick<ProgressOptions, "idleMs" | "cpuMs"> = {},
): Promise<number> {
  const settled = killWhenStalled(child, label, limits);
  const code = await child.exited;
  const stall = settled();
  if (stall) {
    throw new Error(stall);
  }
  return code;
}

/**
 * The result of `work`, which needs `child` to go on running. When the child ends first, or hangs or
 * spins and is killed for it, this fails at once with the reason and the child's stderr.
 */
export async function whileRunning<T>(
  child: Child,
  label: string,
  work: Promise<T>,
  limits: Pick<ProgressOptions, "idleMs" | "cpuMs"> = {},
): Promise<T> {
  const settled = killWhenStalled(child, label, limits);
  const won = await Promise.race([
    work.then((value) => ({ value })),
    child.exited.then(() => undefined),
  ]).finally(settled);
  if (won) {
    return won.value;
  }
  const reason = settled() || `${label}: the process exited with code ${await child.exited}`;
  const written = await lastWords(child.stderr);
  throw new Error(written ? `${reason}: ${written}` : reason);
}

/** What a started fixture writes first, trimmed: the origin it listens on. */
export async function firstOutput(
  child: Child & { readonly stdout: ReadableStream<Uint8Array> },
): Promise<string> {
  const reader = child.stdout.getReader();
  const first = async () => {
    const { value } = await reader.read();
    // An output that ends without a word: the child's end tells why.
    return value ? new TextDecoder().decode(value).trim() : new Promise<never>(() => {});
  };
  try {
    return await whileRunning(child, "Fixture readiness", first());
  } finally {
    reader.releaseLock();
  }
}

/**
 * Stops a child with `signal`, and with SIGKILL when it was idle for `graceMs` without exiting, or
 * spins. Resolves with its exit code only after the process has exited, so it is reaped before the
 * caller goes on.
 */
export async function stopChild(
  child: Child,
  signal: NodeJS.Signals = "SIGTERM",
  graceMs = 5000,
): Promise<number> {
  if (child.exitCode === null) {
    child.kill(signal);
  }
  const settled = killWhenStalled(child, "the stop", { idleMs: graceMs });
  const code = await child.exited;
  const stall = settled();
  if (stall) {
    console.error(`${stall}: killed`);
  }
  return code;
}

/**
 * Resolves once the process answers /health on `port` and listens on it, or throws with its stderr
 * when it exits first.
 *
 * The window is a stall window, not a total budget (B118g): the child's CPU time is the progress, so
 * a start on a loaded host that is still computing is not cut off, and one that hangs without CPU
 * fails once `timeoutMs` (fifteen seconds by default) has passed with no CPU time used. One that
 * spins fails once it has used `startCpuMs`, and one that exits is seen at once.
 */
export async function healthWhenReady(
  child: Child,
  port: number,
  timeoutMs = 15_000,
  startCpuMs = START_CPU_MS,
): Promise<Response> {
  let response: Response | undefined;
  let last = "no answer yet";
  // Not `exitCode`, which stays null when a signal ended the child.
  let hasExited = false;
  void child.exited.then(() => {
    hasExited = true;
  });
  await untilState(
    async () => {
      if (hasExited) {
        throw new Error(`Server exited before it became ready: ${await lastWords(child.stderr)}`);
      }
      const answer = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Connection: "close" },
      }).catch(() => undefined);
      if (!answer) {
        last = "no answer";
        return false;
      }
      // Another server can hold the port and answer first: ready only when this child listens on it.
      if (child.pid === undefined || !listensOn(child.pid, port)) {
        last = `answered ${answer.status} but this process is not listening`;
        return false;
      }
      // An answer that has begun and breaks off is a fault, not a start that goes on.
      response = await withBody(answer);
      return true;
    },
    {
      label: "Server ready",
      progress: () => startProgress(child.pid, startCpuMs),
      stallMs: timeoutMs,
      intervalMs: 25,
      describe: () => last,
    },
  );
  return response!;
}
