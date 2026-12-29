// Release steps run against a built executable: `verify` by the release gate (scripts/release-gate.ts),
// `package` by the gate and by scripts/release-publish.ts (D204).
import { createHash } from "node:crypto";
import { must } from "@/invariant";
import { exitOf, listensOn, reportedPort, startProgress } from "@/test/serve-port";
import { untilState } from "@/test/wait";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { version } from "@/../package.json";
import { aotRevision } from "@/../scripts/aot";
import { withBody } from "@/test/idle-fetch";
import { whileProgress } from "@/test/progress";

const root = resolve(import.meta.dir, "..");
// D89: Linux x86-64 and Linux arm64 only. The architecture of this process names the packaged file
// unless `package` is given the architecture of an executable built on another architecture,
// as release:publish does for arm64.
const architectures = new Map([
  ["x64", "x64"],
  ["arm64", "arm64"],
]);
const architecture = architectures.get(process.arch);
if (process.platform !== "linux" || architecture === undefined) {
  throw new Error(`Unsupported platform ${process.platform}/${process.arch}: Linux x64 and arm64`);
}
const licensePrefix = "/_/admin/static/licenses/";
const projectLicense = "listmonk-AGPL-3.0.txt";

// A tag decides the expected version. A dry run has no tag and uses package.json.
function expectedVersion(): string {
  if (process.env.GITHUB_REF_TYPE !== "tag") {
    return version;
  }
  return (process.env.GITHUB_REF_NAME ?? "").replace(/^v/, "");
}

/**
 * Starts the executable on port 0 and returns once its /health answers on the port it names. The
 * executable binds a port the OS chooses and writes `listening on port N` once it is bound (D144),
 * so no port is picked here, and no other process can take it before the bind. The root URL is set
 * before the bind, so it is given without a port; no check here sends an Origin header.
 */
async function startExecutable(
  executable: string,
  directory: string,
  env: Record<string, string>,
): Promise<{
  child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  origin: string;
  health: Response;
}> {
  const child = Bun.spawn([executable, "serve", "--port", "0", "--root-url", "http://127.0.0.1"], {
    cwd: directory,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    // A child that never names its port fails by name: a stall of ten seconds without CPU time, a
    // spin, or its exit ends the wait, so `verify` does not wait for the job's own timeout.
    const port = await reportedPort(child, 10_000);
    const origin = `http://127.0.0.1:${port}`;
    return { child, origin, health: await healthWhenReady(child, port) };
  } catch (error) {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
    await child.exited;
    // The child's own message (its port in use, or its exit) is what a release operator needs.
    const stderr = await new Response(child.stderr).text();
    const reason = error instanceof Error ? error.message : String(error);
    const detail = stderr.trim() ? `: ${stderr.trim()}` : "";
    throw new Error(`Start failed: ${reason}${detail}`, { cause: error });
  }
}

/**
 * Resolves with the first /health answer on `port`, which must come from this child. The child has
 * bound the port before it named it (D144), so an answer on that port while the child does not
 * listen on it is another process's: the start fails at once, rather than the checks going on
 * against that process.
 */
async function healthWhenReady(child: Bun.Subprocess, port: number): Promise<Response> {
  let response: Response | undefined;
  let hasExited = false;
  void child.exited.then(() => {
    hasExited = true;
  });
  /** The whole answer, or undefined while there is none. One that has begun and breaks off fails. */
  const ask = async () => {
    // A refused request: the child is still starting.
    const answer = await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined);
    if (answer && !listensOn(child.pid, port)) {
      await answer.body?.cancel();
      throw new Error(
        `Server named port ${port}, but does not listen on it: another process answered there`,
      );
    }
    return answer && withBody(answer);
  };
  await untilState(
    async () => {
      if (hasExited) {
        throw new Error(`Server exited with ${child.exitCode ?? child.signalCode}`);
      }
      response = await whileProgress(ask(), {
        label: `The whole answer to /health on port ${port}`,
        idleMs: 2000,
      });
      return response !== undefined;
    },
    {
      label: `Server named port ${port}, but did not answer /health on it`,
      progress: () => startProgress(child.pid),
      stallMs: 10_000,
    },
  );
  return must(response, "health answer");
}

