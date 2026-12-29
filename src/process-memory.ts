import { readFileSync, writeFileSync } from "node:fs";

/** Set a floor before serving, so helpers inherit it and a higher supervisor setting wins. */
export function applyOomScoreAdj(value: string | undefined): void {
  if (value === undefined) {
    return;
  }
  const score = Number(value);
  if (!/^[0-9]+$/.test(value) || score > 1000) {
    throw new Error("IGLO_EMAIL_OOM_SCORE_ADJ must be a decimal integer from 0 to 1000");
  }

  const path = "/proc/self/oom_score_adj";
  const read = () => {
    const raw = readFileSync(path, "utf-8").trim();
    if (!/^-?\d+$/.test(raw)) {
      throw new Error(`Invalid value in ${path}`);
    }
    return Number(raw);
  };
  try {
    if (read() < score) {
      writeFileSync(path, String(score), { flag: "r+" });
      if (read() < score) {
        throw new Error(`${path} remained below ${score}`);
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot apply IGLO_EMAIL_OOM_SCORE_ADJ: ${reason}`, { cause: error });
  }
}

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
