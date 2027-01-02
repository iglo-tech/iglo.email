// The release, run on this host (D204): no GitHub workflow builds or publishes anything. It does
// what .github/workflows/release.yml did apart from the tests, which `bun run release:gate` runs.
//
//   bun run release:publish --notes <file>   build, tag, push the tag, draft release, image :<version>
//                                            (its digest is recorded beside the gate record)
//   bun run release:publish --publish        publish the draft and move :latest to that recorded
//                                            digest; refuses, publishing nothing, when :<version>
//                                            names another image by then
//
// Add --archive to both commands to delegate registry writes (D212). The draft writes image.tar
// in the work directory and records its SHA-256 and index digest. After a digest-preserving copy
// to :<version>, --publish reads the public image and prints the command to move :latest.
//
// It refuses unless a passing release gate record exists for HEAD's tree and package.json's
// version, made with the Bun version that is running now (the executables it builds are then the
// gated toolchain's), unless HEAD is on the remote's main, and unless the tag v<version> is absent
// or already points at HEAD. Before anything public it checks the gh login and its write access to
// the repository and, unless --archive is set, logs in to GHCR before creating a tag.
// Each stage looks at what an earlier run left (the packaged files and their export, the tag, the
// draft) and resumes from there. A stage that fails stops the run; the release stays a draft, and
// :latest stays where it was, until `--publish`.
//
// Options: --notes <file> (the draft's body; needed when the draft does not exist yet),
// --remote <url> (default git@github.com:iglo-tech/iglo.email.git), --dir <work directory>
// (default ~/iglo-release-publish/v<version>-<short commit>). Use a new or empty directory
// for the first run. Resume only in a directory this publisher marked.
//
// The image push (and --publish's :latest) needs a GHCR credential with write:packages: GHCR_TOKEN,
// a docker credential for ghcr.io, or a gh token with that scope. The run refuses before any stage
// when there is none, or when it cannot log in to ghcr.io with it.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  isTrueAt,
  missingRecord,
  objectAt,
  recordDirectory,
  recordPath,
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
const repository = "iglo-tech/iglo.email";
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

