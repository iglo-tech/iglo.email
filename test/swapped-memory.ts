// Memory in swap, for the tests of the memory limits of child processes.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { childrenOf, untilProgress, whileProgress } from "@/test/progress";
import { endsWithParent } from "@/test/ends-with-parent";

/** A field of a /proc file, in MiB. */
const field = (text: string, name: string) =>
  Number(new RegExp(`^${name}:\\s*(\\d+)`, "m").exec(text)?.[1] ?? 0) / 1024;

/** Whether the host has swap for `size` MiB. A test that needs it is skipped without, and says so. */
export function hasSwap(size: number): boolean {
  const free =
    process.platform === "linux" ? field(readFileSync("/proc/meminfo", "utf-8"), "SwapFree") : 0;
  if (free < size) {
    console.warn(`SKIPPED: a test of swapped-out memory needs ${size} MiB of free swap`);
  }
  return free >= size;
}

/**
 * SQL that holds 1 GB again and again and never ends. A memory limit that works has all the time it
 * needs to see it, however late it looks; without one the query spins.
 */
export const ENDLESS_MEMORY_SQL =
  "(WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + (length(randomblob(1000000000)) > 0) FROM c) SELECT count(*) FROM c) > 0";
/** A time limit that no test reaches: only the memory limit decides. */
export const NO_TIME_LIMIT_MS = 2 ** 31 - 1;

/** A child takes its memory in pieces of this many MiB. */
const PIECE = 16;

/**
 * Code for a Bun child: writes to `size` MiB of private memory. With `peaks`, each piece is moved to
 * swap at once, and then the most the child has ever had resident is added to that file, in KiB.
 */
export const takeMemory = (size: number, peaks?: string) => `
  const libc = require("bun:ffi").dlopen("libc.so.6", {
    mmap: { args: ["u64", "u64", "i32", "i32", "i32", "i64"], returns: "ptr" },
    memset: { args: ["ptr", "i32", "u64"], returns: "ptr" },
    madvise: { args: ["ptr", "u64", "i32"], returns: "i32" },
  }).symbols;
  const { appendFileSync, readFileSync } = require("node:fs");
  const [READ_WRITE, PRIVATE_ANONYMOUS, MADV_PAGEOUT] = [3, 0x22, 21];
  const piece = ${PIECE} * 1024 * 1024;
  const peaks = ${JSON.stringify(peaks ?? "")};
  for (let taken = 0; taken < ${size}; taken += ${PIECE}) {
    const at = libc.mmap(0, piece, READ_WRITE, PRIVATE_ANONYMOUS, -1, 0);
    libc.memset(at, 1, piece);
    if (peaks) {
      libc.madvise(at, piece, MADV_PAGEOUT);
      appendFileSync(peaks, /VmHWM:\\s*(\\d+)/.exec(readFileSync("/proc/self/status", "utf-8"))[1] + "\\n");
    }
  }
`;

/**
 * Fails unless the child that wrote `peaks` never had `limit` MiB resident, up to the moment it was
 * stopped: then a limit that stopped it has counted its swap. After its last line it can have added
 * one piece. A host can have swap and still keep the pages; a memory test on it would show nothing.
 */
export function expectSwapped(peaks: string, limit: number): void {
  const lines = existsSync(peaks) ? readFileSync(peaks, "utf-8").trim().split("\n") : [];
  const most = Number(lines.at(-1) ?? Number.NaN) / 1024 + PIECE;
  if (!(most < limit)) {
    throw new Error(
      `This host did not move the child's memory to swap: up to ${most} MiB resident, limit ${limit} MiB`,
    );
  }
}

/**
 * What `run` answers for a child that moves `size` MiB to swap and then ends normally with `output`:
 * without a limit in its way, and with `limit` MiB, which its resident memory never reaches.
 */
export async function swappedChild<T>(
  directory: string,
  options: { size: number; limit: number; output: string },
  run: (command: Array<string>, memoryBytes: number) => Promise<T>,
): Promise<{ unlimited: T; limited: T }> {
  const held = async (name: string, limit: number) => {
    const [taken, go, peaks] = [
      join(directory, `${name}-taken`),
      join(directory, `${name}-go`),
      join(directory, `${name}-peaks`),
    ];
    const code = `${takeMemory(options.size, peaks)}
      const { existsSync, writeFileSync } = require("node:fs");
      writeFileSync(${JSON.stringify(taken)}, "");
      while (!existsSync(${JSON.stringify(go)})) await Bun.sleep(5);
      console.log(${JSON.stringify(options.output)});`;
    let ended = false;
    const before = new Set(childrenOf(process.pid));
    const answer = run(endsWithParent(process.execPath, "-e", code), limit * 1024 * 1024).finally(
      () => {
        ended = true;
      },
    );
    try {
      await untilProgress(() => ended || existsSync(taken), {
        label: `memory of the ${name} child`,
      });
      // The limited child is left as it is: only the limit ends it, and without one it hangs.
      if (name === "free") {
        writeFileSync(go, "");
      }
      const result = await whileProgress(answer, { label: `the ${name} child` });
      expectSwapped(peaks, options.limit);
      return result;
    } finally {
      // A child that no limit ended is not left behind with its memory. `run` waits for its end.
      if (!ended) {
        for (const pid of childrenOf(process.pid).filter((child) => !before.has(child))) {
          process.kill(pid, "SIGKILL");
        }
        await answer.catch(() => {});
      }
    }
  };
  return {
    unlimited: await held("free", 8 * options.size),
    limited: await held("limited", options.limit),
  };
}
