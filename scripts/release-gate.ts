// The local release gate (D204): every test a release needs, run on this host against exports of
// one commit, in the order docs/briefs/B100.md gives. GitHub CI runs no tests. When every step has
// passed for a commit's tree, the gate writes a record that .githooks/pre-push requires before it
// lets a `v*` tag for that tree leave this checkout.
//
//   bun run release:gate                   run every step on HEAD
//   bun run release:gate --dry-run         list the steps and their commands
//   bun run release:gate --from <step>     resume a run from <step>
//   bun run release:gate --only <a,b>      run only these steps (never writes a record)
//
// Options: --commit <rev> (default HEAD), --dir <gate directory> (default
// ~/iglo-release-gate/v<version>-<short commit>), --previous <tag> (the upgrade step's earlier
// release, default the newest other v* tag reachable from the commit), --one-core <file> (an extra
// test file for the one-core step, repeatable). A resumed run keeps the options it started with.
//
// The gate runs only the gated commit's own steps: it refuses to start, and refuses again before
// it writes the record, unless every file the running gate is loaded from (this script and its
// local imports through any tsconfig.json alias, package.json, tsconfig.json, bunfig.toml) is
// byte-identical to that file in the commit.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdir, readFile, readlink, rm, stat } from "node:fs/promises";
import { cpus, homedir, hostname, loadavg, release } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import { provisionApiUser } from "@/test/contract/owned";
import { reportedPort } from "@/test/serve-port";
import type { GateRecord } from "@/../scripts/release-record";
import {
  git,
  number,
  numberAt,
  objectAt,
  recordDirectory,
  stringAt,
  text,
  versionAt,
  writeRecord,
} from "@/../scripts/release-record";

/** A gate step. `shell` runs in an export with bash; `task` is a TypeScript step. */
export type GateStep = {
  name: string;
  /** What the step stands for: the former workflow step or the B100 step. */
  title: string;
  /** The package.json scripts the step runs, for the coverage test. */
  scripts: Array<string>;
} & (
  | { kind: "shell"; command: string; export: "a" | "b" | "c" }
  | { kind: "pair"; commands: [string, string]; logs: [string, string] }
  | { kind: "task"; describe: string; task: (context: StepContext) => Promise<void> }
);

type StepContext = {
  gate: string;
  version: string;
  commit: string;
  previous: string;
  log: (line: string) => void;
  sh: (command: string, cwd?: string) => Promise<string>;
};

/** What the gate needs before it can list or run its steps. */
export type Plan = {
  gate: string;
  version: string;
  commit: string;
  previous: string;
  oneCore: Array<string>;
};

type Progress = {
  version: string;
  commit: string;
  tree: string;
  previous: string;
  oneCore: Array<string>;
  started: string;
  steps: Record<string, { result: "pass" | "fail"; seconds: number; log: string }>;
};

/** Run a package.json script. Every `bun run` the steps make goes through this, so it is counted. */
const run = (script: string, args = "") => `bun run ${script}${args ? ` ${args}` : ""}`;

/** The scripts a shell command runs. */
export function scriptsIn(command: string): Array<string> {
  return [...command.matchAll(/bun run ([\w:.-]+)/g)].map((match) => match[1] ?? "");
}

function shell(name: string, title: string, command: string, at: "a" | "b" | "c" = "c"): GateStep {
  return { name, title, kind: "shell", command, export: at, scripts: scriptsIn(command) };
}

const checkLabel = (index: number) => `check-${String(index).padStart(2, "0")}`;

/** The check chain of `bun run check`, with junit on its test step (B100 step 1). */
function checkRun(gate: string, number: number): string {
  const junit = join(gate, "junit", `check-${String(number).padStart(2, "0")}.xml`);
  return [
    run("format:check"),
    run("lint"),
    run("typecheck"),
    run("test", `--reporter=junit --reporter-outfile=${junit}`),
    run("build"),
  ].join(" && ");
}

/** The former ci.yml `check` job, after its `bun run check` (step 1's runs stand for it). */
const checkJob = [
  "ui:verify",
  "templates:compiled",
  "contract:templates",
  "contract:normal",
  "contract:auth",
  "contract:roles",
  "contract:lists",
  "contract:subscribers",
  "contract:settings",
  "contract:sends",
  "sends:batch-crash",
  "contract:fixture",
  "contract:messaging",
  "messaging:fixture",
  "contract:events",
  "contract:sequences",
  "contract:bounces",
  "contract:media",
  "contract:import",
  "contract:webhooks",
  "contract:campaigns",
  "contract:analytics",
  "contract:tx",
  "contract:unsubscribe",
  "contract:public",
  "contract:maintenance",
  "contract:openapi",
];

/** The former ci.yml `reference-linux` job (its templates:compiled already ran in the check job). */
const referenceJob = [
  run("reference:prepare"),
  run("reference:smoke"),
  run("contract:reference"),
  run("reference:run", "-- bun test/contract/auth.ts reference"),
  run("contract:roles:reference"),
  run("contract:lists:reference"),
  run("contract:subscribers:reference"),
  run("contract:settings:reference"),
  run("contract:messaging:reference"),
  run("contract:templates:reference"),
  run("contract:analytics:reference"),
  run("contract:campaigns:reference"),
  run("contract:tx:reference"),
  run("contract:public:reference"),
  run("contract:bounces:reference"),
  run("contract:maintenance:reference"),
  run("contract:media:reference"),
  run("contract:import:reference"),
  run("sends:crash"),
  run("sends:proofs"),
  run("sends:production"),
  run("messaging:faults"),
  run("messaging:auth"),
  run("messaging:tls"),
  run("messaging:corpus"),
  run("messaging:routing"),
  run("reference:run", `-- bun -e 'if (!process.env.REFERENCE_URL) process.exit(1)'`),
];

