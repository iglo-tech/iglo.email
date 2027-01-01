// release:gate runs only the gated commit's own steps (D204): a running gate whose files differ
// from the commit's (an uncommitted edit, or `--commit` naming another commit) is refused before
// it lists, runs or records anything. The gate's files are copied into a throwaway git checkout and
// run there with bun; no step runs and nothing touches the network.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gateSources, gateSteps } from "@/../scripts/release-gate";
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
  const child = Bun.spawn(["bun", "--no-install", join(repo.work, script), ...args], {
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
  const line = source.split("\n").findIndex((item) => item.includes('shell("e2e", "e2e"'));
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
  expect(listed.stdout).not.toMatch(/^check\s/m);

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

/** A whole run with the injected runner (test/release/gate-driver.ts): no step really runs. */
async function drive(editAt: string, ...args: Array<string>) {
  return driveFailing("", editAt, ...args);
}

async function driveFailing(failing: string, editAt: string, ...args: Array<string>) {
  // Beside the copied gate, untracked: its import resolves to the fixture's gate.
  const driver = join(repo.work, "test/release/gate-driver.ts");
  await mkdir(dirname(driver), { recursive: true });
  await copyFile(join(import.meta.dir, "gate-driver.ts"), driver);
  const child = Bun.spawn(["bun", "--no-install", driver, editAt, ...args], {
    cwd: repo.work,
    env: { ...repo.env, GATE_FAIL: failing },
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

const records = () => {
  const directory = join(repo.work, ".git", "iglo-release");
  return existsSync(directory) ? readdirSync(directory) : [];
};

test("a run whose steps all pass writes the record for the commit's tree", async () => {
  const tree = (await repo.git("rev-parse", "HEAD^{tree}")).stdout.trim();
  const result = await drive("-", "--dir", join(repo.root, "gate"));
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("ran e2e\n");
  expect(records()).toEqual([`${tree}.json`]);
});

test("a failure stops what builds on it, and --resume runs only what has not passed", async () => {
  const directory = join(repo.root, "gate");
  const failed = await driveFailing("release-build", "-", "--dir", directory);
  expect(failed.code).toBe(1);
  expect(failed.stdout).toContain("release-build … FAIL");
  expect(failed.stdout).not.toContain("ran release-package\n");
  expect(failed.stdout).toContain("ran e2e\n");
  expect(failed.stdout).toContain("ran scheduler-crash\n");
  expect(records()).toEqual([]);

  const resumed = await drive("-", "--resume", "--dir", directory);
  expect(resumed.stderr).toBe("");
  expect(resumed.code).toBe(0);
  const ran = [...resumed.stdout.matchAll(/^ran (.+)$/gm)].map((match) => match[1]);
  expect(ran[0]).toBe("release-build");
  expect(ran).toContain("upgrade");
  expect(ran).not.toContain("e2e");
  expect(ran).not.toContain("arm64");
  expect(records()).toHaveLength(1);
});

test("a gate edited while it runs writes no record, though every step passed", async () => {
  const last = gateSteps({
    gate: "/gate",
    version: "0.0.0",
    commit: "0",
    previous: "",
  }).at(-1)?.name;
  expect(last).toBeDefined();
  const result = await drive(last ?? "", "--dir", join(repo.root, "gate"));
  // Every step ran and passed; only the check before the record stops it.
  expect(result.stdout).toContain(`ran ${last}\n`);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`release:gate refused: the running gate in ${repo.work}`);
  expect(result.stderr).toContain(`differs from commit`);
  expect(result.stderr).toContain(script);
  expect(records()).toEqual([]);
});

/** A checkout holding only `files` (path to contents), with the repository's tsconfig.json. */
async function tree(files: Record<string, string>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "iglo-email-gate-sources-"));
  await copyFile(join(root, "tsconfig.json"), join(directory, "tsconfig.json"));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), text);
  }
  return directory;
}

