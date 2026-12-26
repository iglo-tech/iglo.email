import { existsSync, readFileSync } from "node:fs";
import { whileProgress } from "@/test/progress";
import { cpuProgress } from "@/test/serve-port";

/**
 * The CPU time this process has used since `started` (a `process.cpuUsage()`), in ms. A limit on
 * what a computation costs holds on a busy host too, where the wall time also counts the waiting.
 */
export function cpuMs(started: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(started);
  return (user + system) / 1000;
}

/**
 * The result of `work`, which may use `limitMs` of CPU time in this process and its children. Work
 * that holds up this process's own thread is only seen once it is over, and fails then.
 */
export async function withinCpu<T>(
  label: string,
  limitMs: number,
  work: () => T | Promise<T>,
): Promise<T> {
  const started = process.cpuUsage();
  const running = (async () => work())();
  const result = await whileProgress(running, { label, cpuMs: limitMs });
  const used = Math.round(cpuMs(started));
  if (used >= limitMs) {
    throw new Error(`${label}: spins, took ${used} ms of CPU time, the limit is ${limitMs}`);
  }
  return result;
}

/** The CPU time a running child has used, in ms: Linux counts it in ticks of 10 ms. */
export function childCpuMs(pid: number): number {
  const [user, system] = cpuProgress(pid).split("+").map(Number);
  return ((user ?? Number.NaN) + (system ?? Number.NaN)) * 10;
}

/**
 * How long this process's main thread has been ready to run while the host gave it no CPU, in ms. A
 * kernel without scheduler statistics has no such file, or one that says 0: then nothing is left out
 * and the limit is one on plain elapsed time.
 */
function heldUpMs(): number {
  const path = `/proc/self/task/${process.pid}/schedstat`;
  if (!existsSync(path)) {
    return 0;
  }
  const [, waited] = readFileSync(path, "utf-8").split(" ");
  return Number(waited) / 1e6;
}

/**
 * Starts a stopwatch, in ms, that leaves out the time in which the host kept this process's main
 * thread waiting for a CPU. All other time counts: computing, and also a thread that is blocked or
 * asleep, which CPU time alone does not show.
 */
export function stopwatch(): () => number {
  const started = performance.now() - heldUpMs();
  return () => performance.now() - heldUpMs() - started;
}