function expectEqual(name: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    throw new Error(`${name}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

async function login(origin: string, username: string, password: string): Promise<string> {
  const page = await fetch(`${origin}/_/admin/login`);
  const nonce = /name="nonce"\s+value="([^"]+)"/.exec(await page.text())?.[1];
  const cookie = page.headers.getSetCookie().find((item) => item.startsWith("nonce="));
  if (!nonce || !cookie) {
    throw new Error("Login form is missing its nonce");
  }
  const response = await fetch(`${origin}/_/admin/login`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: must(cookie.split(";", 1)[0], "session cookie"),
    },
    body: new URLSearchParams({ username, password, nonce, next: "/_/admin" }),
  });
  expectEqual("Login status", response.status, 302);
  const session = response.headers.getSetCookie().find((item) => item.startsWith("session="));
  if (!session) {
    throw new Error("Login did not set a session");
  }
  return must(session.split(";", 1)[0], "session cookie");
}

// The server checks follow test/bootstrap/cli.test.ts, on a copy in an empty directory with no Bun
// on PATH, so nothing from the checkout can stand in for what the executable embeds.
async function verify(source: string): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "iglo-email-release-"));
  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  try {
    const executable = join(directory, "iglo.email");
    await copyFile(source, executable);
    await chmod(executable, 0o755);

    const reported = Bun.spawn([executable, "--version"], {
      cwd: directory,
      env: { PATH: "" },
      stdout: "pipe",
      stderr: "inherit",
    });
    const [code, stdout] = await Promise.all([
      reported.exited,
      new Response(reported.stdout).text(),
    ]);
    expectEqual("--version exit code", code, 0);
    expectEqual("Reported version", stdout, `${expectedVersion()}\n`);

    const username = "release-smoke-admin";
    const password = crypto.randomUUID();
    const started = await startExecutable(executable, directory, {
      PATH: "",
      IGLO_EMAIL_ADMIN_USER: username,
      IGLO_EMAIL_ADMIN_PASSWORD: password,
    });
    child = started.child;
    const { origin, health } = started;
    expectEqual("/health status", health.status, 200);
    expectEqual("/health body", await health.text(), '{"data":true}\n');
    expectEqual("No project before setup", (await fetch(`${origin}/api/health`)).status, 404);
    const { instanceClient } = await import("@/test/settings/instance-client");
    const instance = await instanceClient(origin, { user: username, password });
    const created = await instance.call("/api/instance/projects", "POST", {
      slug: "smoke",
      name: "Smoke",
      hostname: "127.0.0.1",
      primary: true,
    });
    expectEqual("First project", created.status, 200);
    expectEqual("Anonymous /api/health", (await fetch(`${origin}/api/health`)).status, 403);

    const cookie = await login(origin, username, password);
    const profile = await fetch(`${origin}/api/profile`, { headers: { cookie } });
    expectEqual("/api/profile status", profile.status, 200);
    const body = (await profile.json()) as { data: { username: string } };
    expectEqual("/api/profile username", body.data.username, username);
    const notices = await fetch(`${origin}/_/admin/static/licenses/${projectLicense}`);
    expectEqual("Embedded asset status", notices.status, 200);

    child.kill("SIGTERM");
    // Idle and CPU time, so a slow host does not fail a stop that goes on.
    const exit = await exitOf(child, "The stop after SIGTERM", { idleMs: 5000, cpuMs: 5000 });
    expectEqual("Exit code after SIGTERM", exit, 0);
    expectEqual("Server stderr", await new Response(child.stderr).text(), "");
    console.log(`Verified ${basename(source)} ${expectedVersion()}`);
  } catch (error) {
    if (child?.exitCode === null) {
      child.kill("SIGKILL");
    }
    throw error;
  } finally {
    await child?.exited;
    await rm(directory, { recursive: true, force: true });
  }
}

// The AOT compiler supplies the runtime. On an upgrade, refresh assets/licenses/bun-LICENSE.txt
// from its LICENSE.md and check WEBKIT_VERSION in that commit's scripts/build/deps/webkit.ts.
const runtime = {
  bun: "9749a871ac9f4fec0bc51eea60116890314e5e37",
  webkit: "98ba5155977261a0fdb17431816ab17b7fff031b",
};

const license = (name: string) => Bun.file(join(root, "assets/licenses", name)).text();
async function notices(): Promise<string> {
  if (!aotRevision.endsWith(`+${runtime.bun.slice(0, 9)}`)) {
    throw new Error(
      `Update the Bun license and WebKit revision in notices() for Bun ${aotRevision}`,
    );
  }
  const sections = [
    `iglo.email ${version} third-party notices

iglo.email is licensed under the GNU Affero General Public License version 3; see LICENSE. It is
derived from listmonk. The corresponding source of this release is
https://github.com/iglo-tech/iglo.email/tree/v${version}, and \`bun run build\` rebuilds this
executable from it. Instructions for using a modified Bun follow below.
`,
    `----- Bun ${aotRevision}, the runtime inside the executable -----

${await license("bun-LICENSE.txt")}`,
    `----- Bun and JavaScriptCore sources for this release -----

The AOT executable uses Bun's runtime. Bun links JavaScriptCore, WebCore and TinyCC under
the LGPL. The Bun commit pins the TinyCC revision in scripts/build/deps/tinycc.ts.
The source revisions for this release are

  Bun     https://github.com/oven-sh/bun/tree/${runtime.bun}
  WebKit  https://github.com/oven-sh/WebKit/tree/${runtime.webkit}

To use a modified JavaScriptCore, check out Bun at that commit, follow the WebKit checkout
and sync steps above, apply your change and run \`bun run build:local\`. On the target Linux
architecture, run the following in a checkout of the iglo.email release source. Invoke the
modified compiler directly for the final step to bypass the project's pinned compiler.

  bun install --frozen-lockfile
  bun run assets:build
  /path/to/modified/bun build --compile --aot ./src/main.ts --outfile ./dist/iglo.email
`,
    `----- GNU Library General Public License, version 2 -----\n\n${await license("LGPL-2.0.txt")}`,
    `----- GNU Lesser General Public License, version 2.1 -----\n\n${await license("LGPL-2.1.txt")}`,
  ];
  // The licenses the build embedded, as its asset manifest names them, not a listing of
  // dist/assets: a test build keeps the files of earlier builds there (D168, D178), so after a
  // dependency change a listing would name old versions beside the new ones. Imported here, not at
  // the top, so `verify` runs without a built manifest.
  const { assets } = await import("@/server/asset-manifest");
  const embedded = Object.keys(assets)
    .filter((key) => key.startsWith(licensePrefix))
    .map((key) => key.slice(licensePrefix.length))
    .sort();
  for (const name of embedded) {
    if (name === projectLicense) {
      continue;
    }
    const text = await Bun.file(must(assets[licensePrefix + name], name).path).text();
    sections.push(`----- ${name.replace(/\.txt$/, "")} -----\n\n${text}`);
  }
  const fonts = await Bun.file(
    must(assets["/_/admin/static/fonts/LICENSE.txt"], "fonts license").path,
  ).text();
  sections.push(`----- Geist fonts -----\n\n${fonts}`);
  return sections.join("\n");
}

