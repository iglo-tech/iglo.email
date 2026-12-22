// Work on a stranger's bytes happens in a process of its own: one that takes too long or too much
// memory is killed, and the server only ever waits for it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "@/clock";

type Child = Pick<Bun.PipedSubprocess, "pid" | "exitCode" | "exited" | "stdout" | "kill">;
export type ChildCommand = Array<string> | ((input: Uint8Array) => Child);

/** The compiled executable started again with `argument`, or `file` of this directory by Bun. */
export function childCommand(argument: string, file: string) {
  return import.meta.path.startsWith("/$bunfs/")
    ? [process.execPath, argument]
    : [process.execPath, join(import.meta.dir, file)];
}

/** What the child wrote for `input`; null when it failed, ran out of time or grew too large. */
export async function runChild(
  command: ChildCommand,
  input: Uint8Array,
  limits: { clock: Clock; deadlineMs: number; maxRssKiB: number },
): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const child =
      typeof command === "function"
        ? command(input)
        : Bun.spawn(command, {
            stdin: input,
            stdout: "pipe",
            stderr: "ignore",
            env: { PATH: "" },
          });
    const deadline = new AbortController();
    const kill = () => child.kill("SIGKILL");
    void limits.clock.sleep(limits.deadlineMs, deadline.signal).then(kill, () => {});
    // Like the query runner, limit the child's resident memory, including native allocations.
    const watchdog = setInterval(() => {
      try {
        const rss = /^VmRSS:\s*(\d+)/m.exec(readFileSync(`/proc/${child.pid}/status`, "utf-8"));
        if (!rss || Number(rss[1]) > limits.maxRssKiB) {
          kill();
        }
      } catch {
        kill();
      }
    }, 5);
    try {
      const [code, bytes] = await Promise.all([child.exited, new Response(child.stdout).bytes()]);
      return code === 0 ? bytes : null;
    } finally {
      deadline.abort();
      clearInterval(watchdog);
      if (child.exitCode === null) {
        kill();
        await child.exited;
      }
    }
  } catch {
    return null;
  }
}
