// Bounded waits for a condition that depends on real I/O (a write on the thread pool, a loopback
// SMTP sink answering) or on steps of an injected clock.
//
// A busy host does not end a wait. What counts is measured by `test/progress.ts`: the time in which
// this process and all it has started are idle (they hang), and the CPU time they use (they spin),
// each since the last progress. Time spent waiting for a CPU or the disk is neither. A wait that
// reaches a limit fails with a diagnostic that names it (docs/perf/B49-drive-bound.md).
import { watchProgress } from "@/test/progress";
import type { ProgressOptions } from "@/test/progress";

/**
 * Idle time without progress. On a quiet host a hang is told after about 4 s, and after about 6 s in a
 * wait that steps a clock: there idle time counts only once a check has been open for this long.
 */
const IDLE_MS = 3000;
/**
 * CPU time without progress in a wait that steps a clock: such a wait computes all the time, so this
 * is what ends one that never gets there. It is five times the most a wait here was seen to use
 * (docs/perf/B49-drive-bound.md).
 */
const CLOCK_CPU_MS = 5000;
/** The same for a state wait, which itself sleeps: only the work it waits for uses this. */
const STATE_CPU_MS = 20_000;

/**
 * Real time after which a wait that is still open says so on stderr. It is not failed for that: it may
 * only be slow. But a run that someone ends, or a test's own timeout, would leave no name.
 */
const TELL_MS = 20_000;

/** The state a failed wait adds to its message. */
async function detailOf(describe: (() => string | Promise<string>) | undefined): Promise<string> {
  const detail = describe
    ? await Promise.resolve()
        .then(describe)
        .catch((error: unknown) => `state unavailable (${error})`)
    : "";
  return detail && `; ${detail}`;
}

/**
 * Runs `poll` until it ends, or until a hang or a spin, whose message it returns. `poll` stops once
 * `stalled()` is true; one that is stuck in an answer that never comes is left behind.
 */
async function orStall(
  poll: (stalled: () => boolean) => Promise<void>,
  limits: Pick<ProgressOptions, "label" | "progress" | "idleMs" | "cpuMs" | "resting">,
  describe: (() => string | Promise<string>) | undefined,
  tellMs = TELL_MS,
): Promise<string | undefined> {
  const stall = Promise.withResolvers<string>();
  let over = false;
  const stop = watchProgress({
    ...limits,
    onStall: (message) => {
      over = true;
      stall.resolve(message);
    },
  });
  const tell = async () => {
    const detail = await detailOf(describe);
    console.error(`${limits.label}: still waiting after ${tellMs / 1000} s${detail}`);
  };
  const teller = setTimeout(() => void tell(), tellMs);
  try {
    return await Promise.race([poll(() => over).then(() => undefined), stall.promise]);
  } finally {
    over = true;
    clearTimeout(teller);
    stop();
  }
}

export interface StateWaitOptions {
  /** Starts a failure message, so the wait is named by the test that owns it. */
  label: string;
  /** What moves while the work goes on, for example the rows' statuses. A change restarts the stall. */
  progress?: () => string | Promise<string>;
  /** Idle time that `progress` may stay the same before the wait fails. */
  stallMs?: number;
  /** Real time between checks. */
  intervalMs?: number;
  /** Adds the state a test is waiting on to the failure message. */
  describe?: () => string | Promise<string>;
}

/**
 * Resolves once `done()` is true, polling in real time. It fails by name only when `progress()` has
 * not changed while the processes were idle for `stallMs` or computed for longer than that: a stall,
 * not a total limit. The test's own timeout still bounds a body that never ends (B118c item 1).
 * Use this for a state that another part of the system changes; use `waitWall` on an injected clock.
 */