/** The one-core step's test files (B100 step 7): the suites that failed on slow or single cores. */
const oneCoreFiles = [
  "test/sequences/external.test.ts",
  "test/conditions/source.test.ts",
  "test/projects/guard.test.ts",
  "test/messaging/ses-account.test.ts",
];

/** Every step in order. `plan` names the gate directory, the version and the commit. */
export function gateSteps(plan: Plan): Array<GateStep> {
  const { gate, version } = plan;
  const steps: Array<GateStep> = [
    {
      name: "host",
      title: "B100 setup: the host",
      kind: "task",
      describe: "uname, nproc, df, bun and docker versions, the commit",
      scripts: [],
      task: async ({ sh, commit }) => {
        await sh(`uname -a; nproc; df -h "$HOME" /tmp; bun --version; docker version`);
        await sh(`echo commit ${commit}`);
      },
    },
  ];
  for (let pair = 0; pair < 5; pair += 1) {
    const [first, second] = [pair * 2 + 1, pair * 2 + 2];
    steps.push({
      name: `${checkLabel(first)}-${String(second).padStart(2, "0")}`,
      title: `B100 step 1: bun run check runs ${first} and ${second} of 10, with junit, side by side`,
      kind: "pair",
      commands: [checkRun(gate, first), checkRun(gate, second)],
      logs: [checkLabel(first), checkLabel(second)],
      scripts: scriptsIn(checkRun(gate, first)),
    });
  }
  steps.push(
    {
      name: "arm64",
      title: "B100 step 2: the arm64 build under QEMU (D148)",
      kind: "task",
      describe:
        "cross-compile for bun-linux-arm64; in oven/bun (linux/arm64) under QEMU: uname -m, --version, /health",
      scripts: ["assets:build"],
      task: arm64,
    },
    shell(
      "ci-bwrap",
      "ci.yml check: probe bubblewrap",
      "bwrap --unshare-user --ro-bind / / --proc /proc --dev /dev /usr/bin/true",
    ),
  );
  checkJob.forEach((script, index) => {
    steps.push(
      shell(
        `ci-${String(index + 1).padStart(2, "0")}-${script.replaceAll(":", "-")}`,
        "ci.yml check",
        run(script),
      ),
    );
  });
  referenceJob.forEach((command, index) => {
    const script = scriptsIn(command)[0] ?? "";
    const tail = command.includes("auth.ts")
      ? "auth-reference"
      : command.includes("REFERENCE_URL")
        ? "reference-url"
        : script.replaceAll(":", "-");
    steps.push(
      shell(`ref-${String(index + 1).padStart(2, "0")}-${tail}`, "ci.yml reference-linux", command),
    );
  });
  steps.push(
    shell("contract-projects", "B100 step 5: in no workflow", run("contract:projects")),
    shell("scheduler-crash", "B100 step 5: in no workflow", run("scheduler:crash")),
    shell(
      "release-tag",
      "release.yml: refuse a version with build metadata",
      `case "v${version}" in *+*) echo "v${version} has build metadata" >&2; exit 1;; esac`,
    ),
    shell("release-build", "release.yml build", run("build")),
    shell("release-verify", "release.yml build (former step)", run("release:verify")),
    shell(
      "release-production",
      "release.yml build (former step)",
      "bun test/contract/cli.ts owned production",
    ),
    shell("release-package", "release.yml build", run("release:package")),
    shell(
      "release-version",
      "release.yml build (former step)",
      `test "$(./dist/iglo.email --version)" = "${version}"`,
    ),
    shell(
      "release-sums",
      "release.yml build: the packaged files",
      "cd dist/release && sha256sum --check --strict SHA256SUMS && ./iglo.email-linux-x64 --version",
    ),
    shell(
      "playwright-install",
      "release.yml e2e (former job): Chromium for the locked @playwright/test",
      `grep -o '"@playwright/test@[^"]*"' bun.lock | head -1 && node_modules/.bin/playwright install chromium`,
    ),
    shell("e2e", "release.yml e2e (former job), D96", `E2E_WORKERS=2 ${run("e2e")}`),
    {
      name: "image-smoke",
      title: "release.yml image-smoke (former job), x64",
      kind: "task",
      describe: "docker build linux/amd64 from dist/release, --version, /health within 60 s",
      scripts: [],
      task: imageSmoke,
    },
    shell(
      "one-core",
      "B100 step 7: the slow-runner check on one core",
      `taskset -c 0 bun test ${["test/sources/*.test.ts", ...oneCoreFiles, ...plan.oneCore].join(" ")} --rerun-each 10 --reporter=junit --reporter-outfile=${join(gate, "junit", "one-core.xml")}`,
    ),
    {
      name: "upgrade",
      title: "B100 step 8: upgrade from the previous release",
      kind: "task",
      describe: `download ${plan.previous || "<previous>"} (checksum, --version); its data directory with a list and a subscriber; the new executable on it; data reads back`,
      scripts: [],
      task: upgrade,
    },
  );
  return steps;
}

