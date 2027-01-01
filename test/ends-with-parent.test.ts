import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { endsWithParent } from "@/test/ends-with-parent";
import { untilState } from "@/test/wait";

const helper = JSON.stringify(resolve(import.meta.dir, "ends-with-parent.ts"));

/** Whether `pid` still runs. One that has ended and waits to be collected does not. */
function runs(pid: number) {
  try {
    return !/^State:\s*[ZX]/m.test(readFileSync(`/proc/${pid}/status`, "utf-8"));
  } catch {
    return false; // It can end at any moment, also between opening the file and reading it.
  }
}

// Mutation: the commands without `endsWithParent`, and all three children stay.
test("a child that hangs, spins or ignores SIGTERM ends when its parent is killed", async () => {
  const parent = Bun.spawn(
    endsWithParent(
      process.execPath,
      "-e",
      `import { endsWithParent } from ${helper};
      for (const code of [
        "console.log(process.pid); setInterval(() => {}, 1000)",
        "console.log(process.pid); while (performance.now() < Infinity) {}",
        "process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000)",
      ]) {
        Bun.spawn(endsWithParent(process.execPath, "-e", code), { stdout: "inherit" });
      }
      setInterval(() => {}, 1000);`,
    ),
    { stdout: "pipe" },
  );
  let pids: Array<number> = [];
  try {
    let said = "";
    const reader = parent.stdout.getReader();
    while (said.split("\n").length < 4) {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      said += new TextDecoder().decode(value);
    }
    pids = said.trim().split("\n").map(Number);
    expect(pids.map(runs)).toEqual([true, true, true]);
    parent.kill("SIGKILL");
    await parent.exited;
    await untilState(() => !pids.some(runs), {
      label: "the children end",
      progress: () => pids.filter(runs).join(),
    });
  } finally {
    parent.kill("SIGKILL");
    for (const pid of pids.filter(runs)) {
      process.kill(pid, "SIGKILL");
    }
  }
});

test("a child whose parent was gone before it started does not run", async () => {
  const command = endsWithParent("echo", "started");
  const elsewhere = Bun.spawn(["/bin/sh", "-c", '"$@"; echo "code $?"', "sh", ...command], {
    stdout: "pipe",
  });
  expect(await new Response(elsewhere.stdout).text()).toBe("code 1\n");
});

test("a child keeps the pid it was started with, its arguments and its exit code", async () => {
  const child = Bun.spawn(endsWithParent("sh", "-c", 'echo "$$ $1"; exit 3', "sh", "a  b"), {
    stdout: "pipe",
  });
  expect(await new Response(child.stdout).text()).toBe(`${child.pid} a  b\n`);
  expect(await child.exited).toBe(3);
});
