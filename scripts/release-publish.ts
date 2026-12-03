// The release, run on this host (D204): no GitHub workflow builds or publishes anything. It does
// what .github/workflows/release.yml did apart from the tests, which `bun run release:gate` runs.
//
//   bun run release:publish --notes <file>   build, tag, push the tag, draft release, image
//   bun run release:publish --publish        publish the draft once the lead has verified it
//
// It refuses unless a passing release gate record exists for HEAD's tree and package.json's
// version, and unless the tag v<version> is absent or already points at HEAD. Each stage looks at
// what an earlier run left (the packaged files, the tag, the draft) and resumes from there. A stage
// that fails stops the run; the release stays a draft until `--publish`.
//
// Options: --notes <file> (the draft's body; needed when the draft does not exist yet),
// --remote <url> (default git@github.com:iglo-tech/iglo.email.git), --dir <work directory>
// (default ~/iglo-release-publish/v<version>-<short commit>).
//
// The image push needs a GHCR credential with write:packages: GHCR_TOKEN, a docker credential for
// ghcr.io, or a gh token with that scope. The run refuses before any stage when there is none.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  isTrueAt,
  missingRecord,
  objectAt,
  recordDirectory,
  stringAt,
  text,
} from "@/../scripts/release-record";

export type RunResult = { code: number; stdout: string; stderr: string };

/** Runs one command. Every git, gh, docker and bun call goes through it, so tests can stub them. */
export type Runner = (
  command: Array<string>,
  options?: { cwd?: string; input?: string; env?: Record<string, string> },
) => Promise<RunResult>;

export type PublishContext = {
  /** The checkout to release: its HEAD, its package.json and its gate records. */
  cwd: string;
  runner: Runner;
  log: (line: string) => void;
  env: Record<string, string | undefined>;
  home: string;
};

const image = "ghcr.io/iglo-tech/iglo.email";
const defaultRemote = "git@github.com:iglo-tech/iglo.email.git";
const files = [
  "iglo.email-linux-x64",
  "iglo.email-linux-arm64",
  "LICENSE",
  "THIRD-PARTY-NOTICES.txt",
  "SHA256SUMS",
];

