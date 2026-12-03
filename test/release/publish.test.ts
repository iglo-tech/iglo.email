// release:publish's refusals (D204): no record, a record for another tree or version, a tag on
// another commit, and build metadata. Real git against a local bare remote; gh, docker and bun are
// stubbed by the injected runner, and a refusal must come before any of them runs or anything is
// tagged or pushed.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { publish, spawnRunner } from "@/../scripts/release-publish";
import type { Runner } from "@/../scripts/release-publish";
import { recordDirectory, writeRecord } from "@/../scripts/release-record";
import { checkout, passingRecord } from "@/test/release/git-fixture";
import type { Checkout } from "@/test/release/git-fixture";

let repo: Checkout;
let calls: Array<Array<string>>;
let lines: Array<string>;

beforeEach(async () => {
  repo = await checkout();
  calls = [];
  lines = [];
});

afterEach(async () => {
  await repo.cleanup();
});

/** git runs for real in the fixture; any other command is recorded and fails. */
const runner: Runner = async (command, options = {}) => {
  calls.push(command);
  if (command[0] === "git") {
    return spawnRunner(command, { ...options, env: { ...repo.env, ...options.env } });
  }
  return { code: 1, stdout: "", stderr: "stubbed" };
};

async function run(args: Array<string> = ["--notes", "notes.md"]) {
  const code = await publish([...args, "--remote", repo.remote], {
    cwd: repo.work,
    runner,
    log: (line) => lines.push(line),
    env: {},
    home: repo.root,
  });
  return { code, output: lines.join("\n") };
}

async function tree(commit: string): Promise<string> {
  return (await repo.git("rev-parse", `${commit}^{tree}`)).stdout.trim();
}

/** Nothing but read-only git ran: no gh, docker or bun, no tag made, nothing pushed. */
function expectNothingChanged() {
  const other = calls.filter((command) => command[0] !== "git");
  const writes = calls.filter(
    (command) => command[0] === "git" && (command[1] === "tag" || command[1] === "push"),
  );
  expect({ other, writes }).toEqual({ other: [], writes: [] });
}

test("refuses without a gate record for HEAD's tree", async () => {
  await repo.commitVersion("1.0.0");
  const result = await run();
  expect(result.code).toBe(1);
  expect(result.output).toContain("refused: no release gate record");
  expect(result.output).toContain("bun run release:gate");
  expectNothingChanged();
  expect((await repo.git("tag", "--list")).stdout).toBe("");
});

test("refuses with a record for another tree", async () => {
  const gated = await repo.commitVersion("1.0.0");
  writeRecord(recordDirectory(repo.work), passingRecord(await tree(gated), "1.0.0", gated));
  await repo.commitVersion("1.0.0");
  const result = await run();
  expect(result.code).toBe(1);
  expect(result.output).toContain("refused: no release gate record");
  expectNothingChanged();
});

test("refuses with a record for another version", async () => {
  const commit = await repo.commitVersion("1.0.0");
  writeRecord(recordDirectory(repo.work), passingRecord(await tree(commit), "0.9.0", commit));
  const result = await run();
  expect(result.code).toBe(1);
  expect(result.output).toContain("is for version 0.9.0, not 1.0.0");
  expectNothingChanged();
});

test("refuses when the tag already exists locally on another commit", async () => {
  await repo.commitVersion("1.0.0");
  await repo.git("tag", "v1.0.0");
  const commit = await repo.commitVersion("1.0.0");
  writeRecord(recordDirectory(repo.work), passingRecord(await tree(commit), "1.0.0", commit));
  calls = [];
  const result = await run();
  expect(result.code).toBe(1);
  expect(result.output).toContain("tag v1.0.0 already exists on");
  expectNothingChanged();
});

test("refuses when the remote has the tag on another commit", async () => {
  const old = await repo.commitVersion("1.0.0");
  // The fixture's hook would refuse the push without a record for the old tree.
  writeRecord(recordDirectory(repo.work), passingRecord(await tree(old), "1.0.0", old));
  await repo.git("tag", "v1.0.0");
  expect((await repo.git("push", "origin", "refs/tags/v1.0.0")).code).toBe(0);
  await repo.git("tag", "-d", "v1.0.0");
  const commit = await repo.commitVersion("1.0.0");
  writeRecord(recordDirectory(repo.work), passingRecord(await tree(commit), "1.0.0", commit));
  calls = [];
  const result = await run();
  expect(result.code).toBe(1);
  expect(result.output).toContain(`already exists on ${repo.remote} at ${old}`);
  expectNothingChanged();
});

test("refuses a version with build metadata", async () => {
  const commit = await repo.commitVersion("1.0.0+build.1");
  writeRecord(
    recordDirectory(repo.work),
    passingRecord(await tree(commit), "1.0.0+build.1", commit),
  );
  const result = await run();
  expect(result.code).toBe(1);
  expect(result.output).toContain("build metadata");
  expectNothingChanged();
});

test("--publish refuses without a record", async () => {
  await repo.commitVersion("1.0.0");
  const result = await run(["--publish"]);
  expect(result.code).toBe(1);
  expect(result.output).toContain("bun run release:gate");
  expectNothingChanged();
});
