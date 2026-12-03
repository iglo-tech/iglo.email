// release:gate runs only the gated commit's own steps (D204): a running gate whose files differ
// from the commit's (an uncommitted edit, or `--commit` naming another commit) is refused before
// it lists, runs or records anything. The gate's files are copied into a throwaway git checkout and
// run there with bun; no step runs and nothing touches the network.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { gateSources } from "@/../scripts/release-gate";
import { checkout } from "@/test/release/git-fixture";
import type { Checkout } from "@/test/release/git-fixture";

const root = resolve(import.meta.dir, "../..");
const script = "scripts/release-gate.ts";

let repo: Checkout;

beforeEach(async () => {
  repo = await checkout();
  for (const file of gateSources()) {
    await mkdir(dirname(join(repo.work, file)), { recursive: true });
    await copyFile(join(root, file), join(repo.work, file));
  }
  expect((await repo.git("add", "--all")).code).toBe(0);
  expect((await repo.git("commit", "-q", "-m", "gate")).code).toBe(0);
});

afterEach(async () => {
  await repo.cleanup();
});

async function gate(...args: Array<string>) {
  const child = Bun.spawn(["bun", join(repo.work, script), ...args], {
    cwd: repo.work,
    env: repo.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

/** The reviewer's mutation: the e2e step is dropped from the working copy, not committed. */
async function dropE2e() {
  const path = join(repo.work, script);
  const source = await readFile(path, "utf-8");
  const line = source.split("\n").findIndex((item) => item.includes('shell("e2e"'));
  expect(line).toBeGreaterThan(-1);
  await writeFile(
    path,
    source
      .split("\n")
      .filter((_, index) => index !== line)
      .join("\n"),
  );
}

test("a gate identical to the commit lists the commit's steps", async () => {
  const result = await gate("--dry-run");
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).toMatch(/^e2e\s/m);
});

test("a gate with an uncommitted edit is refused, and writes no record", async () => {
  await dropE2e();
  const listed = await gate("--dry-run");
  expect(listed.code).toBe(1);
  expect(listed.stderr).toContain(`release:gate refused: the running gate in ${repo.work}`);
  expect(listed.stderr).toContain(script);
  expect(listed.stdout).not.toMatch(/^check-01\s/m);

  const gateDirectory = join(repo.root, "gate");
  const ran = await gate("--dir", gateDirectory);
  expect(ran.code).toBe(1);
  expect(ran.stderr).toContain("release:gate refused");
  expect(existsSync(gateDirectory)).toBe(false);
  expect(existsSync(join(repo.work, ".git", "iglo-release"))).toBe(false);
});

test("--commit naming a commit whose gate differs from the running one is refused", async () => {
  const gated = (await repo.git("rev-parse", "HEAD")).stdout.trim();
  await dropE2e();
  expect((await repo.git("commit", "-q", "-am", "no e2e")).code).toBe(0);
  // The running gate is now the committed HEAD's, which lacks e2e; gating the earlier commit with
  // it would skip that commit's e2e step.
  const result = await gate("--dry-run", "--commit", gated);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`differs from commit ${gated} in ${script}`);
  // The same gate on its own commit is accepted.
  expect((await gate("--dry-run")).code).toBe(0);
});
