import { readFileSync } from "node:fs";

/**
 * The memory a process holds, native allocations included: resident and swapped out, since under
 * memory pressure the kernel moves pages to swap and the resident part alone stays small. A kernel
 * without swap support names no VmSwap. Null when the process cannot be read.
 */
export function memoryKiB(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf-8");
    const resident = /^VmRSS:\s*(\d+)/m.exec(status);
    const swapped = /^VmSwap:\s*(\d+)/m.exec(status);
    return resident ? Number(resident[1]) + Number(swapped?.[1] ?? 0) : null;
  } catch {
    return null;
  }
}