test("the gate's files include modules reached through every tsconfig alias, and bunfig.toml", async () => {
  const directory = await tree({
    "package.json": "{}\n",
    "bunfig.toml": "",
    "scripts/release-gate.ts": [
      'import "@/server/a";',
      'import "@/test/b";',
      'import "@/migrations/c";',
      'import "@/assets/d";',
      'import "@locale/en.json";',
      'import "@/../scripts/e";',
      'import "./f";',
      'import "node:fs";',
      'import "liquidjs";',
    ].join("\n"),
    "src/server/a.ts": "export {};\n",
    "test/b.ts": 'import "@/migrations/c";\n',
    "migrations/c.ts": "export {};\n",
    "assets/d.ts": "export {};\n",
    "i18n/en.json": "{}\n",
    "scripts/e.ts": "export {};\n",
    "scripts/f.tsx": "export {};\n",
  });
  try {
    expect(gateSources(directory)).toEqual([
      "assets/d.ts",
      "bunfig.toml",
      "i18n/en.json",
      "migrations/c.ts",
      "package.json",
      "scripts/e.ts",
      "scripts/f.tsx",
      "scripts/release-gate.ts",
      "src/server/a.ts",
      "test/b.ts",
      "tsconfig.json",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an imported JSON file is a gate file but is not scanned as TypeScript", async () => {
  // `{"a": 1}` is not a statement TypeScript can parse, so scanning it would throw.
  const directory = await tree({
    "package.json": "{}\n",
    "bunfig.toml": "",
    "scripts/release-gate.ts": 'import "@locale/en.json";\nimport "./data.json";\n',
    "i18n/en.json": '{"a": 1}\n',
    "scripts/data.json": '{"import": "./missing"}\n',
  });
  try {
    expect(gateSources(directory)).toEqual([
      "bunfig.toml",
      "i18n/en.json",
      "package.json",
      "scripts/data.json",
      "scripts/release-gate.ts",
      "tsconfig.json",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a directory import resolves to its index.tsx, as Bun resolves it", async () => {
  const directory = await tree({
    "package.json": "{}\n",
    "bunfig.toml": "",
    "scripts/release-gate.ts": 'import "./view";\nimport "@/ui";\n',
    "scripts/view/index.tsx": 'import "./part";\n',
    "scripts/view/part.tsx": "export {};\n",
    "src/ui/index.tsx": "export {};\n",
    "src/ui/index.ts": "export {};\n",
  });
  try {
    expect(gateSources(directory)).toEqual([
      "bunfig.toml",
      "package.json",
      "scripts/release-gate.ts",
      "scripts/view/index.tsx",
      "scripts/view/part.tsx",
      "src/ui/index.tsx",
      "tsconfig.json",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a .js import path that names a .ts or .tsx file resolves to it, as Bun resolves it", async () => {
  const directory = await tree({
    "package.json": "{}\n",
    "bunfig.toml": "",
    "scripts/release-gate.ts":
      'import "./util.js";\nimport "@/server/page.js";\nimport "./real.js";\n',
    "scripts/util.ts": "export {};\n",
    "src/server/page.tsx": "export {};\n",
    "scripts/real.js": "export {};\n",
    "scripts/real.ts": "export {};\n",
  });
  try {
    expect(gateSources(directory)).toEqual([
      "bunfig.toml",
      "package.json",
      "scripts/real.js",
      "scripts/release-gate.ts",
      "scripts/util.ts",
      "src/server/page.tsx",
      "tsconfig.json",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an import the gate cannot resolve is refused by name", async () => {
  const directory = await tree({
    "package.json": "{}\n",
    "bunfig.toml": "",
    "scripts/release-gate.ts": 'import "./gone.js";\n',
  });
  try {
    expect(() => gateSources(directory)).toThrow(
      `scripts/release-gate.ts imports ./gone.js, which is not in ${directory}`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
