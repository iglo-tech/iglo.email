import { cpuProgress } from "@/test/serve-port";

/**
 * The CPU time this process has used since `started` (a `process.cpuUsage()`), in ms. A limit on
 * what a computation costs holds on a busy host too, where the wall time also counts the waiting.
 */
export function cpuMs(started: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(started);
  return (user + system) / 1000;
}

/** The CPU time a running child has used, in ms: Linux counts it in ticks of 10 ms. */
export function childCpuMs(pid: number): number {
  const [user, system] = cpuProgress(pid).split("+").map(Number);
  return ((user ?? Number.NaN) + (system ?? Number.NaN)) * 10;
}
