// The shared wait on processes that hang, spin and only wait for their turn.
import { afterEach, expect, test } from "bun:test";
import { childrenOf, untilProgress, whileProgress } from "@/test/progress";

const children: Array<Bun.Subprocess> = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
});
function start(...command: Array<string>) {
  const child = Bun.spawn(command, { stdout: "pipe" });
  children.push(child);
  return child;
}
const failureOf = (work: Promise<unknown>) => work.then(() => "", String);
const spin = "while :; do :; done";

test("a process that hangs is reported by name", async () => {
  const work = whileProgress(start("sleep", "1000").exited, { label: "the sleeper", idleMs: 300 });
  expect(await failureOf(work)).toContain("the sleeper: hangs, ");
});

test("a stopped process hangs, and so does a promise that nothing settles", async () => {
  const child = start("sh", "-c", spin);
  child.kill("SIGSTOP");
  expect(await failureOf(whileProgress(child.exited, { label: "stopped", idleMs: 300 }))).toContain(
    "stopped: hangs",
  );
  const never = new Promise(() => {});
  expect(await failureOf(whileProgress(never, { label: "never", idleMs: 300 }))).toContain(
    "never: hangs",
  );
});

test("a process that computes without progress spins, also through short-lived ones", async () => {
  for (const code of [spin, "while :; do /bin/true; done"]) {
    const child = start("sh", "-c", code);
    expect(await failureOf(whileProgress(child.exited, { label: code, cpuMs: 300 }))).toContain(
      `${code}: spins, `,
    );
    child.kill("SIGKILL");
    await child.exited;
  }
});

test("progress starts both counts anew", async () => {
  let steps = 0;
  const timer = setInterval(() => steps++, 100);
  try {
    // Five times the idle limit in all.
    const limits = { label: "steps", idleMs: 400, progress: () => steps };
    await untilProgress(() => steps >= 20, limits);
  } finally {
    clearInterval(timer);
  }
});

test("a process that waits for a CPU neither hangs nor spins", async () => {
  // It shares one CPU with four that compute at a higher priority, so it gets about 1 % of it. They
  // are left to themselves by their shell, so they are not below this process and not watched.
  const cpu = /Cpus_allowed_list:\s*(\d+)/.exec(await Bun.file("/proc/self/status").text())?.[1];
  const pinned = `taskset -c ${cpu ?? 0}`;
  const shell = start(
    "sh",
    "-c",
    `for i in 1 2 3 4; do timeout 30 ${pinned} sh -c '${spin}' > /dev/null & echo $!; done`,
  );
  const others = (await new Response(shell.stdout).text()).trim().split("\n").map(Number);
  try {
    const slow = start("sh", "-c", `exec ${pinned} nice -n 19 sh -c '${spin}'`);
    let failure = "";
    const work = whileProgress(slow.exited, { label: "slow", idleMs: 300, cpuMs: 5000 }).catch(
      (error: unknown) => {
        failure = String(error);
      },
    );
    await Bun.sleep(2000);
    expect(failure).toBe("");
    slow.kill("SIGKILL");
    await work;
  } finally {
    others.forEach((pid) => process.kill(pid));
  }
});

test("an answer that never comes fails the wait", async () => {
  const wait = untilProgress(() => new Promise<boolean>(() => {}), {
    label: "no answer",
    idleMs: 300,
  });
  expect(await failureOf(wait)).toContain("no answer: hangs");
});

test("the failure tells where it stood", async () => {
  const wait = untilProgress(() => false, {
    label: "rows",
    idleMs: 200,
    progress: () => "3 of 5",
    describe: () => "2 queued",
  });
  expect(await failureOf(wait)).toContain("(3 of 5; 2 queued)");
});

test("a failure of the work itself is passed on", async () => {
  const work = Promise.reject(new Error("refused"));
  expect(await failureOf(whileProgress(work, { label: "work" }))).toContain("refused");
});

test("a process that has ended has no children", async () => {
  const child = start("true");
  await child.exited;
  expect(childrenOf(child.pid)).toEqual([]);
});
