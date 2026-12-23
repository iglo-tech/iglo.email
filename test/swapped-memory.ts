// Memory in swap, for the tests of the memory limits of child processes.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

/** Code for a Bun child: writes to `size` MiB of private memory, with `swap` moved to swap at once. */
export const takeMemory = (size: number, swap: boolean) => `
  const libc = require("bun:ffi").dlopen("libc.so.6", {
    mmap: { args: ["u64", "u64", "i32", "i32", "i32", "i64"], returns: "ptr" },
    memset: { args: ["ptr", "i32", "u64"], returns: "ptr" },
    madvise: { args: ["ptr", "u64", "i32"], returns: "i32" },
  }).symbols;
  const [READ_WRITE, PRIVATE_ANONYMOUS, MADV_PAGEOUT] = [3, 0x22, 21];
  const piece = 16 * 1024 * 1024;
  for (let taken = 0; taken < ${size}; taken += 16) {
    const at = libc.mmap(0, piece, READ_WRITE, PRIVATE_ANONYMOUS, -1, 0);
    libc.memset(at, 1, piece);
    if (${swap}) libc.madvise(at, piece, MADV_PAGEOUT);
  }
  const status = require("node:fs").readFileSync("/proc/self/status", "utf-8");
`;

/**
 * Fails unless a child's /proc status shows less than `limit` MiB resident and more with swap. A host
 * can have swap and still keep the pages; a memory test on it would show nothing.
 */
export function expectSwapped(status: string, limit: number): void {
  const [resident, swapped] = [field(status, "VmRSS"), field(status, "VmSwap")];
  if (resident >= limit || resident + swapped <= limit) {
    throw new Error(
      `This host did not move the child's memory to swap: ${resident} MiB resident, ${swapped} MiB in swap`,
    );
  }
}

/**
 * What `run` answers for a child that holds `size` MiB in swap and then ends normally with `output`:
 * first without a limit in its way, to see that the memory is in swap, then with `limit` MiB. The
 * child waits until this process's timers have run, so a slow host cannot let it slip through.
 */
export async function swappedChild<T>(
  directory: string,
  options: { size: number; limit: number; output: string },
  run: (command: Array<string>, memoryBytes: number) => Promise<T>,
): Promise<{ unlimited: T; limited: T }> {
  const held = async (name: string, limit: number) => {
    const [taken, go] = [join(directory, `${name}-taken`), join(directory, `${name}-go`)];
    const code = `${takeMemory(options.size, true)}
      const { existsSync, renameSync, writeFileSync } = require("node:fs");
      writeFileSync(${JSON.stringify(`${taken}-new`)}, status);
      renameSync(${JSON.stringify(`${taken}-new`)}, ${JSON.stringify(taken)});
      while (!existsSync(${JSON.stringify(go)})) await Bun.sleep(5);
      console.log(${JSON.stringify(options.output)});`;
    let ended = false;
    const answer = run([process.execPath, "-e", code], limit * 1024 * 1024).finally(() => {
      ended = true;
    });
    while (!ended && !existsSync(taken)) {
      await Bun.sleep(5);
    }
    await Bun.sleep(100);
    writeFileSync(go, "");
    return { answer: await answer, status: existsSync(taken) ? readFileSync(taken, "utf-8") : "" };
  };
  const free = await held("free", 8 * options.size);
  expectSwapped(free.status, options.limit);
  return { unlimited: free.answer, limited: (await held("limited", options.limit)).answer };
}
