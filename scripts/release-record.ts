// The release gate's record (D204): written by scripts/release-gate.ts when every step has passed
// for a commit's tree, required by scripts/release-publish.ts and by .githooks/pre-push before a
// `v*` tag for that tree leaves this checkout. Records live in the common git directory, so every
// worktree of the checkout shares them.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type GateRecord = {
  passed: true;
  version: string;
  commit: string;
  tree: string;
  previous: string;
  started: string;
  finished: string;
  gate: string;
  host: { hostname: string; kernel: string; arch: string; cores: number; bun: string };
  steps: Array<{ name: string; result: "pass"; seconds: number; log: string }>;
};

/** Runs git in `cwd` and returns its trimmed stdout, or throws with its stderr. */
export function git(args: Array<string>, cwd = process.cwd()): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr.toString().trim()}`);
  }
  return result.stdout.toString().trim();
}

/** A field of parsed JSON: what `at` returns once it has checked the value's type. */
type JsonField = string | number | boolean | object | null | undefined;

/** The value under `key` of a parsed JSON object, or undefined. */
function at(value: unknown, key: string): JsonField {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const entries: Array<[string, unknown]> = Object.entries(value);
  const item = entries.find(([name]) => name === key)?.[1];
  if (
    typeof item === "string" ||
    typeof item === "number" ||
    typeof item === "boolean" ||
    typeof item === "object"
  ) {
    return item;
  }
  return undefined;
}

/** A string field of a parsed JSON value, or undefined. */
export function stringAt(value: unknown, key: string): string | undefined {
  const item = at(value, key);
  return typeof item === "string" ? item : undefined;
}

/** A number field of a parsed JSON value, or undefined. */
export function numberAt(value: unknown, key: string): number | undefined {
  const item = at(value, key);
  return typeof item === "number" ? item : undefined;
}

/** An object field (or array) of a parsed JSON value, or undefined. */
export function objectAt(value: unknown, key: string): object | undefined {
  const item = at(value, key);
  return typeof item === "object" && item !== null ? item : undefined;
}

/** Whether a parsed JSON value's field is exactly `true`. */
export function isTrueAt(value: unknown, key: string): boolean {
  return at(value, key) === true;
}

/** A string field of a parsed JSON value; throws naming `key` when it is not a string. */
export function text(value: unknown, key: string): string {
  const result = stringAt(value, key);
  if (result === undefined) {
    throw new TypeError(`Expected a string ${key}`);
  }
  return result;
}

/** A number field of a parsed JSON value; throws naming `key` when it is not a number. */
export function number(value: unknown, key: string): number {
  const result = numberAt(value, key);
  if (result === undefined) {
    throw new TypeError(`Expected a number ${key}`);
  }
  return result;
}

/** The version in the package.json of `commit`. */
export function versionAt(commit: string, cwd = process.cwd()): string {
  const parsed: unknown = JSON.parse(git(["show", `${commit}:package.json`], cwd));
  return text(parsed, "version");
}

/** The common git directory of `cwd`, where the records live. */
export function recordDirectory(cwd = process.cwd()): string {
  return resolve(cwd, git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd));
}

export function recordPath(directory: string, tree: string): string {
  return join(directory, "iglo-release", `${tree}.json`);
}

/** Writes a passing record for its tree, by rename so a reader never sees half of one. */
export function writeRecord(directory: string, record: GateRecord): string {
  const path = recordPath(directory, record.tree);
  mkdirSync(join(directory, "iglo-release"), { recursive: true });
  writeFileSync(`${path}.partial`, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(`${path}.partial`, path);
  return path;
}

/**
 * Why there is no passing record for `tree` at `version`, or undefined when there is one. The
 * same rule as .githooks/pre-push: a record file for the tree that says it passed, for that tree
 * and that version.
 */
export function missingRecord(
  directory: string,
  tree: string,
  version: string,
): string | undefined {
  const path = recordPath(directory, tree);
  if (!existsSync(path)) {
    return `no release gate record for tree ${tree} (${path})`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return `the release gate record ${path} is not JSON`;
  }
  if (!isTrueAt(parsed, "passed") || stringAt(parsed, "tree") !== tree) {
    return `the release gate record ${path} is not a passing record for tree ${tree}`;
  }
  const recorded = stringAt(parsed, "version");
  if (recorded !== version) {
    return `the release gate record for tree ${tree} is for version ${recorded ?? "(none)"}, not ${version}`;
  }
  return undefined;
}