/** The real runner: spawns the command, captures its output, and never throws on a nonzero exit. */
export const spawnRunner: Runner = async (command, options = {}) => {
  const child = Bun.spawn(command, {
    cwd: options.cwd ?? process.cwd(),
    env: { ...process.env, ...options.env },
    stdin: options.input === undefined ? "ignore" : new TextEncoder().encode(options.input),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
};

/** A reason the release cannot start; nothing has changed when one is thrown. */
class Refusal extends Error {
  override name = "Refusal";
}

type Options = { notes?: string; publish: boolean; remote: string; dir?: string };

function parse(args: Array<string>): Options {
  const options: Options = { publish: false, remote: defaultRemote };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = () => {
      const next = args[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Refusal(`${flag} needs a value`);
      }
      index += 1;
      return next;
    };
    if (flag === "--publish") {
      options.publish = true;
    } else if (flag === "--notes") {
      options.notes = value();
    } else if (flag === "--remote") {
      options.remote = value();
    } else if (flag === "--dir") {
      options.dir = value();
    } else {
      throw new Refusal(`Unknown option ${flag}`);
    }
  }
  return options;
}

/**
 * Runs the release from `args`. Returns the exit code; a refusal prints its reason and returns 1
 * before any stage changes anything.
 */
export async function publish(args: Array<string>, context: PublishContext): Promise<number> {
  try {
    await release(parse(args), context);
    return 0;
  } catch (error) {
    if (error instanceof Error && error.name === "Refusal") {
      context.log(`release:publish refused: ${error.message}`);
      return 1;
    }
    context.log(
      `release:publish failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

async function release(options: Options, context: PublishContext): Promise<void> {
  const { cwd, runner, log } = context;
  const must = async (
    command: Array<string>,
    where: { cwd?: string; input?: string; env?: Record<string, string> } = {},
  ) => {
    const result = await runner(command, { cwd, ...where });
    if (result.code !== 0) {
      throw new Error(`${command.join(" ")} exited ${result.code}: ${result.stderr.trim()}`);
    }
    return result.stdout.trim();
  };
  const commit = await must(["git", "rev-parse", "--verify", "HEAD^{commit}"]);
  const tree = await must(["git", "rev-parse", "HEAD^{tree}"]);
  const parsedPackage: unknown = JSON.parse(await must(["git", "show", "HEAD:package.json"]));
  const version = text(parsedPackage, "version");
  const tag = `v${version}`;

  // The checks release.yml made that are not tests: the tag's format, and no build metadata,
  // which is not a valid Docker tag.
  if (version.includes("+")) {
    throw new Refusal(`${tag} contains '+' (build metadata), which is not a valid Docker tag`);
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Refusal(`package.json version ${version} is not <major>.<minor>.<patch>[-<pre>]`);
  }
  const missing = missingRecord(recordDirectory(cwd), tree, version);
  if (missing) {
    throw new Refusal(`${missing}. Run bun run release:gate on ${commit} first`);
  }
  const local = await runner(["git", "rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`], {
    cwd,
  });
  const localTag = local.code === 0 ? local.stdout.trim() : "";
  if (localTag && localTag !== commit) {
    throw new Refusal(`tag ${tag} already exists on ${localTag}, not on HEAD ${commit}`);
  }
  const listed = await must([
    "git",
    "ls-remote",
    "--tags",
    options.remote,
    `refs/tags/${tag}`,
    `refs/tags/${tag}^{}`,
  ]);
  const remoteRefs = new Map(
    listed
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha = "", ref = ""] = line.split("\t");
        return [ref, sha] as const;
      }),
  );
  const remoteTag = remoteRefs.get(`refs/tags/${tag}^{}`) ?? remoteRefs.get(`refs/tags/${tag}`);
  if (remoteTag && remoteTag !== commit) {
    throw new Refusal(
      `tag ${tag} already exists on ${options.remote} at ${remoteTag}, not at HEAD ${commit}`,
    );
  }
  const prerelease = version.includes("-");

  const view = await runner(["gh", "release", "view", tag, "--json", "isDraft,url"], { cwd });
  const parsedView: unknown = view.code === 0 ? JSON.parse(view.stdout) : undefined;
  const draft = parsedView === undefined ? undefined : { isDraft: isTrueAt(parsedView, "isDraft") };
  const isDraft = draft?.isDraft === true;

  if (options.publish) {
    if (!remoteTag) {
      throw new Refusal(
        `tag ${tag} is not on ${options.remote}: run release:publish without --publish first`,
      );
    }
    if (draft === undefined) {
      throw new Refusal(`there is no release ${tag} to publish`);
    }
    if (!isDraft) {
      log(`${tag} is already published`);
      return;
    }
    const flags = prerelease ? ["--prerelease"] : ["--latest"];
    await must(["gh", "release", "edit", tag, "--draft=false", ...flags]);
    log(
      `Published ${tag}: ${await must(["gh", "release", "view", tag, "--json", "url", "--jq", ".url"])}`,
    );
    return;
  }

  if (draft !== undefined && !isDraft) {
    throw new Refusal(`release ${tag} is already published; nothing to do`);
  }
  if (draft === undefined && options.notes === undefined) {
    throw new Refusal("--notes <file> is needed to create the draft release");
  }
  const notes = options.notes === undefined ? undefined : resolve(cwd, options.notes);
  if (notes !== undefined && !existsSync(notes)) {
    throw new Refusal(`notes file ${notes} does not exist`);
  }
  const registry = await registryCredential(context, must);

  const work = resolve(
    options.dir ?? join(context.home, "iglo-release-publish", `${tag}-${commit.slice(0, 12)}`),
  );
  const source = join(work, "src");
  const out = join(work, "release");

  // Stage 1: build and package both executables from an export of HEAD, as the build job did.
  const stamp = join(out, ".commit");
  const built =
    existsSync(stamp) &&
    readFileSync(stamp, "utf-8").trim() === commit &&
    (await runner(["sha256sum", "--check", "--strict", "--quiet", "SHA256SUMS"], { cwd: out }))
      .code === 0;
  if (built) {
    log(`build: ${out} already holds the packaged files of ${commit}`);
  } else {
    log(`build: exporting ${commit} to ${source}`);
    await must(["rm", "-rf", source, out]);
    await must(["mkdir", "-p", source]);
    await must([
      "bash",
      "-c",
      `set -eo pipefail; git archive ${commit} | tar -x -C "$1"`,
      "archive",
      source,
    ]);
    await must(["bun", "install", "--frozen-lockfile"], { cwd: source });
    await must(["bun", "run", "build"], { cwd: source });
    await must(
      [
        "bun",
        "build",
        "--compile",
        "--target=bun-linux-arm64",
        "./src/main.ts",
        "--outfile",
        "dist/iglo.email-arm64",
      ],
      { cwd: source },
    );
    await must(
      ["bun", "scripts/release.ts", "package", "dist/iglo.email", "dist/release-x64", "x64"],
      { cwd: source },
    );
    await must(
      [
        "bun",
        "scripts/release.ts",
        "package",
        "dist/iglo.email-arm64",
        "dist/release-arm64",
        "arm64",
      ],
      {
        cwd: source,
      },
    );
    // The former publish job: check each architecture, then one SHA256SUMS over both.
    await must(
      [
        "bash",
        "-c",
        `set -eu
for arch in x64 arm64; do (cd "dist/release-$arch" && sha256sum --check --strict SHA256SUMS); done
cmp dist/release-x64/LICENSE dist/release-arm64/LICENSE
cmp dist/release-x64/THIRD-PARTY-NOTICES.txt dist/release-arm64/THIRD-PARTY-NOTICES.txt
mkdir -p "$1"
cp dist/release-x64/iglo.email-linux-x64 dist/release-arm64/iglo.email-linux-arm64 dist/release-x64/LICENSE dist/release-x64/THIRD-PARTY-NOTICES.txt "$1"/
cd "$1"
sha256sum iglo.email-linux-x64 iglo.email-linux-arm64 LICENSE THIRD-PARTY-NOTICES.txt > SHA256SUMS
sha256sum --check --strict SHA256SUMS
file iglo.email-linux-arm64 | grep -q 'ARM aarch64'
test "$(./iglo.email-linux-x64 --version)" = "$2"`,
        "merge",
        out,
        version,
      ],
      { cwd: source },
    );
    writeFileSync(stamp, `${commit}\n`);
    log(`build: packaged ${out}`);
  }

  // Stage 2: the annotated tag on HEAD, pushed over SSH. .githooks/pre-push checks the record again.
  if (!localTag) {
    await must(["git", "tag", "-a", tag, "-m", `iglo.email ${version}`, commit]);
    log(`tag: created ${tag} on ${commit}`);
  }
  if (!remoteTag) {
    await must(["git", "push", options.remote, `refs/tags/${tag}`]);
    log(`tag: pushed ${tag} to ${options.remote}`);
  } else {
    log(`tag: ${tag} is already on ${options.remote}`);
  }

  // Stage 3: the draft release with the assets and the notes.
  const assets = files.map((name) => join(out, name));
  if (draft === undefined) {
    await must([
      "gh",
      "release",
      "create",
      tag,
      "--draft",
      "--verify-tag",
      "--title",
      tag,
      "--notes-file",
      notes ?? "",
      ...(prerelease ? ["--prerelease"] : []),
      ...assets,
    ]);
    log(`draft: created ${tag}`);
  } else {
    await must(["gh", "release", "upload", tag, "--clobber", ...assets]);
    if (notes !== undefined) {
      await must(["gh", "release", "edit", tag, "--notes-file", notes]);
    }
    log(`draft: updated the assets of ${tag}`);
  }

  // Stage 4: one multi-arch image from the two packaged executables (the former image job).
  await must(
    [
      "bash",
      "-c",
      `set -eu
install -D -m 0755 "$1/iglo.email-linux-x64" dist/docker/amd64/iglo.email
install -D -m 0755 "$1/iglo.email-linux-arm64" dist/docker/arm64/iglo.email`,
      "place",
      out,
    ],
    { cwd: source },
  );
  const tags = [`${image}:${version}`, ...(prerelease ? [] : [`${image}:latest`])];
  const env = registry.env;
  if (registry.login) {
    await must(["docker", "login", "ghcr.io", "-u", registry.login.user, "--password-stdin"], {
      input: registry.login.token,
      env,
    });
  }
  const builder = "iglo-release";
  if ((await runner(["docker", "buildx", "inspect", builder], { cwd, env })).code !== 0) {
    await must(["docker", "buildx", "create", "--name", builder, "--driver", "docker-container"], {
      env,
    });
  }
  try {
    await must(
      [
        "docker",
        "buildx",
        "build",
        "--builder",
        builder,
        "--platform",
        "linux/amd64,linux/arm64",
        "--push",
        "--provenance=false",
        ...tags.flatMap((name) => ["-t", name]),
        "--build-arg",
        `VERSION=${version}`,
        "--build-arg",
        `REVISION=${commit}`,
        ".",
      ],
      { cwd: source, env },
    );
    for (const name of tags) {
      const digest = await must(
        [
          "docker",
          "buildx",
          "imagetools",
          "inspect",
          name,
          "--format",
          "{{json .Manifest.Digest}}",
        ],
        { env },
      );
      log(`image: ${name} ${digest}`);
    }
  } finally {
    await runner(["docker", "buildx", "rm", builder], { cwd, env });
    if (registry.login) {
      await runner(["docker", "logout", "ghcr.io"], { cwd, env });
    }
  }
  log(`draft: ${await must(["gh", "release", "view", tag, "--json", "url", "--jq", ".url"])}`);
  log(
    `Verify the draft (checksums, --version, an anonymous pull and run), then: bun run release:publish --publish`,
  );
}

