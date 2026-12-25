// One watch over everything a test awaits, for a test without a time limit of its own. Work given to
// `named` is rejected once it hangs or spins, with its name. A hang in any other await ends the test
// too: Bun fails the running test when a timer throws. It does not end a hook that way, so what a
// hook awaits is named.
//
// Such an end skips what the test would still do, its `finally` too. So what has to be undone is given
// to `cleanup` before it is begun, and `watchEachTest` does it after the test, however that ended.
import { afterEach, beforeEach } from "bun:test";
import { watchProgress } from "@/test/progress";
import type { ProgressOptions } from "@/test/progress";

export interface TestWatch {
  /** Runs `work`; its end is progress. */
  named<T>(label: string, work: () => Promise<T>): Promise<T>;
  /** `named` until `done()` is true, asked again and again: what is asked meanwhile is no progress. */
  until(label: string, done: () => boolean | Promise<boolean>): Promise<void>;
  stop(): void;
}

export function watchTest(
  options: Pick<ProgressOptions, "progress" | "describe" | "idleMs"> & {
    /** Before the failure is told: lets go of what would keep the test from closing. */
    onStall?: () => void;
  } = {},
): TestWatch {
  const pending = new Map<symbol, { label: string; reject: (error: Error) => void }>();
  let ended = 0;
  let polls = 0;
  const waitingFor = () =>
    [...pending.values()].map(({ label }) => label).join(", ") || "something it awaits itself";
  const start = (): (() => unknown) =>
    watchProgress({
      ...options,
      label: "the test",
      progress: () => [`${ended} steps`, options.progress?.()].filter(Boolean).join(", "),
      describe: () =>
        [`waiting for ${waitingFor()}`, options.describe?.()].filter(Boolean).join("; "),
      onStall(message) {
        const error = new Error(message);
        const stalled = [...pending.values()];
        // A test that is ended here never stops its watch. What still closes it is named.
        stop = undefined;
        options.onStall?.();
        if (stalled.length === 0) {
          throw error;
        }
        stop = start();
        stalled.forEach(({ reject }) => reject(error));
      },
    });
  let stop: (() => unknown) | undefined = start();
  const run = async <T>(label: string, work: () => Promise<T>, counts: () => boolean) => {
    const key = Symbol(label);
    const { promise, reject } = Promise.withResolvers<never>();
    stop ??= start();
    pending.set(key, { label, reject });
    try {
      return await Promise.race([work(), promise]);
    } finally {
      pending.delete(key);
      if (counts()) {
        ended++;
      }
    }
  };
  return {
    named: (label, work) => run(label, work, () => polls === 0),
    until(label, done) {
      let over = false;
      const poll = async () => {
        while (!over && !(await done())) {
          await Bun.sleep(25);
        }
      };
      polls++;
      return run(label, poll, () => --polls === 0).finally(() => {
        over = true;
      });
    },
    stop() {
      stop?.();
      stop = undefined;
    },
  };
}

/** Takes what undoes a step. A fixture calls it as soon as there is something to undo. */
export type Cleanup = (label: string, undo: () => unknown) => void;

/** All that failed, told together: the first failure is not lost to one while closing. */
function throwAll(errors: ReadonlyArray<unknown>) {
  if (errors.length > 1) {
    throw new AggregateError(errors, errors.map(String).join("\n"));
  }
  if (errors.length === 1) {
    throw errors[0];
  }
}

/** The result of `work` once `close` is done too. When both fail, both are told. */
export async function closing<T>(work: () => Promise<T>, close: () => Promise<unknown>) {
  const errors: Array<unknown> = [];
  const failed = (error: unknown) => {
    errors.push(error);
  };
  const working = work();
  await working.catch(failed);
  await close().catch(failed);
  throwAll(errors);
  return working;
}

/** Undoes everything, the last step first, each also when another fails or hangs. */
export async function undoAll(
  watch: TestWatch,
  cleanups: Array<{ label: string; undo: () => unknown }>,
) {
  const errors: Array<unknown> = [];
  for (const { label, undo } of cleanups.splice(0).toReversed()) {
    await watch.named(label, async () => undo()).catch((error: unknown) => errors.push(error));
  }
  throwAll(errors);
}

/**
 * A watch for each test of a file, from before its first step until everything is undone. `ending`
 * runs before the cleanups, and what it returns after them.
 */
export function watchEachTest(
  options: Parameters<typeof watchTest>[0] & { ending?: () => () => void } = {},
) {
  let watch: TestWatch;
  let cleanups: Array<{ label: string; undo: () => unknown }> = [];
  beforeEach(() => {
    cleanups = [];
    watch = watchTest(options);
  });
  afterEach(async () => {
    const ended = options.ending?.();
    await undoAll(watch, cleanups).finally(() => {
      watch.stop();
      ended?.();
    });
  });
  return {
    named: <T>(label: string, work: () => Promise<T>) => watch.named(label, work),
    until: (label: string, done: () => boolean | Promise<boolean>) => watch.until(label, done),
    /** Undone after the test, the last one first, each also when another fails or hangs. */
    cleanup: ((label, undo) => {
      cleanups.push({ label, undo });
    }) satisfies Cleanup,
  };
}
