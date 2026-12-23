// Work on a stranger's bytes happens in a process of its own: one that takes too long or too much
// memory is killed, and the server only ever waits for it.
import { dlopen, FFIType } from "bun:ffi";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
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

const PR_SET_PDEATHSIG = 1;
/**
 * For the child itself, before anything else: the kernel ends it when the server dies, however that
 * happens. Work that never yields could not notice a closed pipe.
 */
export function endWithParent() {
  if (process.platform === "linux") {
    const libc = dlopen("libc.so.6", {
      prctl: { args: [FFIType.i32, FFIType.u64], returns: FFIType.i32 },
    });
    libc.symbols.prctl(PR_SET_PDEATHSIG, constants.signals.SIGKILL);
    libc.close();
  }
}

/** What `source` gives, or null as soon as it is more than `most` bytes. */
async function upTo(source: AsyncIterable<Uint8Array>, most: number) {
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > most) {
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/**
 * The memory a process holds, native allocations included: resident and swapped out, since under
 * memory pressure the kernel moves pages to swap and the resident part alone stays small. A kernel
 * without swap support names no VmSwap. Null when the process cannot be read.
 */
function memoryKiB(pid: number) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf-8");
    const resident = /^VmRSS:\s*(\d+)/m.exec(status);
    const swapped = /^VmSwap:\s*(\d+)/m.exec(status);
    return resident ? Number(resident[1]) + Number(swapped?.[1] ?? 0) : null;
  } catch {
    return null;
  }
}

/** What the child wrote for `input`; null when it failed, ran out of time or grew too large. */
export async function runChild(
  command: ChildCommand,
  input: Uint8Array,
  limits: { clock: Clock; deadlineMs: number; maxMemoryKiB: number; maxOutput: number },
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
    const watchdog = setInterval(() => {
      const used = memoryKiB(child.pid);
      if (used === null || used > limits.maxMemoryKiB) {
        kill();
      }
    }, 5);
    try {
      const bytes = await upTo(child.stdout, limits.maxOutput);
      return bytes && (await child.exited) === 0 ? bytes : null;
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
