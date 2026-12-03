// .githooks/pre-push (D204): a v* tag is pushed only with a passing release gate record for its
// tree and version; any other push passes untouched. Real git against a local bare remote.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { recordDirectory, writeRecord } from "@/../scripts/release-record";
import { checkout, passingRecord } from "@/test/release/git-fixture";
import type { Checkout } from "@/test/release/git-fixture";

let repo: Checkout;

beforeEach(async () => {
  repo = await checkout();
});

afterEach(async () => {
  await repo.cleanup();
});

async function tree(commit: string): Promise<string> {
  return (await repo.git("rev-parse", `${commit}^{tree}`)).stdout.trim();
}

async function remoteTags(): Promise<string> {
  return (await repo.git("ls-remote", "--tags", "origin")).stdout;
}

test("a tag push with no record is refused and names the gate", async () => {
  await repo.commitVersion("1.0.0");
  await repo.git("tag", "-a", "v1.0.0", "-m", "v1.0.0");
  const push = await repo.git("push", "origin", "refs/tags/v1.0.0");
  expect(push.code).not.toBe(0);
  expect(push.stderr).toContain("bun run release:gate");
  expect(await remoteTags()).toBe("");
});

test("a tag push with a passing record for its tree and version is allowed", async () => {
  const commit = await repo.commitVersion("1.0.0");
  writeRecord(recordDirectory(repo.work), passingRecord(await tree(commit), "1.0.0", commit));
  await repo.git("tag", "-a", "v1.0.0", "-m", "v1.0.0");
  const push = await repo.git("push", "origin", "refs/tags/v1.0.0");
  expect(push.stderr).not.toContain("refusing");
  expect(push.code).toBe(0);
  expect(await remoteTags()).toContain("refs/tags/v1.0.0");
});

test("a record for another tree does not let the tag through", async () => {
  const gated = await repo.commitVersion("1.0.0");
  writeRecord(recordDirectory(repo.work), passingRecord(await tree(gated), "1.0.0", gated));
  await repo.commitVersion("1.0.0");
  await repo.git("tag", "v1.0.0");
  const push = await repo.git("push", "origin", "refs/tags/v1.0.0");
  expect(push.code).not.toBe(0);
  expect(push.stderr).toContain("bun run release:gate");
  expect(await remoteTags()).toBe("");
});

test("a record for another version does not let the tag through", async () => {
  const commit = await repo.commitVersion("1.0.0");
  writeRecord(recordDirectory(repo.work), passingRecord(await tree(commit), "1.0.0", commit));
  await repo.git("tag", "v1.0.1");
  const push = await repo.git("push", "origin", "refs/tags/v1.0.1");
  expect(push.code).not.toBe(0);
  expect(push.stderr).toContain("bun run release:gate");
  expect(await remoteTags()).toBe("");
});

test("a branch push and a non-v tag push are untouched", async () => {
  await repo.commitVersion("1.0.0");
  const branch = await repo.git("push", "origin", "main");
  expect(branch.code).toBe(0);
  await repo.git("tag", "notes-1");
  const other = await repo.git("push", "origin", "refs/tags/notes-1");
  expect(other.code).toBe(0);
  expect(await remoteTags()).toContain("refs/tags/notes-1");
});
