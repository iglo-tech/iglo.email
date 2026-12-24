// One watch over everything a test awaits, for a test without a time limit of its own. Work given to
// `named` is rejected once it hangs or spins, with its name. A hang in any other await ends the test
// too: Bun fails the running test when a timer throws. It does not end a hook that way, so what a
// hook awaits is named.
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
