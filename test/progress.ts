// Waits that do not depend on how fast the host is. A wait fails when nothing the test can see has
// moved while its processes were either idle (they hang) or computing (they spin). Time in which one
// of them waits for a CPU, the disk or a swapped-out page counts as neither, so a slow host only
// takes longer. Where pages are read in between, or this process is watched and uses the disk, idle
// time counts for a quarter. "Its processes" are this one and all below it, and those of `pids` with
// all below them; with `isOnlyPids` only the latter, and then nothing this one does is left out of
// their idle time. A test's own time limit is then only the last resort, and stays far away.
//
// Two things a caller must know. Its own polling counts as CPU time, so it pauses between two looks:
// one that does not turns `cpuMs` into a clock that runs while the others wait for the disk.
// And idle time adds up over all short bursts of work until `progress` changes, so a wait for
// something that takes long without a visible step gives it one, such as the CPU time used.
//
// CPU time counts also while another watched process waits for the disk: a page that animates all the
// while uses its budget then. Leaving that out would hide a process that spins beside such a wait.
//
// No limit in a test sees an endless loop without a pause in this process's own main thread: it keeps
// every timer from running, this watch too. Linux only, like the test run. Only `node:` imports and
// no path alias, because Playwright loads this file in Node.
import { readFileSync, readdirSync } from "node:fs";

export interface ProgressOptions {
  /** Starts a failure message, so the wait is named by the test that owns it. */
  label: string;
  /** What the test can see moving: messages received, rows written. A change starts both counts anew. */
  progress?: () => string | number;
  /** Time the processes may be idle without progress. */
  idleMs?: number;
  /** Whether they are expected to be idle now, so that time doesn't count. Their CPU time still does. */
  resting?: () => boolean;
  /** CPU time the processes may use without progress. */
  cpuMs?: number;
  /** Processes to watch, each with all below it, that this one has not started. */
  pids?: () => ReadonlyArray<number>;
  /** Leaves out this process and what else it has started, so only `pids` are watched. */
  isOnlyPids?: boolean;
  /** Time between two looks at the processes. One reads a few files for each of their threads. */
  sampleMs?: number;
  /** Adds the state a test is waiting on to the failure message. */
  describe?: () => string;
}

/** For a test whose waits all go through this file: far beyond what a slow host needs. */
export const LAST_RESORT_MS = 3_600_000;
const GONE = new Set(["ENOENT", "ESRCH"]);

/** What `read` gives, or `gone` when the process has ended, which can also happen while reading. */
function unlessGone<T>(read: () => T, gone: T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof Error && "code" in error && GONE.has(String(error.code))) {
      return gone;
    }
    throw error;
  }
}
const text = (path: string) => unlessGone(() => readFileSync(path, "utf-8"), "");
/** The fields of a `stat` file after the name, which may itself hold spaces: the state is first. */
const fields = (stat: string) => stat.slice(stat.lastIndexOf(")") + 2).split(" ");

/** The processes `pid` has started, from any of its threads, that still run. */
export const childrenOf = (pid: number): Array<number> =>
  unlessGone(() => readdirSync(`/proc/${pid}/task`), []).flatMap((thread) =>
    text(`/proc/${pid}/task/${thread}/children`).split(" ").filter(Boolean).map(Number),
  );

/** `pid` and every process below it. */
export const processTree = (pid: number): Array<number> => [
  pid,
  ...childrenOf(pid).flatMap((child) => processTree(child)),
];

/** Whether a thread of `pid` computes, or waits for a CPU (R), the disk or a swapped-out page (D). */
const busy = (pid: number) =>
  unlessGone(() => readdirSync(`/proc/${pid}/task`), []).some(
    // This process's main thread is running at this moment; `ownMs` covers it.
    (thread) =>
      Number(thread) !== process.pid &&
      /^[RD]/.test(fields(text(`/proc/${pid}/task/${thread}/stat`))[0] ?? ""),
  );

/** Linux counts CPU time, and the moment a process started, in ticks of 10 ms. */
const TICK_MS = 10;

/** What `pid` has used so far, or undefined when it is gone. */
function usageOf(pid: number) {
  const stat = fields(text(`/proc/${pid}/stat`));
  if (stat.length < 20) {
    return undefined;
  }
  const at = (index: number) => Number(stat[index]);
  return {
    pid,
    /** The start tells a process from an earlier one with the same pid. */
    started: at(19) * TICK_MS,
    own: (at(11) + at(12)) * TICK_MS,
    /** The CPU time of the children it has waited for, and of theirs. */
    children: (at(13) + at(14)) * TICK_MS,
    /** Pages it had to wait for: from a file, or swapped out. */
    faults: at(9),
  };
}
type Usage = NonNullable<ReturnType<typeof usageOf>>;

/** The time this process's main thread has computed or waited for a CPU, in ms. */
function ownMs(): number {
  const [ran, waited] = text(`/proc/${process.pid}/task/${process.pid}/schedstat`).split(" ");
  return (Number(ran) + Number(waited)) / 1e6;
}
/** Time since the host started, in ms: the clock of `Usage.started`. */
const hostMs = () => Number(text("/proc/uptime").split(" ")[0]) * 1000;

/** Blocks this process has read from or written to a disk; a file in memory counts none. */
function ownBlocks(): number {
  const { fsRead, fsWrite } = process.resourceUsage();
  return fsRead + fsWrite;
}