async function packageRelease(source: string, output: string, arch: string): Promise<void> {
  const executableName = `iglo.email-linux-${arch}`;
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await copyFile(source, join(output, executableName));
  await chmod(join(output, executableName), 0o755);
  await copyFile(join(root, "LICENSE"), join(output, "LICENSE"));
  await writeFile(join(output, "THIRD-PARTY-NOTICES.txt"), await notices());

  // release:publish merges the two architectures' directories and writes the final SHA256SUMS.
  const lines: Array<string> = [];
  for (const name of [executableName, "LICENSE", "THIRD-PARTY-NOTICES.txt"]) {
    const hash = createHash("sha256").update(await Bun.file(join(output, name)).bytes());
    lines.push(`${hash.digest("hex")}  ${name}\n`);
  }
  await writeFile(join(output, "SHA256SUMS"), lines.join(""));
  console.log(`Packaged ${output}`);
}

const [command, source, output, ...rest] = process.argv.slice(2);
if (command === "verify" && source && !output) {
  await verify(source);
} else if (command === "package" && source && output && rest.length <= 1) {
  const arch = rest[0] ?? architecture;
  if (!architectures.has(arch)) {
    throw new Error(`Unsupported architecture ${arch}: x64 or arm64`);
  }
  await packageRelease(source, output, arch);
} else {
  throw new Error(
    "Usage: release.ts verify <executable> | package <executable> <output> [x64|arm64]",
  );
}
