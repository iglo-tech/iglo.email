import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildExecutable, removeDirectory, temporaryDirectory } from "@/test/backup/fixture";
import { exitOf, portZeroRootUrl, readyOnPortZero, stopChild } from "@/test/serve-port";

let directory: string;
let executable: string;
beforeAll(async () => {
  directory = temporaryDirectory();
  executable = await buildExecutable(directory);
});
afterAll(() => removeDirectory(directory));

function start(args: Array<string>, score?: string) {
  return Bun.spawn([executable, ...args], {
    cwd: directory,
    env: { PATH: "", ...(score === undefined ? {} : { IGLO_EMAIL_OOM_SCORE_ADJ: score }) },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("the server keeps its inherited OOM adjustment unless a higher one is requested", async () => {
  const inherited = Number(readFileSync("/proc/self/oom_score_adj", "utf-8"));
  for (const score of [undefined, "500", "0", "1000"]) {
    const child = start(["--port", "0", "--root-url", portZeroRootUrl], score);
    try {
      expect((await readyOnPortZero(child)).health.status).toBe(200);
      const actual = Number(readFileSync(`/proc/${child.pid}/oom_score_adj`, "utf-8"));
      expect(actual).toBe(score === undefined ? inherited : Math.max(inherited, Number(score)));
    } finally {
      await stopChild(child);
    }
  }
});

test("serve rejects an invalid OOM adjustment before trying to open storage", async () => {
  for (const score of ["", " 500", "1\n", "+500", "-1", "0x10", "1e2", "0.5", "1001"]) {
    const child = start(["serve", "--data-dir", join(executable, "not-a-directory")], score);
    expect(await exitOf(child, "invalid OOM adjustment")).toBe(1);
    expect(await new Response(child.stderr).text()).toContain("IGLO_EMAIL_OOM_SCORE_ADJ");
  }
});

test("non-server commands ignore the server's OOM adjustment", async () => {
  for (const args of [["--help"], ["--version"], ["backup", "--help"]]) {
    const child = start(args, "-1");
    const [exit, stdout, stderr] = await Promise.all([
      exitOf(child, args.join(" ")),
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exit).toBe(0);
    expect(stderr).toBe("");
    if (args[0] === "--help") {
      expect(stdout).toContain("IGLO_EMAIL_OOM_SCORE_ADJ");
    }
  }
});