/** The `sha256:<hex>` digest `imagetools inspect --format '{{json .Manifest.Digest}}'` printed. */
function manifestDigest(output: string): string | undefined {
  try {
    const value: unknown = JSON.parse(output);
    return typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where the draft run records the digest it built for :<version> of `commit` (B184): next to the
 * gate records, so --publish moves :latest only to the image the lead verified.
 */
function imagePath(records: string, version: string, commit: string): string {
  return join(records, "iglo-release", `image-v${version}-${commit}.json`);
}

/** Records the image digest, by rename so --publish never reads half of one. */
function recordImage(
  records: string,
  version: string,
  commit: string,
  digest: string,
  archiveSha256?: string,
): void {
  const path = imagePath(records, version, commit);
  mkdirSync(join(records, "iglo-release"), { recursive: true });
  writeFileSync(
    `${path}.partial`,
    `${JSON.stringify({ image, version, commit, digest, archiveSha256 }, null, 2)}\n`,
  );
  renameSync(`${path}.partial`, path);
}

/** The digest the draft run recorded for :<version> of `commit`, or undefined. */
function recordedDigest(records: string, version: string, commit: string): string | undefined {
  const path = imagePath(records, version, commit);
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (stringAt(parsed, "version") !== version || stringAt(parsed, "commit") !== commit) {
      return undefined;
    }
    const digest = stringAt(parsed, "digest");
    return digest !== undefined && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : undefined;
  } catch {
    return undefined;
  }
}

type Options = { archive: boolean; notes?: string; publish: boolean; remote: string; dir?: string };

function parse(args: Array<string>): Options {
  const options: Options = { archive: false, publish: false, remote: defaultRemote };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = () => {
      const next = args[index + 1];
      if (next === undefined || !next.trim() || next.startsWith("--")) {
        throw new Refusal(`${flag} needs a value`);
      }
      index += 1;
      return next;
    };
    if (flag === "--publish") {
      options.publish = true;
    } else if (flag === "--archive") {
      options.archive = true;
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
  if (options.publish && (options.notes !== undefined || options.dir !== undefined)) {
    throw new Refusal("--publish cannot be combined with --notes or --dir");
  }
  return options;
}

/**
 * Runs the release from `args`. Returns the exit code; a refusal prints its reason and returns 1
 * before any stage changes anything.
 */
export async function publish(args: Array<string>, context: PublishContext): Promise<number> {
  const cleanups: Array<() => Promise<void>> = [];
  try {
    await release(parse(args), context, cleanups);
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
  } finally {
    for (const cleanup of cleanups) {
      await cleanup();
    }
  }
}

function prepareWorkDirectory(cwd: string, requested: string): string {
  // Preserve the order in which the filesystem follows symlinks and processes "..".
  const path = isAbsolute(requested) ? requested : `${cwd}/${requested}`;
  mkdirSync(path, { recursive: true });
  const work = realpathSync.native(path);
  checkWorkDirectory(work, "prepare");
  return work;
}

function checkWorkDirectory(work: string, stage: "prepare" | "cleanup"): void {
  const marker = ".iglo-email-release-publish";
  const file = join(work, marker);
  const contents = `iglo.email release:publish v1\n${work}\n`;
  const entries = readdirSync(work, { withFileTypes: true });
  if (stage === "prepare" && entries.length === 0) {
    writeFileSync(file, contents, { flag: "wx" });
  } else if (
    !entries.some((entry) => entry.name === marker && entry.isFile()) ||
    readFileSync(file, "utf-8") !== contents
  ) {
    throw new Refusal(
      `--dir ${work} has no valid release:publish marker. Choose a new or empty directory with --dir.`,
    );
  }
}

/** Runs the release; `cleanups` (the GHCR logout) run after it whether it succeeds or not. */
async function release(
  options: Options,
  context: PublishContext,
  cleanups: Array<() => Promise<void>>,
): Promise<void> {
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
  const records = recordDirectory(cwd);
  const missing = missingRecord(records, tree, version);
  if (missing) {
    throw new Refusal(`${missing}. Run bun run release:gate on ${commit} first`);
  }
  // The gate tested executables built by its Bun; build the released ones with the same Bun.
  const gatedBun = stringAt(
    objectAt(JSON.parse(readFileSync(recordPath(records, tree), "utf-8")), "host"),
    "bun",
  );
  if (gatedBun !== Bun.version) {
    throw new Refusal(
      `the release gate ran with Bun ${gatedBun ?? "(unrecorded)"}, but this is Bun ${Bun.version}: run release:publish with Bun ${gatedBun ?? "of the gate"}, or run the gate again`,
    );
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
  // The tag would publish HEAD and every commit under it, so HEAD must already be on main.
  const main = (await must(["git", "ls-remote", options.remote, "refs/heads/main"])).split("\t")[0];
  if (!main) {
    throw new Refusal(`${options.remote} has no main branch`);
  }
  const onMain = await runner(["git", "merge-base", "--is-ancestor", commit, main], { cwd });
  if (onMain.code !== 0) {
    throw new Refusal(
      `HEAD ${commit} is not on ${options.remote} main (${main}): merge and push it, then git fetch`,
    );
  }
  const prerelease = version.includes("-");

  // gh must be logged in with write access before anything public happens.
  const auth = await runner(["gh", "auth", "status"], { cwd });
  if (auth.code !== 0) {
    throw new Refusal(`gh is not logged in: ${(auth.stderr || auth.stdout).trim()}`);
  }
  const access = await runner(
    ["gh", "repo", "view", repository, "--json", "viewerPermission", "--jq", ".viewerPermission"],
    { cwd },
  );
  const permission = access.stdout.trim();
  if (access.code !== 0 || !["ADMIN", "MAINTAIN", "WRITE"].includes(permission)) {
    throw new Refusal(
      `the gh login cannot write to ${repository}: ${access.code === 0 ? `permission ${permission || "(none)"}` : access.stderr.trim()}`,
    );
  }

  const view = await runner(["gh", "release", "view", tag, "--json", "isDraft,url"], { cwd });
  if (view.code !== 0 && !/release not found/i.test(view.stderr)) {
    throw new Refusal(`gh release view ${tag} failed: ${view.stderr.trim()}`);
  }
  const parsedView: unknown = view.code === 0 ? JSON.parse(view.stdout) : undefined;
  const draft = parsedView === undefined ? undefined : { isDraft: isTrueAt(parsedView, "isDraft") };
  const isDraft = draft?.isDraft === true;

  const registryAccess = async () => {
    if (options.archive) {
      return undefined;
    }
    const registry = await registryCredential(context, must);
    cleanups.push(registry.logout);
    return registry;
  };

  if (options.publish) {
    if (!remoteTag) {
      throw new Refusal(
        `tag ${tag} is not on ${options.remote}: ${options.archive ? "the draft run may not have happened yet. Check the remote tag before retrying" : "run release:publish without --publish first"}`,
      );
    }
    if (draft === undefined) {
      throw new Refusal(`there is no release ${tag} to publish`);
    }
    const pushed = recordedDigest(records, version, commit);
    const missingDigest = () =>
      new Refusal(
        `no recorded digest for ${image}:${version} of ${commit} (${imagePath(records, version, commit)}): run release:publish${options.archive ? " --archive" : ""} without --publish first`,
      );
    if (options.archive && pushed === undefined) {
      throw missingDigest();
    }
    const registry = await registryAccess();
    const inspect = [
      "docker",
      "buildx",
      "imagetools",
      "inspect",
      `${image}:${version}`,
      "--format",
      "{{json .Manifest.Digest}}",
    ];
    const digest = registry ? await registry.run(inspect) : await runner(inspect, { cwd });
    if (digest.code !== 0) {
      if (options.archive) {
        const advice = /(?:not found|manifest unknown)\s*$/i.test(digest.stderr)
          ? "copy the recorded archive to GHCR before retrying"
          : "check network and registry access, then retry the read";
        throw new Refusal(
          `${image}:${version} cannot be read: ${advice} (${digest.stderr.trim()})`,
        );
      }
      throw new Refusal(
        `${image}:${version} cannot be read: run release:publish without --publish first (${digest.stderr.trim()})`,
      );
    }
    // :latest moves to the digest the draft run recorded and the lead verified, recorded beside the
    // gate record; if :<version> names anything else now, nothing is published (B181, B184).
    const verified = manifestDigest(digest.stdout);
    if (verified === undefined) {
      throw new Refusal(
        `${image}:${version} has no readable digest: imagetools printed ${JSON.stringify(digest.stdout.trim())}`,
      );
    }
    if (pushed === undefined) {
      throw missingDigest();
    }
    if (pushed !== verified) {
      if (options.archive) {
        throw new Refusal(
          `${image}:${version} is now ${verified}, expected ${pushed}. Check the recorded archive and its copy on GHCR before retrying.`,
        );
      }
      throw new Refusal(
        `${image}:${version} is now ${verified}, not ${pushed}, the image the draft run pushed and the lead verified: run release:publish without --publish again and verify the new image`,
      );
    }
    if (isDraft) {
      const flags = prerelease ? ["--prerelease"] : ["--latest"];
      await must(["gh", "release", "edit", tag, "--draft=false", ...flags]);
      log(
        `Published ${tag}: ${await must(["gh", "release", "view", tag, "--json", "url", "--jq", ".url"])}`,
      );
    } else {
      log(`${tag} is already published`);
    }
    // :latest moves only now, to the image the lead verified, and only while this release is
    // GitHub's latest (a resumed --publish of an older release leaves it alone).
    const latest = await must(["gh", "release", "view", "--json", "tagName", "--jq", ".tagName"]);
    if (!prerelease && latest === tag) {
      const move = [
        "docker",
        "buildx",
        "imagetools",
        "create",
        "--tag",
        `${image}:latest`,
        `${image}@${verified}`,
      ];
      if (!registry) {
        log(`Run on the registry host: ${move.join(" ")}`);
        return;
      }
      await registry.must(move);
      log(`image: ${image}:latest is now ${image}:${version} ${verified}`);
    } else {
      log(
        `image: ${image}:latest left as it was (${prerelease ? `${tag} is a prerelease` : `the latest release is ${latest}`})`,
      );
    }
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
  const work = prepareWorkDirectory(
    cwd,
    options.dir ?? join(context.home, "iglo-release-publish", `${tag}-${commit.slice(0, 12)}`),
  );
  const registry = await registryAccess();
  const source = join(work, "src");
  const out = join(work, "release");

  // Stage 1: build and package both executables from an export of HEAD, as the build job did.
  const stamp = join(out, ".commit");
  // The export is stage 4's build context, so the stage runs again when it is gone.
  const built =
    existsSync(join(source, "Dockerfile")) &&
    existsSync(stamp) &&
    readFileSync(stamp, "utf-8").trim() === commit &&
    (await runner(["sha256sum", "--check", "--strict", "--quiet", "SHA256SUMS"], { cwd: out }))
      .code === 0;
  if (built) {
    log(`build: ${out} already holds the packaged files of ${commit}`);
  } else {
    log(`build: exporting ${commit} to ${source}`);
    checkWorkDirectory(work, "cleanup");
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
    await must(["bun", "scripts/aot.ts", "arm64"], { cwd: source });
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
    // No tag for an arm64 executable or image that doesn't run (D148).
    await must(
      [
        "install",
        "-D",
        "-m",
        "0755",
        "dist/release-arm64/iglo.email-linux-arm64",
        "dist/docker/arm64/iglo.email",
      ],
      { cwd: source },
    );
    await must(["bun", "scripts/image-smoke.ts", "arm64", version, commit], { cwd: source });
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
  // Only :<version>; --publish moves :latest once the lead has verified this image.
  const name = `${image}:${version}`;
  const env = registry?.env ?? {};
  const archive = join(work, "image.tar");
  const metadata = join(work, "image-metadata.json");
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
        "--provenance=false",
        ...(options.archive
          ? ["--output", "type=oci,dest=../image.tar", "--metadata-file", metadata]
          : ["--push"]),
        "-t",
        name,
        "--build-arg",
        `VERSION=${version}`,
        "--build-arg",
        `REVISION=${commit}`,
        ".",
      ],
      { cwd: source, env },
    );
    if (options.archive) {
      const info: unknown = JSON.parse(readFileSync(metadata, "utf-8"));
      const digest = text(info, "containerimage.digest");
      const checksum = await must(["sha256sum", "image.tar"], { cwd: work });
      if (!/^sha256:[0-9a-f]{64}$/.test(digest) || !/^[0-9a-f]{64} {2}image\.tar$/.test(checksum)) {
        throw new Error("Missing or invalid image digest or archive checksum");
      }
      recordImage(records, version, commit, digest, checksum.slice(0, 64));
      log(`image: ${name} ${digest}`);
      log(`Archive ${archive}, verify on the registry host before copying to ${name}:
${checksum}`);
    } else {
      const printed = await must(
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
      const digest = manifestDigest(printed);
      if (digest === undefined) {
        throw new Error(`${name} has no readable digest: imagetools printed ${printed}`);
      }
      // The digest --publish requires before it publishes and moves :latest (B184).
      recordImage(records, version, commit, digest);
      log(`image: ${name} ${digest}`);
    }
  } finally {
    await runner(["docker", "buildx", "rm", builder], { cwd, env });
  }
  log(`draft: ${await must(["gh", "release", "view", tag, "--json", "url", "--jq", ".url"])}`);
  log(
    `Verify the draft (checksums, --version, an anonymous pull and run), then: bun run release:publish --publish${options.archive ? " --archive" : ""}`,
  );
}

type Registry = {
  /** DOCKER_CONFIG for the docker commands, when the credential lives in a private config. */
  env: Record<string, string>;
  run: (command: Array<string>) => Promise<RunResult>;
  must: (command: Array<string>) => Promise<string>;
  logout: () => Promise<void>;
};

/**
 * The GHCR credential, logged in to ghcr.io before anything public happens, so a credential that
 * does not work refuses the run while there is still no tag, release or image. A token (GHCR_TOKEN
 * or the gh token when it has write:packages) is logged in under a private DOCKER_CONFIG in the
 * work area's parent and logged out at the end; an existing docker credential is checked with a
 * non-interactive docker login.
 */
async function registryCredential(
  context: PublishContext,
  must: (command: Array<string>) => Promise<string>,
): Promise<Registry> {
  const found = await findCredential(context, must);
  const env = found.login ? { DOCKER_CONFIG: found.config } : {};
  const run = (command: Array<string>) => context.runner(command, { cwd: context.cwd, env });
  const login = found.login
    ? await context.runner(
        ["docker", "login", "ghcr.io", "-u", found.login.user, "--password-stdin"],
        { cwd: context.cwd, env, input: found.login.token },
      )
    : await run(["docker", "login", "ghcr.io"]);
  if (login.code !== 0) {
    throw new Refusal(
      `cannot log in to ghcr.io with ${found.source}: ${(login.stderr || login.stdout).trim()}`,
    );
  }
  return {
    env,
    run,
    must: async (command) => {
      const result = await run(command);
      if (result.code !== 0) {
        throw new Error(`${command.join(" ")} exited ${result.code}: ${result.stderr.trim()}`);
      }
      return result.stdout.trim();
    },
    logout: async () => {
      if (found.login) {
        await run(["docker", "logout", "ghcr.io"]);
      }
    },
  };
}

type Credential = { source: string; config: string; login?: { user: string; token: string } };

/** Which GHCR credential to use: GHCR_TOKEN, a docker credential, or a gh token that can push. */
async function findCredential(
  context: PublishContext,
  must: (command: Array<string>) => Promise<string>,
): Promise<Credential> {
  const config = join(context.home, "iglo-release-publish", "docker");
  const user = async () => must(["gh", "api", "/user", "--jq", ".login"]);
  const token = context.env.GHCR_TOKEN;
  if (token) {
    return { source: "GHCR_TOKEN", config, login: { user: await user(), token } };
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
      return { source: `the docker credential in ${dockerConfig}`, config };
    }
    const store = stringAt(parsed, "credsStore");
    if (store) {
      const listed = await context.runner([`docker-credential-${store}`, "list"], {
        cwd: context.cwd,
      });
      if (listed.code === 0 && listed.stdout.includes("ghcr.io")) {
        return { source: `the docker credential store ${store}`, config };
      }
    }
  }
  const headers = await context.runner(["gh", "api", "-i", "/user"], { cwd: context.cwd });
  const scopes = /^x-oauth-scopes:\s*(.*)$/im.exec(headers.stdout)?.[1] ?? "";
  if (scopes.split(",").some((scope) => scope.trim() === "write:packages")) {
    return {
      source: "the gh token",
      config,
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
