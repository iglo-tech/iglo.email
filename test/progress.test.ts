// The shared wait on processes that hang, spin and only wait for their turn.
import {
  closeSync,
  fsyncSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { childrenOf, untilProgress, watchProgress, whileProgress } from "@/test/progress";

// Nothing else ends a test of the watch itself when it never tells.
setDefaultTimeout(600_000);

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
    const work = whileProgress(slow.exited, {
      label: "slow",
      idleMs: 300,
      cpuMs: 5000,
      sampleMs: 50,
    }).catch((error: unknown) => {
      failure = String(error);
    });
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

test("processes this one has not started are watched by their pids, with all below them", async () => {
  // Each shell leaves its process to init: a busy one, and an idle one that has a busy child.
  const outside = [`sh -c '${spin}'`, `sh -c 'sh -c "${spin}" & wait'`].map((command) =>
    start("sh", "-c", `timeout 30 ${command} > /dev/null & echo $!`),
  );
  const pids = await Promise.all(
    outside.map(async (shell) => Number(await new Response(shell.stdout).text())),
  );
  const never = new Promise(() => {});
  try {
    for (const pid of pids) {
      const limits = { label: "outside", idleMs: 600, cpuMs: 1000 };
      expect(await failureOf(whileProgress(never, { ...limits, pids: () => [pid] }))).toContain(
        "outside: spins",
      );
    }
    expect(await failureOf(whileProgress(never, { label: "unnamed", idleMs: 600 }))).toContain(
      "unnamed: hangs",
    );
  } finally {
    pids.forEach((pid) => process.kill(pid));
  }
});

test("a watch tells a stall once, and nothing after it is stopped", async () => {
  const told: Array<string> = [];
  const watch = (label: string) =>
    watchProgress({ label, idleMs: 300, sampleMs: 50, onStall: (message) => told.push(message) });
  const stopped = watch("stopped");
  await Bun.sleep(100);
  expect(stopped().idle).toBeLessThan(300);
  const left = watch("left");
  await untilProgress(() => told.length > 0, { label: "the stall" });
  await Bun.sleep(600);
  expect(told).toEqual([expect.stringContaining("left: hangs")]);
  expect(left().idle).toBeGreaterThanOrEqual(300);
});

/** Code for a shell's child that computes for `ms` of CPU time. */
const burn = (ms: number) =>
  `${process.execPath} -e "const used = () => { const { user, system } = process.cpuUsage(); return user + system; }; while (used() < ${ms * 1000}) {}"`;

test("a process that joins the watch is not charged with what it used before", async () => {
  // Left to init, so it is not below this process: it computes, says so, and sleeps.
  const shell = start("sh", "-c", `(${burn(1000)}; echo done; exec sleep 30) & echo $!`);
  const reader = shell.stdout.getReader();
  let said = "";
  while (!said.includes("done")) {
    said += new TextDecoder().decode((await reader.read()).value);
  }
  const pid = Number(said.split("\n")[0]);
  let watched: Array<number> = [];
  const told: Array<string> = [];
  const stop = watchProgress({
    label: "joined",
    cpuMs: 700,
    sampleMs: 50,
    pids: () => watched,
    onStall: (message) => told.push(message),
  });
  try {
    await Bun.sleep(200);
    watched = [pid];
    await Bun.sleep(500);
    expect(told).toEqual([]);
  } finally {
    stop();
    process.kill(pid);
  }
});

test("the CPU time of a child counts once, also after it has ended", async () => {
  let failure = "";
  const stop = watchProgress({ label: "once", onStall: (message) => (failure = message) });
  await start("sh", "-c", `${burn(1500)}; ${burn(1500)}`).exited;
  await Bun.sleep(600);
  const { cpu } = stop();
  expect(failure).toBe("");
  // Twice would be 6 s. Starting and watching add a little to the 3 s.
  expect(cpu).toBeGreaterThan(2500);
  expect(cpu).toBeLessThan(5000);
});

test("a hang beside a process that keeps reading a page from the disk is told, only later", async () => {
  // On a disk: the page of a file in memory has nowhere to go without swap.
  const directory = mkdtempSync("/var/tmp/iglo-paging-");
  const file = join(directory, "page");
  writeFileSync(file, new Uint8Array(4096));
  const pager = start(
    process.execPath,
    "-e",
    `const libc = require("bun:ffi").dlopen("libc.so.6", {
      mmap: { args: ["u64", "u64", "i32", "i32", "i32", "i64"], returns: "ptr" },
      madvise: { args: ["ptr", "u64", "i32"], returns: "i32" },
      fsync: { args: ["i32"], returns: "i32" },
    }).symbols;
    const fd = require("node:fs").openSync(${JSON.stringify(file)}, "r+");
    libc.fsync(fd);
    const [READ, PRIVATE, MADV_PAGEOUT] = [1, 2, 21];
    const at = libc.mmap(0, 4096, READ, PRIVATE, fd, 0);
    setInterval(() => {
      require("bun:ffi").read.u8(at, 0);
      libc.madvise(at, 4096, MADV_PAGEOUT);
    }, 20);`,
  );
  const faults = () =>
    Number(readFileSync(`/proc/${pager.pid}/stat`, "utf-8").split(") ")[1]?.split(" ")[9]);
  try {
    const started = faults();
    await untilProgress(() => faults() >= started + 20, { label: "pages read", progress: faults });
    const [from, at] = [faults(), performance.now()];
    const hung = whileProgress(new Promise(() => {}), { label: "beside", idleMs: 1000 });
    expect(await failureOf(hung)).toContain("beside: hangs");
    expect(faults()).toBeGreaterThan(from + 20);
    // Not only once 1 s of looks happened to fall between two reads: that takes thousands of them.
    expect(faults()).toBeLessThan(from + 1000);
    expect(performance.now() - at).toBeGreaterThan(3000);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a main thread that keeps waiting for the disk is not idle all that time", async () => {
  // On a disk, as in the test above.
  const directory = mkdtempSync("/var/tmp/iglo-commits-");
  const file = openSync(join(directory, "log"), "w");
  try {
    const stop = watchProgress({ label: "commits", onStall: () => {} });
    const from = performance.now();
    while (performance.now() - from < 3000) {
      writeSync(file, new Uint8Array(4096));
      fsyncSync(file);
      await Bun.sleep(20);
    }
    // A quarter is 750 ms; all of it would be close to 3 s on a quiet host.
    expect(stop().idle).toBeLessThan(1000);
  } finally {
    closeSync(file);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("only the given processes are watched when asked for", async () => {
  start("sh", "-c", spin);
  const sleeper = start("sleep", "1000");
  const alone = { pids: () => [sleeper.pid], isOnlyPids: true };
  const hangs = whileProgress(sleeper.exited, { label: "it", idleMs: 1000, cpuMs: 300, ...alone });
  expect(await failureOf(hangs)).toContain("it: hangs, ");
  const spinner = start("sh", "-c", spin);
  const own = { pids: () => [spinner.pid], isOnlyPids: true };
  const spins = whileProgress(spinner.exited, { label: "it", cpuMs: 300, ...own });
  expect(await failureOf(spins)).toContain("it: spins, ");
});
