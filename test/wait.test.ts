// The shared state wait (B118d). Progress is observed in real time, so these tests take real
// milliseconds: the stall windows are short on purpose.
import { expect, spyOn, test } from "bun:test";
import { untilState, waitWall } from "@/test/wait";
import { stopwatch } from "@/test/cpu-time";

test("a state reached while progress keeps moving resolves, however long that takes", async () => {
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
  }, 20);
  try {
    // Ten ticks take about 200 ms, longer than the 100 ms stall window: a change in progress keeps
    // the wait going, so only a stall fails it.
    await untilState(() => ticks >= 10, {
      label: "moving",
      progress: () => String(ticks),
      stallMs: 100,
    });
    expect(ticks).toBeGreaterThanOrEqual(10);
  } finally {
    clearInterval(timer);
  }
});

test("a stall is timed from the last change, not from the start of the wait", async () => {
  // Progress changes at 200 ms and the state is reached at 500 ms. The stall window is 400 ms:
  // counted from the last change, the wait is fine at 500 ms (it would fail at 600 ms); counted
  // from the start, it would have failed at 400 ms. Mutation: the reset of movedAt removed.
  let moved = "a";
  let reached = false;
  const changes = setTimeout(() => {
    moved = "b";
  }, 200);
  const done = setTimeout(() => {
    reached = true;
  }, 500);
  try {
    await untilState(() => reached, { label: "late change", progress: () => moved, stallMs: 400 });
  } finally {
    clearTimeout(changes);
    clearTimeout(done);
  }
  expect(reached).toBe(true);
});

test("progress that stops fails by name, with the state the caller describes", async () => {
  const error = await untilState(() => false, {
    label: "rows settle",
    progress: () => "rows: 3 sending",
    stallMs: 100,
    describe: () => "3 rows still sending",
  }).then(() => "resolved", String);
  expect(error).toContain("rows settle: hangs, no progress in");
  expect(error).toContain("(rows: 3 sending); 3 rows still sending");
});

test("a state that is already reached resolves at once", async () => {
  const elapsed = stopwatch();
  await untilState(() => true, { label: "done", progress: () => "", stallMs: 5000 });
  expect(elapsed()).toBeLessThan(1000);
});

const failureOf = (wait: Promise<void>) => wait.then(() => "resolved", String);

test("a clock that never gets there ends at the CPU time it may use, by name", async () => {
  let clock = 0;
  const error = await failureOf(
    waitWall(() => false, {
      label: "never due",
      advance: (ms) => (clock += ms),
      step: 1000,
      cpuMs: 300,
      describe: () => "1 row left",
    }),
  );
  expect(error).toContain("never due: spins, no progress in");
  expect(error).toMatch(/condition not reached after \d+ iterations, step 1000 ms; .*; 1 row left/);
  const stopped = clock;
  await Bun.sleep(50);
  expect(clock).toBe(stopped);
});

const never = () => new Promise<boolean>(() => {});
test("a check that never answers hangs, by name, with a clock and without", async () => {
  for (const advance of [() => {}, undefined]) {
    const error = await failureOf(
      waitWall(never, { label: "no answer", idleMs: 300, ...(advance ? { advance } : {}) }),
    );
    expect(error).toContain("no answer: hangs, no progress in");
  }
});

test("a state that nothing brings about hangs, by name", async () => {
  const error = await failureOf(waitWall(() => false, { label: "no mail", idleMs: 300 }));
  expect(error).toContain("no mail: hangs, no progress in");
});

test("progress besides the clock starts the CPU time anew", async () => {
  // Ten units of 60 ms of CPU time each are twice the limit.
  let units = 0;
  await waitWall(
    () => {
      const from = process.cpuUsage();
      while (process.cpuUsage(from).user + process.cpuUsage(from).system < 60_000) {
        // Computes.
      }
      return ++units === 10;
    },
    { label: "units", advance: () => {}, cpuMs: 300, progress: () => units },
  );
  expect(units).toBe(10);
});

test("the iteration limit ends a wait whose steps are known", async () => {
  const error = await failureOf(
    waitWall(() => false, { label: "ten steps", advance: () => {}, limit: 10 }),
  );
  expect(error).toContain(
    "ten steps: iteration limit 10: condition not reached after 10 iterations",
  );
});

test("a wait that is open for long names itself and goes on", async () => {
  const lines: Array<string> = [];
  const errors = spyOn(console, "error").mockImplementation((line) => lines.push(String(line)));
  try {
    await waitWall(() => lines.length > 0, {
      label: "held campaign",
      advance: () => {},
      tellMs: 50,
      describe: () => "1 send pending",
    });
  } finally {
    errors.mockRestore();
  }
  expect(lines).toEqual(["held campaign: still waiting after 0.05 s; 1 send pending"]);
});
