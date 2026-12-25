// The upgrade step downloads the previous release with gh inside a `git archive` export, which has
// no .git, so gh cannot tell the repository from the checkout (the 2.2.2 gate passed only with
// GH_REPO set). The step names the repository itself. A throwaway checkout holds the gate's files,
// three exports of its commit stand ready, and a stand-in `gh` on PATH records how it was called
// and fails, so the step stops there: nothing touches the network.
import { afterEach, beforeEach, expect, test } from "bun:test";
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

/** A gate directory whose three exports of HEAD are set up, so `--only` runs no setup. */
async function readyGate(): Promise<string> {
  const gate = join(repo.root, "gate");
  const tree = (await repo.git("rev-parse", "HEAD^{tree}")).stdout.trim();
  const commit = (await repo.git("rev-parse", "HEAD")).stdout.trim();
  for (const name of ["a", "b", "c"]) {
    const directory = join(gate, `exp-${name}`);
    await mkdir(join(directory, "node_modules"), { recursive: true });
    const archive = Bun.spawn(["git", "archive", "HEAD"], {
      cwd: repo.work,
      env: repo.env,
      stdout: "pipe",
    });
    const extract = Bun.spawn(["tar", "-x", "-C", directory], { stdin: archive.stdout });
    expect(await archive.exited).toBe(0);
    expect(await extract.exited).toBe(0);
  }
  await writeFile(
    join(gate, "progress.json"),
    JSON.stringify({
      version: "0.0.0",
      commit,
      tree,
      previous: "v0.0.1",
      oneCore: [],
      started: new Date().toISOString(),
      steps: {},
    }),
  );
  return gate;
}

/** A `gh` that writes its arguments, its directory and whether that has a .git, then fails. */
async function standInGh(): Promise<{ bin: string; calls: string }> {
  const bin = join(repo.root, "bin");
  const calls = join(repo.root, "gh-calls");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "gh"),
    `#!/usr/bin/env bash\n{ printf 'args:'; printf ' %s' "$@"; printf '\\ncwd: %s\\ngit: %s\\nGH_REPO: %s\\n' "$PWD" "$(test -e .git && echo yes || echo no)" "\${GH_REPO:-}"; } >> ${JSON.stringify(calls)}\nexit 1\n`,
    { mode: 0o755 },
  );
  return { bin, calls };
}

test("the upgrade step names the repository to gh, so it needs no checkout or GH_REPO", async () => {
  const gate = await readyGate();
  const gh = await standInGh();
  const env: Record<string, string> = { ...repo.env, PATH: `${gh.bin}:${repo.env.PATH}` };
  delete env.GH_REPO;
  const child = Bun.spawn(
    [
      "bun",
      "--no-install",
      join(repo.work, script),
      "--only",
      "upgrade",
      "--dir",
      gate,
      "--previous",
      "v0.0.1",
    ],
    { cwd: repo.work, env, stdout: "pipe", stderr: "pipe" },
  );
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect(code).toBe(1);
  expect(stdout).toContain("upgrade … FAIL");

  const calls = await readFile(gh.calls, "utf-8");
  expect(calls).toContain(`cwd: ${join(gate, "exp-c")}`);
  expect(calls).toContain("git: no");
  expect(calls).toContain("GH_REPO: \n");
  const args = calls.split("\n")[0]?.split(" ").slice(1) ?? [];
  expect(args.slice(0, 3)).toEqual(["release", "download", "v0.0.1"]);
  expect(args).toContain("--repo");
  expect(args[args.indexOf("--repo") + 1]).toBe("iglo-tech/iglo.email");
});