/**
 * Idle time in an interval in which a process waited for a page, or this one, if watched, used the disk, counts
 * as this part of it. A look finds a wait that lasts (D), and between two looks there can be many
 * short ones; and this process's main thread, which looks, never finds itself waiting for the disk,
 * as a commit of SQLite makes it. But a hang beside something that reads a page or writes a row now
 * and then must still be told, after 80 s instead of 20.
 */
const DISK_SHARE = 1 / 4;

/** Counts the idle and the CPU time of the watched processes from one `sample` to the next. */
function createMeter(roots: () => ReadonlyArray<number>, sampleMs: number) {
  /** The last look at every process seen, by pid and start. */
  const seen = new Map<string, Usage>();
  /** When each root started: a pid that names a later process is no longer watched. */
  const starts = new Map<number, number>();
  const key = (usage: Usage) => `${usage.pid} ${usage.started}`;
  const watched = (pid: number) => {
    const started = usageOf(pid)?.started;
    if (started === undefined) {
      return false;
    }
    if (!starts.has(pid)) {
      starts.set(pid, started);
    }
    return starts.get(pid) === started;
  };
  const read = () => {
    const at = { at: performance.now(), host: hostMs() };
    const own = ownMs();
    const all = [...new Set(roots().filter(watched).flatMap(processTree))];
    // What this process computes and writes says nothing about others that are watched alone.
    const isWatched = all.includes(process.pid);
    return {
      ...at,
      own: isWatched ? own : 0,
      blocks: isWatched ? ownBlocks() : 0,
      busy: all.some(busy),
      processes: all.flatMap((pid) => usageOf(pid) ?? []),
    };
  };
  let last = read();
  last.processes.forEach((usage) => seen.set(key(usage), usage));
  return () => {
    const now = read();
    let [own, children, faults] = [0, 0, 0];
    for (const usage of now.processes) {
      // One that is older than the last look and new here has joined: what it used before is not
      // charged. The host's clock and the start are rounded down to a tick.
      const born = usage.started >= last.host - 2 * TICK_MS;
      const before = seen.get(key(usage)) ?? (born ? { own: 0, children: 0, faults: 0 } : usage);
      own += usage.own - before.own;
      children += usage.children - before.children;
      faults += usage.faults - before.faults;
    }
    // Its parent takes over the time of a child that ended; the part seen here is charged already.
    const present = new Set(now.processes.map(key));
    const ended = last.processes
      .filter((usage) => !present.has(key(usage)))
      .reduce((sum, usage) => sum + usage.own + usage.children, 0);
    now.processes.forEach((usage) => seen.set(key(usage), usage));
    // A timer that comes late was held up by this process's own work or its own disk, and what the
    // others did meanwhile is unknown: one look counts for no more than the time between two.
    const elapsed = Math.min(now.at - last.at, sampleMs);
    const share = faults > 0 || now.blocks > last.blocks ? DISK_SHARE : 1;
    const idle = now.busy ? 0 : share * Math.max(0, elapsed - (now.own - last.own));
    last = now;
    return { idle, cpu: own + Math.max(0, children - ended) };
  };
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** Idle and CPU time used without progress, in ms. */
export interface Unmoved {
  idle: number;
  cpu: number;
}

/**
 * Watches from now until the function it returns is called, which gives the most idle and the most
 * CPU time used without progress. A hang or a spin ends the watch and is told to `onStall`, once.
 */
export function watchProgress(
  options: ProgressOptions & { onStall: (message: string) => void },
): () => Unmoved {
  const { label, progress = () => "", idleMs = 20_000, cpuMs = 60_000, sampleMs = 250 } = options;
  const resting = options.resting ?? (() => false);
  const others = options.pids ?? (() => []);
  const sample = createMeter(
    options.isOnlyPids ? others : () => [process.pid, ...others()],
    sampleMs,
  );
  const most = { idle: 0, cpu: 0 };
  let mark = progress();
  let used = { idle: 0, cpu: 0 };
  const timer = setInterval(() => {
    const { idle: still, cpu } = sample();
    const idle = resting() ? 0 : still;
    const now = progress();
    used = now === mark ? { idle: used.idle + idle, cpu: used.cpu + cpu } : { idle: 0, cpu: 0 };
    mark = now;
    most.idle = Math.max(most.idle, used.idle);
    most.cpu = Math.max(most.cpu, used.cpu);
    if (used.idle < idleMs && used.cpu < cpuMs) {
      return;
    }
    clearInterval(timer);
    const why = used.idle < idleMs ? "spins" : "hangs";
    const detail = [mark, options.describe?.()].filter(Boolean).join("; ");
    options.onStall(
      `${label}: ${why}, no progress in ${Math.round(used.idle)} ms idle and ` +
        `${used.cpu} ms of CPU time${detail ? ` (${detail})` : ""}`,
    );
  }, sampleMs);
  return () => {
    clearInterval(timer);
    return most;
  };
}

/** The result of `work`, or an error that names it once it hangs or spins without progress. */
export async function whileProgress<T>(work: Promise<T>, options: ProgressOptions): Promise<T> {
  const stalled = Promise.withResolvers<never>();
  const stop = watchProgress({
    ...options,
    onStall: (message) => stalled.reject(new Error(message)),
  });
  try {
    return await Promise.race([work, stalled.promise]);
  } finally {
    stop();
  }
}

/** Resolves once `done()` is true; fails as `whileProgress` does, also when `done` never answers. */
export async function untilProgress(
  done: () => boolean | Promise<boolean>,
  options: ProgressOptions,
): Promise<void> {
  let over = false;
  const poll = async () => {
    while (!over && !(await done())) {
      await pause(25);
    }
  };
  await whileProgress(poll(), options).finally(() => {
    over = true;
  });
}
