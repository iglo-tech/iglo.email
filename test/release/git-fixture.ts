// A throwaway git checkout with a bare remote for the release hook and publish tests (D204). No
// network: the remote is a local bare repository, and git reads no user or system config.
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { GateRecord } from "@/../scripts/release-record";

const prePush = resolve(import.meta.dir, "../../.githooks/pre-push");

export type GitResult = { code: number; stdout: string; stderr: string };

export type Checkout = {
  root: string;
  work: string;
  remote: string;
  git: (...args: Array<string>) => Promise<GitResult>;
  env: Record<string, string>;
  /** Commits package.json at `version` and returns the commit. */
  commitVersion: (version: string) => Promise<string>;
  cleanup: () => Promise<void>;
};

export async function checkout(): Promise<Checkout> {
  const root = await mkdtemp(join(tmpdir(), "iglo-email-release-git-"));
  const work = join(root, "work");
  const remote = join(root, "remote.git");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_AUTHOR_NAME: "Release Test",
    GIT_AUTHOR_EMAIL: "release-test@example.com",
    GIT_COMMITTER_NAME: "Release Test",
    GIT_COMMITTER_EMAIL: "release-test@example.com",
  };
  const run = async (cwd: string, args: Array<string>): Promise<GitResult> => {
    const child = Bun.spawn(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  };
  const must = async (cwd: string, args: Array<string>) => {
    const result = await run(cwd, args);
    if (result.code !== 0) {
      throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    }
    return result.stdout.trim();
  };
  await must(root, ["init", "-q", "--bare", remote]);
  await must(root, ["init", "-q", "-b", "main", work]);
  // Only the hook under test: the repository's pre-commit check needs the project's scripts.
  const hooks = join(root, "hooks");
  await mkdir(hooks);
  await copyFile(prePush, join(hooks, "pre-push"));
  await must(work, ["config", "core.hooksPath", hooks]);
  await must(work, ["remote", "add", "origin", remote]);
  let count = 0;
  return {
    root,
    work,
    remote,
    env,
    git: async (...args) => run(work, args),
    commitVersion: async (version) => {
      count += 1;
      await writeFile(
        join(work, "package.json"),
        `${JSON.stringify({ name: "fixture", version, change: count })}\n`,
      );
      await must(work, ["add", "package.json"]);
      await must(work, ["commit", "-q", "-m", `version ${version} (${count})`]);
      return must(work, ["rev-parse", "HEAD"]);
    },
    cleanup: async () => rm(root, { recursive: true, force: true }),
  };
}

/** A passing record as the gate writes it, for `tree` at `version`. */
export function passingRecord(tree: string, version: string, commit: string): GateRecord {
  return {
    passed: true,
    version,
    commit,
    tree,
    previous: "v0.0.0",
    started: "2026-12-03T00:00:00.000Z",
    finished: "2026-12-03T01:00:00.000Z",
    gate: "/gate",
    host: { hostname: "fixture", kernel: "0", arch: "x64", cores: 1, bun: Bun.version },
    steps: [{ name: "host", result: "pass", seconds: 1, log: "logs/host.log" }],
  };
}