export async function untilState(
  done: () => boolean | Promise<boolean>,
  options: StateWaitOptions,
): Promise<void> {
  const { label, progress = () => "", stallMs = IDLE_MS, intervalMs = 25, describe } = options;
  let mark = "";
  const poll = async (stalled: () => boolean) => {
    mark = await progress();
    let reached = false;
    while (!stalled() && !reached) {
      let answer: boolean | undefined;
      const check = (async () => {
        answer = await done();
      })();
      await Promise.race([check, Bun.sleep(intervalMs)]);
      // While a check is open, `progress` can still end the wait, as a start that spins does. What it
      // gives is no progress then: the CPU time of an idle server moves now and then too.
      while (answer === undefined && !stalled()) {
        await progress();
        await Promise.race([check, Bun.sleep(intervalMs)]);
      }
      reached = answer === true;
      if (!reached) {
        mark = await progress();
        await Bun.sleep(intervalMs);
      }
    }
  };
  const stall = await orStall(
    poll,
    {
      label,
      progress: () => mark,
      idleMs: stallMs,
      cpuMs: Math.max(STATE_CPU_MS, 2 * stallMs),
    },
    describe,
  );
  if (stall) {
    throw new Error(stall + (await detailOf(describe)));
  }
}

export interface WaitOptions {
  /** Starts a failure message, so the wait is named by the test that owns it. */
  label?: string;
  /** Moves an injected clock forward by `ms` after each unmet check. */
  advance?: (ms: number) => void;
  /** Clock step per unmet check, used with `advance`. */
  step?: number;
  /** Most checks: the end of a wait whose steps are few and known. */
  limit?: number | undefined;
  /** What moves besides the clock, for example the messages received. A change restarts both limits. */
  progress?: (() => string | number) | undefined;
  /** Time the processes may be idle without progress. */
  idleMs?: number;
  /** CPU time the processes, this wait included, may use without progress. */
  cpuMs?: number | undefined;
  /** Real time after which the open wait names itself on stderr, without failing. */
  tellMs?: number;
  /** Adds the state a test is waiting on to the failure message. */
  describe?: () => string | Promise<string>;
}

/** How long a wait without a clock polls without a pause, for a state that lasts only a moment. */
const EAGER_MS = 250;

/**
 * Resolves once `done()` is true. Each unmet check lets I/O and microtasks run (three zero-length
 * sleeps) and advances the clock by `step`. A step of the clock is no progress. Rejects with the
 * reason it stopped.
 *
 * With a clock it never pauses: that would change how the clock and real I/O interleave. Its own
 * polling then uses the CPU time, so `cpuMs` ends it, and idle time counts only once a single check
 * has been open for `idleMs`: the short waits of many checks, for the disk or an answer, are no hang.
 * Without a clock it soon pauses between checks, so that its polling does not count against work that
 * waits for the disk, and a hang is idle time.
 */
export async function waitWall(
  done: () => boolean | Promise<boolean>,
  options: WaitOptions = {},
): Promise<void> {
  const {
    label = "wait",
    advance,
    step = 50,
    limit = Infinity,
    progress = () => "",
    idleMs = IDLE_MS,
    cpuMs = CLOCK_CPU_MS,
    tellMs,
    describe,
  } = options;
  const started = performance.now();
  let reached = false;
  let i = 0;
  let asked = started;
  const poll = async (stalled: () => boolean) => {
    while (!reached && i < limit && !stalled()) {
      if (!advance && performance.now() - started > EAGER_MS) {
        await Bun.sleep(2);
      }
      for (let j = 0; j < 3; j++) {
        await Bun.sleep(0);
      }
      asked = performance.now();
      reached = await done();
      if (!reached && !stalled()) {
        i++;
        advance?.(step);
      }
    }
  };
  const stall = await orStall(
    poll,
    {
      label,
      progress,
      idleMs,
      cpuMs,
      resting: () => advance !== undefined && performance.now() - asked < idleMs,
    },
    describe,
    tellMs,
  );
  if (reached) {
    return;
  }
  const clock = advance ? `, step ${step} ms` : "";
  throw new Error(
    `${stall ?? `${label}: iteration limit ${limit}`}: ` +
      `condition not reached after ${i} iterations${clock}; ` +
      `wall ${Math.round(performance.now() - started)} ms` +
      (await detailOf(describe)),
  );
}