/** The scripts the gate runs before its steps, in every export. */
export const setupScripts = ["pocketbase:download", "iglo-base:download"];

// ---------------------------------------------------------------------------------------------
// Task steps

const containerPrefix = "iglo-gate-";
/** The GitHub repository of the releases. The exports have no .git, so gh is told it. */
const repository = "iglo-tech/iglo.email";

async function arm64({ gate, version, log, sh }: StepContext): Promise<void> {
  const directory = join(gate, "arm64");
  await rm(directory, { recursive: true, force: true });
  await mkdir(join(directory, "data"), { recursive: true });
  const executable = join(directory, "iglo.email");
  await sh(run("assets:build"));
  await sh(
    `bun build --compile --target=bun-linux-arm64 ./src/main.ts --outfile ${executable} >/dev/null`,
  );
  expect("file", await sh(`file ${executable}`), "ARM aarch64");
  const packageJson: unknown = JSON.parse(
    await readFile(join(gate, "exp-c", "package.json"), "utf-8"),
  );
  const image = `oven/bun:${text(packageJson, "packageManager").replace(/^bun@/, "")}`;
  await sh(`docker pull --quiet --platform linux/arm64 ${image}`);
  expect(
    "image architecture",
    await sh(`docker image inspect -f '{{.Architecture}} {{.Id}}' ${image}`),
    "arm64 ",
  );
  const name = `${containerPrefix}arm64-${process.pid}`;
  const docker = `docker run --rm --platform linux/arm64 -u "$(id -u):$(id -g)" -v ${directory}:/work -w /work`;
  expect("uname -m", (await sh(`${docker} ${image} uname -m`)).trim(), "aarch64", true);
  expect(
    "--version",
    (await sh(`${docker} ${image} /work/iglo.email --version`)).trim(),
    version,
    true,
  );
  const uid = (await sh("id -u")).trim();
  const gid = (await sh("id -g")).trim();
  const child = Bun.spawn(
    [
      "docker",
      "run",
      "--rm",
      "--platform",
      "linux/arm64",
      "--name",
      name,
      "--network",
      "host",
      "-u",
      `${uid}:${gid}`,
      "-v",
      `${directory}:/work`,
      "-w",
      "/work",
      "-e",
      "IGLO_EMAIL_DATA_DIR=/work/data",
      image,
      "/work/iglo.email",
      "serve",
      "--port",
      "0",
      "--root-url",
      "http://127.0.0.1",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  try {
    // Under emulation the start is slow, and the CPU time is the container's, not this child's.
    const port = await portLine(child.stdout, 180_000);
    log(`arm64 serve named port ${port}`);
    const body = await healthWithin(`http://127.0.0.1:${port}/health`, 120_000);
    expect("/health", body.trim(), '{"data":true}', true);
    log(`arm64 /health: ${body.trim()}`);
  } finally {
    await sh(`docker rm -f ${name} >/dev/null 2>&1 || true`);
    await child.exited;
    log(await new Response(child.stderr).text());
  }
  expect("containers left", (await sh(`docker ps -aq --filter name=${name}`)).trim(), "", true);
}

async function imageSmoke({ gate, version, commit, log, sh }: StepContext): Promise<void> {
  const cwd = join(gate, "exp-c");
  const tag = `${containerPrefix}smoke-${process.pid}:${version}`;
  const name = `${containerPrefix}smoke-${process.pid}`;
  await sh("cd dist/release && sha256sum --check --strict SHA256SUMS", cwd);
  await sh(
    "install -D -m 0755 dist/release/iglo.email-linux-x64 dist/docker/amd64/iglo.email",
    cwd,
  );
  try {
    await sh(
      `docker build --quiet --platform linux/amd64 --build-arg VERSION=${version} --build-arg REVISION=${commit} -t ${tag} .`,
      cwd,
    );
    expect("--version", (await sh(`docker run --rm ${tag} --version`)).trim(), version, true);
    await sh(
      `docker run -d --name ${name} -p 127.0.0.1::9000 -e IGLO_EMAIL_ROOT_URL=http://127.0.0.1 ${tag}`,
    );
    const address = (await sh(`docker port ${name} 9000/tcp`)).trim().split("\n")[0] ?? "";
    const body = await healthWithin(`http://${address}/health`, 60_000);
    expect("/health", body.trim(), '{"data":true}', true);
    log(`amd64 /health: ${body.trim()}`);
  } finally {
    await sh(`docker rm -f -v ${name} >/dev/null 2>&1 || true`);
    await sh(`docker image rm ${tag} >/dev/null 2>&1 || true`);
  }
  expect("containers left", (await sh(`docker ps -aq --filter name=${name}`)).trim(), "", true);
  expect("images left", (await sh(`docker images -q ${tag}`)).trim(), "", true);
}

async function upgrade({ gate, previous, log, sh }: StepContext): Promise<void> {
  if (!previous) {
    throw new Error("No previous release tag: pass --previous <tag>");
  }
  const downloads = join(gate, "prev");
  await rm(downloads, { recursive: true, force: true });
  await mkdir(downloads, { recursive: true });
  await sh(
    `gh release download ${previous} --repo ${repository} -p iglo.email-linux-x64 -p SHA256SUMS -D ${downloads} && cd ${downloads} && sha256sum --check --ignore-missing SHA256SUMS`,
  );
  const old = join(downloads, "iglo.email-linux-x64");
  await chmod(old, 0o755);
  expect(
    "previous --version",
    (await sh(`${old} --version`)).trim(),
    previous.replace(/^v/, ""),
    true,
  );
  const current = join(gate, "exp-c", "dist", "release", "iglo.email-linux-x64");
  const data = join(gate, "tmp", "upgrade-data");
  await rm(data, { recursive: true, force: true });
  await mkdir(data, { recursive: true });
  const admin = { user: "gate-upgrade-admin", password: crypto.randomUUID() };

  const first = await start(old, data, {
    IGLO_EMAIL_ADMIN_USER: admin.user,
    IGLO_EMAIL_ADMIN_PASSWORD: admin.password,
  });
  let ids: UpgradeIds;
  try {
    const credentials = await provisionApiUser(first.origin, admin);
    const auth = `Basic ${btoa(`${credentials.user}:${credentials.token}`)}`;
    const list = await api(first.origin, auth, "POST", "/api/lists", {
      name: "gate upgrade list",
      type: "private",
      optin: "single",
    });
    const subscriber = await api(first.origin, auth, "POST", "/api/subscribers", {
      email: "gate-upgrade@example.com",
      name: "Gate Upgrade",
      status: "enabled",
      lists: [number(list, "id")],
    });
    ids = {
      list: number(list, "id"),
      subscriber: number(subscriber, "id"),
      ...credentials,
    };
    log(`${previous}: list ${ids.list}, subscriber ${ids.subscriber}`);
  } finally {
    await stop(first.child, `${previous} stop`);
  }

  const second = await start(current, data, {});
  try {
    const auth = `Basic ${btoa(`${ids.user}:${ids.token}`)}`;
    const list = await api(second.origin, auth, "GET", `/api/lists/${ids.list}`);
    expect("list name", stringAt(list, "name"), "gate upgrade list", true);
    const subscriber = await api(second.origin, auth, "GET", `/api/subscribers/${ids.subscriber}`);
    expect("subscriber email", stringAt(subscriber, "email"), "gate-upgrade@example.com", true);
    const lists = objectAt(subscriber, "lists");
    const listIds = Array.isArray(lists) ? lists.map((item: unknown) => numberAt(item, "id")) : [];
    expect("subscriber lists", listIds.includes(ids.list), true, true);
    log(`new executable: /health answered, list and subscriber read back`);
  } finally {
    await stop(second.child, "new executable stop");
  }
}

type UpgradeIds = { list: number; subscriber: number; token: string; user: string };

type Started = { child: Bun.Subprocess<"ignore", "pipe", "pipe">; origin: string };

async function start(
  executable: string,
  directory: string,
  env: Record<string, string>,
): Promise<Started> {
  const child = Bun.spawn([executable, "serve", "--port", "0", "--root-url", "http://127.0.0.1"], {
    cwd: directory,
    env: { PATH: "", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const port = await reportedPort(child, 15_000);
    const origin = `http://127.0.0.1:${port}`;
    expect(
      "/health",
      (await healthWithin(`${origin}/health`, 10_000)).trim(),
      '{"data":true}',
      true,
    );
    return { child, origin };
  } catch (error) {
    child.kill("SIGKILL");
    await child.exited;
    throw new Error(`${executable} did not start: ${await new Response(child.stderr).text()}`, {
      cause: error,
    });
  }
}

async function stop(child: Bun.Subprocess<"ignore", "pipe", "pipe">, label: string): Promise<void> {
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const code = await child.exited;
  clearTimeout(timer);
  expect(`${label}: exit code`, code, 0, true);
  expect(`${label}: stderr`, await new Response(child.stderr).text(), "", true);
}

async function api(
  origin: string,
  authorization: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<object> {
  const headers = new Headers({ Authorization: authorization });
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${origin}${path}`, init);
  const answer = await response.text();
  if (response.status !== 200) {
    throw new Error(`${method} ${path}: ${response.status} ${answer}`);
  }
  const data = objectAt(JSON.parse(answer), "data");
  if (data === undefined) {
    throw new Error(`${method} ${path}: no data in ${answer}`);
  }
  return data;
}

/** The port in a `listening on port N` line (D144) on `stream`, within `ms`. */
async function portLine(stream: ReadableStream<Uint8Array>, ms: number): Promise<number> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + ms;
  try {
    while (Date.now() < deadline) {
      const timeout = new Promise<"timeout">((done) => {
        setTimeout(() => done("timeout"), Math.max(0, deadline - Date.now()));
      });
      const chunk = await Promise.race([reader.read(), timeout]);
      if (chunk === "timeout") {
        break;
      }
      if (chunk.done) {
        throw new Error(`The server exited before it named its port: ${text}`);
      }
      text += decoder.decode(chunk.value, { stream: true });
      const match = /listening on port (\d+)/.exec(text);
      if (match) {
        return Number(match[1]);
      }
    }
  } finally {
    reader.releaseLock();
  }
  throw new Error(`The server named no port within ${ms / 1000} s: ${text}`);
}

/** The first /health body at `url` within `ms`. */
async function healthWithin(url: string, ms: number): Promise<string> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.status === 200) {
        return await response.text();
      }
    } catch {
      // Not listening yet.
    }
    // This delay only paces a readiness poll.
    await Bun.sleep(500);
  }
  throw new Error(`${url} did not answer within ${ms / 1000} s`);
}

function expect(name: string, actual: unknown, expected: unknown, exact = false): void {
  const ok = exact
    ? actual === expected
    : typeof actual === "string" && actual.includes(String(expected));
  if (!ok) {
    throw new Error(
      `${name}: expected ${exact ? "" : "to contain "}${String(expected)}, got ${String(actual)}`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Records, exports and the run

/** The checkout the running gate was loaded from, which may differ from the commit it gates. */
const runningRoot = resolve(import.meta.dir, "..");

/** tsconfig.json's `paths` in `root`, longest prefix first, as TypeScript and Bun match them. */
function aliases(
  root: string,
): Array<{ prefix: string; wildcard: boolean; targets: Array<string> }> {
  const config: unknown = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf-8"));
  const paths = objectAt(objectAt(config, "compilerOptions"), "paths") ?? {};
  return Object.entries(paths)
    .map(([pattern, targets]: [string, unknown]) => ({
      prefix: pattern.replace(/\*$/, ""),
      wildcard: pattern.endsWith("*"),
      targets: Array.isArray(targets)
        ? targets.filter((target): target is string => typeof target === "string")
        : [],
    }))
    .sort((a, b) => b.prefix.length - a.prefix.length);
}

/** The extensions Bun tries, in its order, for an import path without one and for `index`. */
const extensions = [".tsx", ".ts", ".jsx", ".js", ".json"];

/** The root-relative file a local import names, or undefined for node: and package imports. */
function localImport(root: string, from: string, specifier: string): string | undefined {
  let bases: Array<string>;
  const alias = aliases(root).find((entry) =>
    entry.wildcard ? specifier.startsWith(entry.prefix) : specifier === entry.prefix,
  );
  if (alias !== undefined) {
    const rest = specifier.slice(alias.prefix.length);
    bases = alias.targets.map((target) => normalize(target.replace(/\*$/, rest)));
  } else if (specifier.startsWith(".")) {
    bases = [normalize(join(dirname(from), specifier))];
  } else {
    return undefined;
  }
  const found = bases
    .flatMap((base) => [
      base,
      // A `.js` or `.jsx` path that names a TypeScript file, as Bun resolves it (B184).
      ...(/\.jsx?$/.test(base)
        ? [base.replace(/\.jsx?$/, ".ts"), base.replace(/\.jsx?$/, ".tsx")]
        : []),
      ...extensions.map((extension) => `${base}${extension}`),
      ...extensions.map((extension) => join(base, `index${extension}`)),
    ])
    .find((candidate) => existsSync(join(root, candidate)) && !isDirectory(join(root, candidate)));
  if (found === undefined) {
    throw new Error(`${from} imports ${specifier}, which is not in ${root}`);
  }
  return found;
}

function isDirectory(path: string): boolean {
  return statSync(path).isDirectory();
}

/**
 * The files the running gate is made of, relative to its checkout: this script, every local module
 * it imports (transitively, through every tsconfig.json alias and relative path), and the
 * package.json, tsconfig.json and bunfig.toml that decide how it and its `bun` steps resolve.
 */
export function gateSources(root = runningRoot): Array<string> {
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  const files = new Set(["package.json", "tsconfig.json", "bunfig.toml"]);
  const pending = ["scripts/release-gate.ts"];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (files.has(file)) {
      continue;
    }
    files.add(file);
    if (!/\.(ts|tsx|js|jsx)$/.test(file)) {
      continue;
    }
    for (const { path } of transpiler.scanImports(readFileSync(join(root, file), "utf-8"))) {
      const local = localImport(root, file, path);
      if (local !== undefined) {
        pending.push(local);
      }
    }
  }
  return [...files].sort();
}

/**
 * Throws unless every file of the running gate is byte-identical to the same path in `commit`,
 * so the steps that run, and the record that says they passed, are the commit's own.
 */
function assertGateIsCommits(commit: string): void {
  const sources = gateSources();
  const hashed = Bun.spawnSync(["git", "hash-object", "--no-filters", "--stdin-paths"], {
    stdin: new TextEncoder().encode(sources.map((file) => join(runningRoot, file)).join("\n")),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (hashed.exitCode !== 0) {
    throw new Error(`git hash-object: ${hashed.stderr.toString().trim()}`);
  }
  const running = hashed.stdout.toString().trim().split("\n");
  const committed = new Map(
    git(["ls-tree", "-z", "--full-tree", commit, "--", ...sources])
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const [meta = "", path = ""] = line.split("\t");
        return [path, meta.split(" ")[2] ?? ""] as const;
      }),
  );
  const changed = sources.filter((file, index) => committed.get(file) !== running[index]);
  if (changed.length > 0) {
    throw new Refusal(
      `the running gate in ${runningRoot} differs from commit ${commit} in ${changed.join(", ")}. Run release:gate from a clean checkout of the commit it gates`,
    );
  }
}

/** A reason the gate will not run or will not write its record. */
class Refusal extends Error {
  override name = "Refusal";
}

/**
 * Throws unless every tracked file of `tree` is in `directory` with the same content and
 * executable bit. Tests write untracked files (dist, node_modules, caches); a changed tracked file
 * would mean the gate no longer tests the tree its record names.
 */
async function assertExportMatches(directory: string, tree: string): Promise<void> {
  const entries = git(["ls-tree", "-r", "-z", "--full-tree", tree])
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta = "", path = ""] = line.split("\t");
      const [mode = "", , blob = ""] = meta.split(" ");
      return { mode, blob, path };
    });
  const files = entries.filter((entry) => entry.mode === "100644" || entry.mode === "100755");
  const hashed = Bun.spawnSync(["git", "hash-object", "--no-filters", "--stdin-paths"], {
    stdin: new TextEncoder().encode(files.map((entry) => join(directory, entry.path)).join("\n")),
    stdout: "pipe",
    stderr: "pipe",
  });
  const hashes = hashed.stdout.toString().trim().split("\n");
  const changed: Array<string> = [];
  if (hashed.exitCode !== 0) {
    changed.push(hashed.stderr.toString().trim());
  }
  for (const [index, entry] of files.entries()) {
    if (hashes[index] !== entry.blob) {
      changed.push(entry.path);
      continue;
    }
    const executable = ((await stat(join(directory, entry.path))).mode & 0o100) !== 0;
    if (executable !== (entry.mode === "100755")) {
      changed.push(`${entry.path} (mode)`);
    }
  }
  for (const entry of entries.filter((item) => item.mode === "120000")) {
    const target = await readlink(join(directory, entry.path)).catch(() => "");
    const blob = Bun.spawnSync(["git", "cat-file", "blob", entry.blob]).stdout.toString();
    if (target !== blob) {
      changed.push(entry.path);
    }
  }
  if (changed.length > 0) {
    throw new Error(
      `${directory} no longer matches tree ${tree}: ${changed.slice(0, 10).join(", ")}`,
    );
  }
}

const exportsOf = (gate: string) => ["a", "b", "c"].map((name) => join(gate, `exp-${name}`));

async function prepareExports(gate: string, commit: string, log: (line: string) => void) {
  for (const directory of exportsOf(gate)) {
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    const archive = Bun.spawn(["git", "archive", commit], { stdout: "pipe" });
    const extract = Bun.spawn(["tar", "-x", "-C", directory], { stdin: archive.stdout });
    if ((await archive.exited) !== 0 || (await extract.exited) !== 0) {
      throw new Error(`Export of ${commit} into ${directory} failed`);
    }
    log(`exported ${commit} to ${directory}`);
  }
}

function header(command: string, cwd: string, commit: string): string {
  return `=== ${new Date().toISOString()} ${cwd} ${commit} + ${command}\nload ${loadavg().join(" ")}\n`;
}

/** Runs `command` with bash in `cwd`, appending its output and exit line to `log`. */
async function runLogged(
  command: string,
  cwd: string,
  log: string,
  env: Record<string, string>,
  commit: string,
): Promise<{ code: number; output: string }> {
  appendFileSync(log, header(command, cwd, commit));
  appendFileSync(log, Bun.spawnSync(["df", "-h", env.TMPDIR ?? "/tmp", "/tmp"]).stdout);
  const child = Bun.spawn(["bash", "-c", `set -eo pipefail\n${command}`], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let output = "";
  const pump = async (stream: ReadableStream<Uint8Array>, keep: boolean) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      appendFileSync(log, chunk);
      if (keep) {
        output += decoder.decode(chunk, { stream: true });
      }
    }
  };
  await Promise.all([pump(child.stdout, true), pump(child.stderr, false)]);
  const code = await child.exited;
  appendFileSync(log, `exit ${code}\nload ${loadavg().join(" ")}\n`);
  appendFileSync(log, Bun.spawnSync(["df", "-h", env.TMPDIR ?? "/tmp", "/tmp"]).stdout);
  return { code, output };
}

type Options = {
  dryRun: boolean;
  from?: string;
  only?: Array<string>;
  commit: string;
  dir?: string;
  previous?: string;
  oneCore: Array<string>;
};

function parse(args: Array<string>): Options {
  const options: Options = { dryRun: false, commit: "HEAD", oneCore: [] };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = () => {
      const next = args[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${flag} needs a value`);
      }
      index += 1;
      return next;
    };
    if (flag === "--dry-run") {
      options.dryRun = true;
    } else if (flag === "--from") {
      options.from = value();
    } else if (flag === "--only") {
      options.only = value().split(",").filter(Boolean);
    } else if (flag === "--commit") {
      options.commit = value();
    } else if (flag === "--dir") {
      options.dir = value();
    } else if (flag === "--previous") {
      options.previous = value();
    } else if (flag === "--one-core") {
      options.oneCore.push(value());
    } else {
      throw new Error(`Unknown option ${flag}`);
    }
  }
  if (options.from && options.only) {
    throw new Error("--from and --only cannot be combined");
  }
  return options;
}

function previousTag(commit: string, version: string): string {
  const result = Bun.spawnSync(
    [
      "git",
      "describe",
      "--tags",
      "--abbrev=0",
      "--match",
      "v*",
      "--exclude",
      `v${version}`,
      commit,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  return result.exitCode === 0 ? result.stdout.toString().trim() : "";
}

/** Reads the gate directory's own progress file. */
function parseProgress(source: string): Progress {
  const parsed: unknown = JSON.parse(source);
  const steps: Progress["steps"] = {};
  for (const [name, entry] of Object.entries(objectAt(parsed, "steps") ?? {})) {
    steps[name] = {
      result: stringAt(entry, "result") === "pass" ? "pass" : "fail",
      seconds: number(entry, "seconds"),
      log: text(entry, "log"),
    };
  }
  const oneCore = objectAt(parsed, "oneCore");
  return {
    version: text(parsed, "version"),
    commit: text(parsed, "commit"),
    tree: text(parsed, "tree"),
    previous: text(parsed, "previous"),
    oneCore: Array.isArray(oneCore)
      ? oneCore.filter((item: unknown): item is string => typeof item === "string")
      : [],
    started: text(parsed, "started"),
    steps,
  };
}

function table(steps: Array<GateStep>, progress: Progress | undefined): string {
  const rows = steps.map((step) => {
    const entry = progress?.steps[step.name];
    return [step.name, entry?.result ?? "-", entry ? `${entry.seconds}s` : "", entry?.log ?? ""];
  });
  const width = (column: number) =>
    Math.max(
      ...rows.map((row) => (row[column] ?? "").length),
      (["step", "result", "time", "log"][column] ?? "").length,
    );
  const line = (row: Array<string>) =>
    row.map((cell, column) => cell.padEnd(width(column))).join("  ");
  return [line(["step", "result", "time", "log"]), ...rows.map(line)].join("\n");
}

/**
 * How a run executes its setup commands and its steps. The real one runs them; the gate's tests
 * replace both, so a whole run, record included, takes no time and touches nothing outside the
 * fixture.
 */
export type GateRunner = {
  command: (
    command: string,
    cwd: string,
    log: string,
    env: Record<string, string>,
    commit: string,
  ) => Promise<{ code: number; output: string }>;
  step: (step: GateStep, plan: Plan, gate: string, env: Record<string, string>) => Promise<boolean>;
};

const realRunner: GateRunner = { command: runLogged, step: runStep };

/** The command: its exit code, with a refusal printed instead of thrown. */
export async function releaseGate(
  args: Array<string>,
  runner: GateRunner = realRunner,
): Promise<number> {
  try {
    return await main(args, runner);
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "Refusal") {
      throw error;
    }
    console.error(`release:gate refused: ${error.message}`);
    return 1;
  }
}

async function main(args: Array<string>, runner: GateRunner): Promise<number> {
  const options = parse(args);
  const commit = git(["rev-parse", "--verify", `${options.commit}^{commit}`]);
  const tree = git(["rev-parse", `${commit}^{tree}`]);
  assertGateIsCommits(commit);
  const version = versionAt(commit);
  const gate = resolve(
    options.dir ?? join(homedir(), "iglo-release-gate", `v${version}-${commit.slice(0, 12)}`),
  );
  const progressPath = join(gate, "progress.json");
  const saved = existsSync(progressPath)
    ? parseProgress(readFileSync(progressPath, "utf-8"))
    : undefined;
  const resuming = Boolean(options.from || options.only);
  if (options.from && (!saved || saved.tree !== tree)) {
    throw new Error(`--from needs an earlier run of tree ${tree} in ${gate}`);
  }
  const keep = resuming && saved?.tree === tree ? saved : undefined;
  const plan: Plan = {
    gate,
    version,
    commit,
    previous: keep?.previous ?? options.previous ?? previousTag(commit, version),
    oneCore: keep?.oneCore ?? options.oneCore,
  };
  const steps = gateSteps(plan);
  const names = steps.map((step) => step.name);
  for (const name of [options.from, ...(options.only ?? [])]) {
    if (name !== undefined && !names.includes(name)) {
      throw new Error(`Unknown step ${name}; bun run release:gate --dry-run lists them`);
    }
  }

  if (options.dryRun) {
    console.log(`Release gate for v${version}: commit ${commit}, tree ${tree}`);
    console.log(`Directory ${gate}; previous release ${plan.previous || "(none)"}`);
    console.log(
      `Setup per export: bun install --frozen-lockfile; ${setupScripts.map((script) => run(script)).join("; ")}`,
    );
    for (const step of steps) {
      const what =
        step.kind === "shell"
          ? `[exp-${step.export}] ${step.command}`
          : step.kind === "pair"
            ? `[exp-a] ${step.commands[0]}\n${" ".repeat(22)}[exp-b] ${step.commands[1]}`
            : step.describe;
      console.log(`${step.name.padEnd(20)}  ${what}`);
    }
    return 0;
  }

  const progress: Progress = keep ?? {
    version,
    commit,
    tree,
    previous: plan.previous,
    oneCore: plan.oneCore,
    started: new Date().toISOString(),
    steps: {},
  };
  for (const folder of ["logs", "junit", "tmp"]) {
    mkdirSync(join(gate, folder), { recursive: true });
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("GITHUB_")) {
      env[key] = value;
    }
  }
  env.TMPDIR = join(gate, "tmp");
  // D185: the gate's tests keep TMPDIR on disk; `bun run test` would otherwise move it to /dev/shm (D205).
  env.IGLO_TEST_TMPDIR = "system";
  const setupLog = join(gate, "logs", "00-setup.log");
  const note = (line: string) => appendFileSync(setupLog, `${line}\n`);
  const save = () => writeFileSync(progressPath, `${JSON.stringify(progress, null, 2)}\n`);

  const exportsReady = exportsOf(gate).every((directory) =>
    existsSync(join(directory, "node_modules")),
  );
  if (!keep || !exportsReady) {
    progress.steps = {};
    await prepareExports(gate, commit, note);
    for (const directory of exportsOf(gate)) {
      for (const command of [
        "bun install --frozen-lockfile",
        ...setupScripts.map((script) => run(script)),
      ]) {
        const { code } = await runner.command(command, directory, setupLog, env, commit);
        if (code !== 0) {
          console.error(`Setup failed in ${directory}: ${command} (see ${setupLog})`);
          return 1;
        }
      }
    }
  }
  save();

  const selected = options.only
    ? steps.filter((step) => options.only?.includes(step.name))
    : steps.slice(options.from ? names.indexOf(options.from) : 0);
  if (options.from) {
    const missing = steps
      .slice(0, names.indexOf(options.from))
      .filter((step) => progress.steps[step.name]?.result !== "pass")
      .map((step) => step.name);
    if (missing.length > 0) {
      throw new Error(
        `--from ${options.from}: earlier steps have not passed: ${missing.join(", ")}`,
      );
    }
  }

  console.log(`Release gate for v${version}: commit ${commit}, tree ${tree}, directory ${gate}`);
  for (const step of selected) {
    for (const directory of exportsOf(gate)) {
      await assertExportMatches(directory, tree);
    }
    const started = performance.now();
    const logName =
      step.kind === "pair"
        ? step.logs.map((log) => `logs/${log}.log`).join(" ")
        : `logs/${step.name}.log`;
    process.stdout.write(`${step.name} … `);
    let passed = false;
    try {
      passed = await runner.step(step, plan, gate, env);
    } catch (error) {
      appendFileSync(
        join(gate, "logs", `${step.name}.log`),
        `error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\nexit 1\n`,
      );
    }
    const seconds = Math.round((performance.now() - started) / 1000);
    progress.steps[step.name] = { result: passed ? "pass" : "fail", seconds, log: logName };
    save();
    console.log(`${passed ? "pass" : "FAIL"} (${seconds} s, ${logName})`);
    if (!passed) {
      console.log(`\n${table(steps, progress)}\n`);
      console.error(
        `Step ${step.name} failed; after classifying it, resume with --from ${step.name}`,
      );
      return 1;
    }
  }
  console.log(`\n${table(steps, progress)}\n`);
  if (options.only) {
    console.log("--only runs write no record.");
    return 0;
  }
  // The record is for the tree every step ran on, so check the exports once more.
  for (const directory of exportsOf(gate)) {
    await assertExportMatches(directory, tree);
  }
  const failed = steps.filter((step) => progress.steps[step.name]?.result !== "pass");
  if (failed.length > 0) {
    console.error(`Not every step passed: ${failed.map((step) => step.name).join(", ")}`);
    return 1;
  }
  // The gate's own files may have changed while it ran; the record is only for the commit's steps.
  assertGateIsCommits(commit);
  const record: GateRecord = {
    passed: true,
    version,
    commit,
    tree,
    previous: plan.previous,
    started: progress.started,
    finished: new Date().toISOString(),
    gate,
    host: {
      hostname: hostname(),
      kernel: release(),
      arch: process.arch,
      cores: cpus().length,
      bun: Bun.version,
    },
    steps: steps.map((step) => ({
      name: step.name,
      result: "pass",
      seconds: progress.steps[step.name]?.seconds ?? 0,
      log: progress.steps[step.name]?.log ?? "",
    })),
  };
  console.log(`Record written: ${writeRecord(recordDirectory(), record)}`);
  return 0;
}

async function runStep(
  step: GateStep,
  plan: Plan,
  gate: string,
  env: Record<string, string>,
): Promise<boolean> {
  const logPath = (name: string) => join(gate, "logs", `${name}.log`);
  if (step.kind === "shell") {
    const directory = join(gate, `exp-${step.export}`);
    return (
      (await runLogged(step.command, directory, logPath(step.name), env, plan.commit)).code === 0
    );
  }
  if (step.kind === "pair") {
    // The load sampler records the host's load every 5 s while the pair runs (B100 step 1).
    const load = logPath(`${step.name}-load`);
    const sampler = setInterval(() => {
      appendFileSync(load, `${new Date().toISOString()} ${readFileSync("/proc/loadavg", "utf-8")}`);
    }, 5000);
    try {
      const results = await Promise.all(
        step.commands.map((command, index) =>
          runLogged(
            command,
            join(gate, index === 0 ? "exp-a" : "exp-b"),
            logPath(step.logs[index] ?? step.name),
            env,
            plan.commit,
          ),
        ),
      );
      return results.every((result) => result.code === 0);
    } finally {
      clearInterval(sampler);
    }
  }
  const log = logPath(step.name);
  appendFileSync(log, header(step.describe, join(gate, "exp-c"), plan.commit));
  const context: StepContext = {
    gate,
    version: plan.version,
    commit: plan.commit,
    previous: plan.previous,
    log: (line) => appendFileSync(log, `${line}\n`),
    sh: async (command, cwd = join(gate, "exp-c")) => {
      const { code, output } = await runLogged(command, cwd, log, env, plan.commit);
      if (code !== 0) {
        throw new Error(`${command} exited ${code}`);
      }
      return output;
    },
  };
  await step.task(context);
  appendFileSync(log, "exit 0\n");
  return true;
}

if (import.meta.main) {
  process.exitCode = await releaseGate(process.argv.slice(2));
}