type Registry = { env: Record<string, string>; login?: { user: string; token: string } };

/**
 * The GHCR credential for the image push: GHCR_TOKEN, an existing docker credential for ghcr.io,
 * or the gh token when it has write:packages. A token is logged in under a private DOCKER_CONFIG
 * in the work area's parent, and logged out after the push.
 */
async function registryCredential(
  context: PublishContext,
  must: (command: Array<string>) => Promise<string>,
): Promise<Registry> {
  const config = join(context.home, "iglo-release-publish", "docker");
  const user = async () => must(["gh", "api", "/user", "--jq", ".login"]);
  const token = context.env.GHCR_TOKEN;
  if (token) {
    return { env: { DOCKER_CONFIG: config }, login: { user: await user(), token } };
  }
  const dockerConfig = join(
    context.env.DOCKER_CONFIG ?? join(context.home, ".docker"),
    "config.json",
  );
  if (existsSync(dockerConfig)) {
    const parsed: unknown = JSON.parse(readFileSync(dockerConfig, "utf-8"));
    if (
      objectAt(objectAt(parsed, "auths"), "ghcr.io") ||
      stringAt(objectAt(parsed, "credHelpers"), "ghcr.io")
    ) {
      return { env: {} };
    }
    const store = stringAt(parsed, "credsStore");
    if (store) {
      const listed = await context.runner([`docker-credential-${store}`, "list"], {
        cwd: context.cwd,
      });
      if (listed.code === 0 && listed.stdout.includes("ghcr.io")) {
        return { env: {} };
      }
    }
  }
  const headers = await context.runner(["gh", "api", "-i", "/user"], { cwd: context.cwd });
  const scopes = /^x-oauth-scopes:\s*(.*)$/im.exec(headers.stdout)?.[1] ?? "";
  if (scopes.split(",").some((scope) => scope.trim() === "write:packages")) {
    return {
      env: { DOCKER_CONFIG: config },
      login: { user: await user(), token: await must(["gh", "auth", "token"]) },
    };
  }
  throw new Refusal(
    `no GHCR credential that can push ${image}: set GHCR_TOKEN to a token with write:packages, or docker login ghcr.io (the gh token's scopes are: ${scopes || "unknown"})`,
  );
}

if (import.meta.main) {
  process.exitCode = await publish(process.argv.slice(2), {
    cwd: process.cwd(),
    runner: spawnRunner,
    log: (line) => console.log(line),
    env: process.env,
    home: homedir(),
  });
}
