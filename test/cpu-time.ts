import { existsSync, readFileSync } from "node:fs";

/**
 * The CPU time this process has used since `started` (a `process.cpuUsage()`), in ms. A limit on
 * what a computation costs holds on a busy host too, where the wall time also counts the waiting.
 */
export function cpuMs(started: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(started);
  return (user + system) / 1000;
}

/**
 * How long a process's main thread has been ready to run while the host gave it no CPU, in ms. A
 * kernel without scheduler statistics has no such file, or one that says 0: then nothing is left out
 * and the limit is one on plain elapsed time.
 */
function heldUpMs(pid: number): number {
  const path = `/proc/${pid}/task/${pid}/schedstat`;
  if (!existsSync(path)) {
    return 0;
  }
  const [, waited] = readFileSync(path, "utf-8").split(" ");
  return Number(waited) / 1e6;
}

/**
 * Starts a stopwatch for an answer from the process `pid`, in ms. It leaves out the time in which
 * the host kept that process or this one waiting for a CPU. All other time counts: computing, and
 * also a thread that is blocked or asleep, which CPU time alone does not show.
 */
export function answerTimer(pid: number): () => number {
  const heldUp = () => heldUpMs(pid) + heldUpMs(process.pid);
  const heldUpBefore = heldUp();
  const started = performance.now();
  return () => performance.now() - started - (heldUp() - heldUpBefore);
}
