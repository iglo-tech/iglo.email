// Opt-in Linux benchmark. Run only on disposable source exports (docs/perf/aot.md).
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { outputOf } from "@/test/serve-port";
import { copyFile, cp, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { must } from "@/invariant";

const [base, candidate, compiler] = process.argv.slice(2).map((arg) => resolve(arg));
if (!base || !candidate || !compiler || base === candidate) {
  throw new Error("Usage: bun scripts/aot-measure.ts BASE_EXPORT CANDIDATE_EXPORT CANARY_BUN");
}
const variants = ["old", "control", "aot"] as const;
type Variant = (typeof variants)[number];
const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex");
const headers = { authorization: `token measure-api:${token}`, "content-type": "application/json" };
const scratch = await mkdtemp(join(tmpdir(), "email-aot-"));
const seed = join(scratch, "seed");
const paths = ["/api/lists", "/api/subscribers?per_page=25", "/api/subscribers?search=reader41"];
const expected = new Map<string, string>();

function build(cwd: string, command: Array<string>) {
  const result = Bun.spawnSync(["taskset", "-c", "0-5", ...command], { cwd });
  if (!result.success) {
    throw new Error(result.stderr.toString() + result.stdout.toString());
  }
}

async function request(
  origin: string,
  path: string,
  body?:
    | { name: string; type: string; optin: string }
    | { name: string; email: string; lists: Array<number> },
) {
  const response = await fetch(
    origin + path,
    body ? { headers, method: "POST", body: JSON.stringify(body) } : { headers },
  );
  const text = await response.text();
  if (response.status !== 200) {
    throw new Error(`${path}: ${response.status} ${text}`);
  }
  return text;
}

async function populate(origin: string) {
  const result = await request(origin, "/api/lists", {
    name: "Readers",
    type: "private",
    optin: "single",
  });
  const list: unknown = JSON.parse(result);
  if (
    !list ||
    typeof list !== "object" ||
    !("data" in list) ||
    !list.data ||
    typeof list.data !== "object" ||
    !("id" in list.data) ||
    typeof list.data.id !== "number"
  ) {
    throw new Error("Missing list ID");
  }
  const id = list.data.id;
  for (let i = 0; i < 100; i++) {
    await request(origin, "/api/subscribers", {
      name: `Reader ${i}`,
      email: `reader${i}@example.test`,
      lists: [id],
    });
  }
  for (const path of paths) {
    const text = await request(origin, path);
    if (
      !text.includes(
        path === "/api/lists"
          ? "Readers"
          : path.includes("search")
            ? "reader41@example.test"
            : "@example.test",
      )
    ) {
      throw new Error(`Empty fixture: ${path}`);
    }
    expected.set(path, text);
  }
}

function rss(pid: number, key: string) {
  const status = readFileSync(`/proc/${pid}/status`, "utf-8");
  return Number(must(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(status)?.[1], key)) / 1024;
}

async function run(variant: Variant, populateOnly = false) {
  const cwd = populateOnly ? seed : join(scratch, "run");
  if (!populateOnly) {
    await cp(seed, cwd, { recursive: true });
  }
  const started = performance.now();
  const child = Bun.spawn(
    [
      "taskset",
      "-c",
      "2",
      join(scratch, variant),
      "serve",
      "--port",
      "0",
      "--root-url",
      "http://127.0.0.1",
    ],
    {
      cwd,
      env: {
        TMPDIR: tmpdir(),
        BROWSER: "true",
        IGLO_EMAIL_API_USER: "measure-api",
        IGLO_EMAIL_API_TOKEN: token,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      timeout: 30_000,
    },
  );
  const times: Array<number> = [];
  let ready = 0,
    idle = 0,
    peak = 0,
    rate = 0;
  try {
    const origin = `http://127.0.0.1:${await outputOf(child).port}`;
    const health = await fetch(origin + "/health");
    if (health.status !== 200 || (await health.text()) !== '{"data":true}\n') {
      throw new Error("Health mismatch");
    }
    ready = performance.now() - started;
    idle = rss(child.pid, "VmRSS");
    if (populateOnly) {
      await populate(origin);
    } else {
      let start = 0;
      for (let i = -50; i < 500; i++) {
        if (i === 0) {
          start = performance.now();
        }
        for (const path of paths) {
          const before = performance.now();
          const text = await request(origin, path);
          const elapsed = performance.now() - before;
          if (text !== expected.get(path)) {
            throw new Error(`Output mismatch for ${variant} ${path}`);
          }
          if (i >= 0) {
            times.push(elapsed);
          }
        }
      }
      rate = (times.length * 1000) / (performance.now() - start);
      peak = rss(child.pid, "VmHWM");
    }
  } finally {
    child.kill("SIGTERM");
    await child.exited;
    if (!populateOnly) {
      await rm(cwd, { recursive: true, force: true });
    }
  }
  if (child.exitCode !== 0) {
    throw new Error("Unclean exit");
  }
  const cpu = Number(must(child.resourceUsage(), "child usage").cpuTime.total) / 1000;
  return { variant, ready, idle, peak, rate, cpu, times };
}

// Rotate the first process in each block. One complete warm-up block precedes measurements.
function order(i: number) {
  const first = i % variants.length;
  return [...variants.slice(first), ...variants.slice(0, first)];
}

try {
  const builds = [];
  for (let i = 0; i <= 6; i++) {
    for (const variant of order(i)) {
      const cwd = variant === "old" ? base : candidate;
      const start = performance.now();
      if (variant === "control") {
        build(cwd, [process.execPath, "run", "assets:build"]);
        build(cwd, [
          compiler,
          "build",
          "--compile",
          "./src/main.ts",
          "--outfile",
          "./dist/iglo.email",
        ]);
      } else {
        build(cwd, [process.execPath, "run", "build"]);
      }
      const elapsed = performance.now() - start;
      const file = join(cwd, "dist/iglo.email");
      if (i > 0) {
        builds.push({ variant, elapsed, bytes: (await stat(file)).size });
      }
      if (i === 6) {
        await copyFile(file, join(scratch, variant));
      }
    }
  }
  await mkdir(seed);
  registerLegacyPrimary(join(seed, "data"));
  await run("old", true);
  const sessions = [];
  for (let i = 0; i <= 12; i++) {
    for (const variant of order(i)) {
      const session = await run(variant);
      if (i > 0) {
        sessions.push(session);
      }
    }
  }
  console.log(JSON.stringify({ builds, sessions }));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
