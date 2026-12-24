// The `test` every browser spec is made from. How long a spec takes decides nothing: it fails when its
// processes hang or spin (test/progress.ts), at the step that is waiting, with its trace.
import { test as base } from "@playwright/test";
import { watchProgress } from "../progress.ts";

/** The servers of the stack, which test/e2e/run.ts has started; the others are ours. */
const pids = () => (process.env.E2E_PIDS ?? "").split(",").filter(Boolean).map(Number);

/** The timer each test waits for at this moment, if it is one of the product's. */
const timers = new WeakMap();

/**
 * Waits in `work` for a timer of the product that takes `ms`. Standing still is no hang until those are
 * over; from then on, and once `work` is done, the test may be idle as long as any other.
 */
export async function productTimer(name, ms, work) {
  const info = test.info();
  timers.set(info, { name, ms, until: performance.now() + ms });
  const result = await work();
  timers.delete(info);
  return result;
}

/** How many parts each test has finished, and the one it is in. */
const parts = new WeakMap();

/**
 * One of many like parts of a test, such as a screen of all screens. Once `work` is done, which includes its
 * checks, the counts start anew; one that hangs is named.
 */
export async function part(name, work) {
  const info = test.info();
  const done = parts.get(info)?.done ?? 0;
  parts.set(info, { name, done });
  await work();
  parts.set(info, { name: "", done: done + 1 });
}

export const test = base.extend({
  /** Idle and CPU time a whole test may use, apart from the timers it names. */
  idleMs: [20_000, { option: true }],
  cpuMs: [60_000, { option: true }],
  /** What explains a failure and isn't seen at the step that failed. */
  reasons: async ({ browserName: _any }, use) => use(new Set()),
  watch: [
    async ({ idleMs, cpuMs, reasons }, use, info) => {
      const start = performance.now();
      const stop = watchProgress({
        label: "The test",
        idleMs,
        cpuMs,
        pids,
        progress: () => {
          const timer = timers.get(info);
          const left = timer ? Math.ceil(timer.until - performance.now()) : 0;
          const waiting = left > 0 ? left : (timer?.name ?? "");
          const done = parts.get(info)?.done;
          return done ? `${done} parts done${waiting && `, ${waiting}`}` : waiting;
        },
        describe: () =>
          [
            timers.has(info) && `${timers.get(info).ms} ms were expected`,
            parts.get(info)?.name && `in ${parts.get(info).name}`,
          ]
            .filter(Boolean)
            .join("; "),
        onStall: (message) => {
          reasons.add(message);
          // Ends the step that waits now, so the report shows where.
          info.setTimeout(Math.round(performance.now() - start));
        },
      });
      await use();
      const { idle, cpu } = stop();
      info.annotations.push({ type: "unmoved", description: `${Math.round(idle)} ${cpu}` });
      if (info.status !== info.expectedStatus && reasons.size > 0) {
        throw new Error([...reasons].join("\n"));
      }
    },
    { auto: true },
  ],
});

/** Outside run.ts's own network a spec can lose requests to a change of the host's. */
export const noteLostNetwork = (context, reasons) =>
  context.on("requestfailed", (request) => {
    if (request.failure()?.errorText === "net::ERR_NETWORK_CHANGED") {
      reasons.add(
        "ERR_NETWORK_CHANGED: an interface of this host changed, so the browser dropped requests. " +
          "Run the specs with `bun run e2e`, which gives them a network of their own.",
      );
    }
  });
