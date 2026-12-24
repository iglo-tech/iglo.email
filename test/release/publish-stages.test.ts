// release:publish's stages and its checks before anything public (D204): only :<version> is
// pushed until --publish moves :latest, and only to the digest the draft run pushed (B184), credentials are checked before the tag is pushed, the
// record's Bun must be the running Bun, HEAD must be on the remote's main, and stage 1 runs again
// when its export is gone. Real git against a local bare remote; gh, docker, bun and bash are
// answered by the injected runner, so nothing builds and nothing touches the network.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publish, spawnRunner } from "@/../scripts/release-publish";
import type { RunResult, Runner } from "@/../scripts/release-publish";
import { recordDirectory, writeRecord } from "@/../scripts/release-record";
import { checkout, passingRecord } from "@/test/release/git-fixture";
import type { Checkout } from "@/test/release/git-fixture";

const image = "ghcr.io/iglo-tech/iglo.email";
// The digest the image of the version has when --publish reads it.
const verified = `sha256:${"ab".repeat(32)}`;

let repo: Checkout;
let calls: Array<Array<string>>;
let lines: Array<string>;
/** Answers for stubbed commands, matched by the start of the command line. */
let answers: Array<[string, RunResult]>;
/** Whether the draft exists, as `gh release view <tag>` reports it. */
let draft: "none" | "draft" | "published";
let commit: string;

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): RunResult => ({ code: 1, stdout: "", stderr });

beforeEach(async () => {
  repo = await checkout();
  calls = [];
  lines = [];
  answers = [];
  draft = "none";
  commit = await repo.commitVersion("1.0.0");
  const tree = (await repo.git("rev-parse", "HEAD^{tree}")).stdout.trim();
  writeRecord(recordDirectory(repo.work), passingRecord(tree, "1.0.0", commit));
  expect((await repo.git("push", "-q", "origin", "main")).code).toBe(0);
  writeFileSync(join(repo.root, "notes.md"), "Notes\n");
});

afterEach(async () => {
  await repo.cleanup();
});

function answer(command: Array<string>): RunResult {
  const line = command.join(" ");
  const set = answers.find(([prefix]) => line.startsWith(prefix));
  if (set) {
    return set[1];
  }
  if (line.startsWith("gh release view v1.0.0 --json isDraft")) {
    return draft === "none"
      ? fail("release not found")
      : ok(JSON.stringify({ isDraft: draft === "draft", url: "https://example.invalid/r" }));
  }
  if (line.startsWith("gh release create")) {
    draft = "draft";
  }
  if (line.startsWith("gh release edit v1.0.0 --draft=false")) {
    draft = "published";
  }
  const fixed: Array<[string, string]> = [
    ["gh repo view", "WRITE"],
    ["gh api /user --jq .login", "releaser"],
    ["gh release view --json tagName", "v1.0.0"],
    ["gh release view", "https://example.invalid/r"],
    ["docker buildx imagetools inspect", JSON.stringify(verified)],
  ];
  return ok(fixed.find(([prefix]) => line.startsWith(prefix))?.[1] ?? "");
}

/** Only git runs for real in the fixture; the rest is answered. */
const runner: Runner = async (command, options = {}) => {
  calls.push(command);
  if (command[0] === "git") {
    return spawnRunner(command, { ...options, env: { ...repo.env, ...options.env } });
  }
  // The merge step writes the packaged files; the stamp goes next to them.
  if (command[0] === "bash" && command[3] === "merge" && command[4]) {
    mkdirSync(command[4], { recursive: true });
  }
  if (command.includes("--metadata-file")) {
    const path = command[command.indexOf("--metadata-file") + 1]!;
    writeFileSync(path, JSON.stringify({ "containerimage.digest": verified }));
  }
  return answer(command);
};

async function run(
  args: Array<string>,
  env: Record<string, string> = { GHCR_TOKEN: "t" },
  execute: Runner = runner,
) {
  const code = await publish([...args, "--remote", repo.remote], {
    cwd: repo.work,
    runner: execute,
    log: (line) => lines.push(line),
    env,
    home: repo.root,
  });
  return { code, output: lines.join("\n") };
}

const index = (prefix: string) =>
  calls.findIndex((command) => command.join(" ").startsWith(prefix));
const ran = (prefix: string) => index(prefix) !== -1;

async function remoteTags(): Promise<string> {
  return (await repo.git("ls-remote", "--tags", repo.remote)).stdout;
}

/** Nothing public and no tag: the run stopped at a check. */
async function expectNothingPublic() {
  expect({
    tag: ran("git tag"),
    push: ran("git push"),
    release: ran("gh release create") || ran("gh release edit") || ran("gh release upload"),
    image: ran("docker buildx build") || ran("docker buildx imagetools create"),
    build: ran("bun"),
  }).toEqual({ tag: false, push: false, release: false, image: false, build: false });
  expect((await repo.git("tag", "--list")).stdout).toBe("");
  expect(await remoteTags()).toBe("");
}

test("the release pushes only :<version>; --publish moves :latest after publishing", async () => {
  const drafted = await run(["--notes", join(repo.root, "notes.md")]);
  expect(drafted.output).not.toContain("failed");
  expect(drafted.code).toBe(0);
  const build = calls.find((command) => command.join(" ").startsWith("docker buildx build"));
  expect(build).toContain("--provenance=false");
  expect(build?.filter((_, at) => build[at - 1] === "-t")).toEqual([`${image}:1.0.0`]);
  expect(calls.flat().some((part) => part.endsWith(":latest"))).toBe(false);
  expect(await remoteTags()).toContain("refs/tags/v1.0.0");

  calls = [];
  const published = await run(["--publish"]);
  expect(published.code).toBe(0);
  const edit = index("gh release edit v1.0.0 --draft=false --latest");
  // :latest is the digest read and verified, not whatever :1.0.0 names when it moves.
  const latest = index(
    `docker buildx imagetools create --tag ${image}:latest ${image}@${verified}`,
  );
  expect({ edit: edit !== -1, latest: latest !== -1 }).toEqual({ edit: true, latest: true });
  expect(edit).toBeLessThan(latest);
});

test("--publish refuses, publishing nothing, when :<version> was pushed again after the draft run", async () => {
  const drafted = await run(["--notes", join(repo.root, "notes.md")]);
  expect(drafted.code).toBe(0);
  expect(drafted.output).toContain(`image: ${image}:1.0.0 ${verified}`);

  // Someone pushed :1.0.0 again; the lead verified the image the draft run pushed.
  const other = `sha256:${"cd".repeat(32)}`;
  answers.push(["docker buildx imagetools inspect", ok(JSON.stringify(other))]);
  calls = [];
  const published = await run(["--publish"]);
  expect(published.code).toBe(1);
  expect(published.output).toContain(
    `refused: ${image}:1.0.0 is now ${other}, not ${verified}, the image the draft run pushed`,
  );
  expect({
    edit: ran("gh release edit"),
    latest: ran("docker buildx imagetools create"),
    draft,
  }).toEqual({ edit: false, latest: false, draft: "draft" });
});

test("--publish refuses when no draft run recorded the image it pushed", async () => {
  expect((await repo.git("tag", "-a", "v1.0.0", "-m", "1.0.0")).code).toBe(0);
  expect((await repo.git("push", "-q", "origin", "refs/tags/v1.0.0")).code).toBe(0);
  draft = "draft";
  const result = await run(["--publish"]);
  expect(result.code).toBe(1);
  expect(result.output).toContain(`refused: no recorded digest for ${image}:1.0.0 of ${commit}`);
  lines = [];
  answers.push(["docker buildx imagetools inspect", fail("not found")]);
  const missing = await run(["--archive", "--publish"], {});
  expect(missing.code).toBe(1);
  expect(missing.output).toContain("no recorded digest");
  expect(missing.output).toContain("release:publish --archive without --publish first");
  expect({ edit: ran("gh release edit"), latest: ran("docker buildx imagetools create") }).toEqual({
    edit: false,
    latest: false,
  });
});

test("--publish of a prerelease leaves :latest alone", async () => {
  commit = await repo.commitVersion("1.1.0-rc.1");
  const tree = (await repo.git("rev-parse", "HEAD^{tree}")).stdout.trim();
  writeRecord(recordDirectory(repo.work), passingRecord(tree, "1.1.0-rc.1", commit));
  expect((await repo.git("push", "-q", "origin", "main")).code).toBe(0);
  expect((await repo.git("tag", "-a", "v1.1.0-rc.1", "-m", "rc")).code).toBe(0);
  expect((await repo.git("push", "-q", "origin", "refs/tags/v1.1.0-rc.1")).code).toBe(0);
  answers.push([
    "gh release view v1.1.0-rc.1 --json isDraft",
    ok(JSON.stringify({ isDraft: true, url: "u" })),
  ]);
  // The draft run (resumed here, the tag and draft already exist) records the image it pushed.
  expect((await run([])).code).toBe(0);
  calls = [];
  const result = await run(["--publish"]);
  expect(result.code).toBe(0);
  expect(ran("gh release edit v1.1.0-rc.1 --draft=false --prerelease")).toBe(true);
  lines = [];
  answers.push(["gh release view --json tagName", ok("v1.1.0-rc.1")]);
  const archived = await run(["--publish", "--archive"], {});
  expect(archived.code).toBe(0);
  expect(archived.output).not.toContain("docker buildx imagetools create");
  expect(ran("docker buildx imagetools create")).toBe(false);
});

test("--publish refuses while the image of the version cannot be read", async () => {
  expect((await repo.git("tag", "-a", "v1.0.0", "-m", "1.0.0")).code).toBe(0);
  expect((await repo.git("push", "-q", "origin", "refs/tags/v1.0.0")).code).toBe(0);
  draft = "draft";
  answers.push(["docker buildx imagetools inspect", fail("not found")]);
  const result = await run(["--publish"]);
  expect(result.code).toBe(1);
  expect(result.output).toContain(`refused: ${image}:1.0.0 cannot be read`);
  expect(ran("gh release edit")).toBe(false);
});

test("--publish refuses an image whose digest it cannot read, before publishing", async () => {
  expect((await repo.git("tag", "-a", "v1.0.0", "-m", "1.0.0")).code).toBe(0);
  expect((await repo.git("push", "-q", "origin", "refs/tags/v1.0.0")).code).toBe(0);
  draft = "draft";
  answers.push(["docker buildx imagetools inspect", ok("")]);
  const result = await run(["--publish"]);
  expect(result.code).toBe(1);
  expect(result.output).toContain(`refused: ${image}:1.0.0 has no readable digest`);
  expect({ edit: ran("gh release edit"), latest: ran("docker buildx imagetools create") }).toEqual({
    edit: false,
    latest: false,
  });
});

for (const [name, stub, message] of [
  ["gh is not logged in", ["gh auth status", fail("not logged in")], "gh is not logged in"],
  [
    "the gh login cannot write to the repository",
    ["gh repo view", ok("READ")],
    "the gh login cannot write to iglo-tech/iglo.email: permission READ",
  ],
  [
    "gh cannot reach the releases",
    ["gh release view v1.0.0", fail("HTTP 502: Bad Gateway")],
    "gh release view v1.0.0 failed: HTTP 502",
  ],
  [
    "the GHCR credential cannot log in",
    ["docker login", fail("denied: unauthorized")],
    "cannot log in to ghcr.io with GHCR_TOKEN: denied",
  ],
] as const) {
  test(`refuses before the tag when ${name}`, async () => {
    answers.push([stub[0], stub[1]]);
    const result = await run(["--notes", join(repo.root, "notes.md")]);
    expect(result.code).toBe(1);
    expect(result.output).toContain(`release:publish refused: ${message}`);
    await expectNothingPublic();
  });
}

test("refuses before the tag when there is no GHCR credential at all", async () => {
  answers.push(["gh api -i /user", ok("HTTP/2.0 200 OK\nX-Oauth-Scopes: gist, read:org, repo\n")]);
  const result = await run(["--notes", join(repo.root, "notes.md")], {});
  expect(result.code).toBe(1);
  expect(result.output).toContain(
    "release:publish refused: no GHCR credential that can push ghcr.io/iglo-tech/iglo.email: set GHCR_TOKEN",
  );
  expect(result.output).toContain("scopes are: gist, read:org, repo");
  await expectNothingPublic();
});

test("refuses when the record was made with another Bun", async () => {
  const tree = (await repo.git("rev-parse", "HEAD^{tree}")).stdout.trim();
  const record = passingRecord(tree, "1.0.0", commit);
  writeRecord(recordDirectory(repo.work), { ...record, host: { ...record.host, bun: "0.0.1" } });
  const result = await run(["--notes", join(repo.root, "notes.md")]);
  expect(result.code).toBe(1);
  expect(result.output).toContain(
    `refused: the release gate ran with Bun 0.0.1, but this is Bun ${Bun.version}`,
  );
  await expectNothingPublic();
});

test("refuses when HEAD is not on the remote's main", async () => {
  commit = await repo.commitVersion("1.0.0");
  const tree = (await repo.git("rev-parse", "HEAD^{tree}")).stdout.trim();
  writeRecord(recordDirectory(repo.work), passingRecord(tree, "1.0.0", commit));
  const result = await run(["--notes", join(repo.root, "notes.md")]);
  expect(result.code).toBe(1);
  expect(result.output).toContain(`refused: HEAD ${commit} is not on ${repo.remote} main`);
  await expectNothingPublic();
});

test("an archive draft records both hashes without registry access and delegates latest only after verification", async () => {
  const sha = "cd".repeat(32);
  answers.push(["sha256sum image.tar", ok(`${sha}  image.tar\n`)]);
  const drafted = await run(["--archive", "--notes", join(repo.root, "notes.md")], {});
  expect(drafted.code).toBe(0);
  expect(drafted.output).toContain(`${sha}  image.tar`);
  const build = calls[index("docker buildx build")]!;
  expect(build).toContain("type=oci,dest=../image.tar");
  expect(build).not.toContain("--push");
  expect(build).toContain("--provenance=false");
  expect(ran("docker login")).toBe(false);
  expect(ran("docker buildx imagetools")).toBe(false);
  expect(drafted.output).not.toContain(":latest");
  const path = join(recordDirectory(repo.work), "iglo-release", `image-v1.0.0-${commit}.json`);
  expect(JSON.parse(readFileSync(path, "utf-8"))).toMatchObject({
    digest: verified,
    archiveSha256: sha,
  });

  calls = [];
  answers.push(["docker buildx imagetools inspect", ok(JSON.stringify(`sha256:${sha}`))]);
  const refused = await run(["--publish", "--archive"], {});
  expect(refused.code).toBe(1);
  expect(refused.output).toContain(`is now sha256:${sha}`);
  expect(refused.output).not.toContain(":latest");
  expect(refused.output).not.toContain("without --publish");
  expect(ran("gh release edit")).toBe(false);
  expect(ran("docker buildx imagetools create")).toBe(false);

  answers.pop();
  lines = [];
  calls = [];
  const published = await run(["--publish", "--archive"], {});
  expect(published.code).toBe(0);
  expect(ran("docker login")).toBe(false);
  expect(ran("docker buildx imagetools inspect")).toBe(true);
  expect(index("gh release edit")).toBeGreaterThan(index("docker buildx imagetools inspect"));
  expect(ran("docker buildx imagetools create")).toBe(false);
  expect(published.output).toContain(
    `docker buildx imagetools create --tag ${image}:latest ${image}@${verified}`,
  );
});

for (const mode of [[], ["--archive"]]) {
  const name = mode.length ? "archive" : "direct";
  test(`${name} refuses unsafe work directories before cleanup`, async () => {
    const alias = join(repo.root, "alias");
    symlinkSync(repo.work, alias);
    mkdirSync(join(repo.work, "src"));
    mkdirSync(join(repo.work, "test"));
    writeFileSync(join(repo.work, "test", "keep"), "checkout");
    const other = join(repo.root, "other");
    mkdirSync(other);
    symlinkSync(join(repo.work, "src"), join(other, "link"));
    const foreign = join(repo.root, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "keep"), "foreign");
    const throughLink = "../other/link/../";
    for (const dir of [
      "",
      ".",
      repo.work,
      "..",
      repo.root,
      "/",
      alias,
      "test",
      foreign,
      throughLink,
    ]) {
      const result = await run([...mode, "--notes", join(repo.root, "notes.md"), "--dir", dir]);
      expect(result.code).toBe(1);
      expect(result.output).toContain("refused: --dir");
      if (dir === throughLink) {
        expect(result.output).toContain(`--dir ${repo.work} `);
      }
      expect(ran("rm")).toBe(false);
      expect(ran("docker login")).toBe(false);
      await expectNothingPublic();
      lines = [];
    }
  });

  test(`${name} resumes a marked directory and rebuilds only when its export is gone`, async () => {
    const work = join(repo.root, "work-area");
    mkdirSync(work);
    answers.push(["sha256sum image.tar", ok(`${"cd".repeat(32)}  image.tar\n`)]);
    const args = [...mode, "--notes", join(repo.root, "notes.md"), "--dir", work];
    expect((await run(args)).code).toBe(0);
    calls = [];
    lines = [];
    const rebuilt = await run(args);
    expect(rebuilt.code).toBe(0);
    expect(rebuilt.output).toContain(`build: exporting ${commit}`);
    expect(ran("bun install --frozen-lockfile")).toBe(true);
    mkdirSync(join(work, "src"));
    writeFileSync(join(work, "src", "Dockerfile"), "FROM scratch\n");
    writeFileSync(join(work, "release", "SHA256SUMS"), "");
    calls = [];
    lines = [];
    const resumed = await run(args);
    expect(resumed.code).toBe(0);
    expect(resumed.output).toContain("already holds the packaged files");
    expect(ran("rm")).toBe(false);
    expect(ran("bun install")).toBe(false);

    const copy = join(repo.root, "copied-work");
    cpSync(work, copy, { recursive: true });
    calls = [];
    lines = [];
    const copied = await run([...mode, "--dir", copy]);
    expect(copied.code).toBe(1);
    expect(copied.output).toContain("Choose a new or empty directory with --dir");
    expect(ran("rm")).toBe(false);
    expect(ran("gh release upload")).toBe(false);

    const marker = join(work, ".iglo-email-release-publish");
    const saved = join(repo.root, "saved-marker");
    renameSync(marker, saved);
    symlinkSync(saved, marker);
    calls = [];
    lines = [];
    const linked = await run([...mode, "--dir", work]);
    expect(linked.code).toBe(1);
    expect(linked.output).toContain("refused: --dir");
    expect(ran("rm")).toBe(false);
    expect(ran("gh release upload")).toBe(false);
  });

  test(`${name} rejects draft-only options at parse time`, async () => {
    for (const flag of ["--notes", "--dir"]) {
      const result = await run([...mode, "--publish", flag, "unused"]);
      expect(result.code).toBe(1);
      expect(result.output).toContain("refused: --publish cannot be combined");
      expect(calls).toEqual([]);
      lines = [];
    }
  });
}

test("archive publication distinguishes a missing image from registry and network errors", async () => {
  expect((await run(["--notes", join(repo.root, "notes.md")])).code).toBe(0);
  calls = [];
  for (const [error, advice] of [
    ["manifest unknown", "copy the recorded archive"],
    ["image: not found", "copy the recorded archive"],
    ["403 Forbidden", "retry the read"],
    ["connection refused", "retry the read"],
  ] as const) {
    lines = [];
    answers.push(["docker buildx imagetools inspect", fail(error)]);
    const result = await run(["--publish", "--archive"], {});
    expect(result.code).toBe(1);
    expect(result.output).toContain(advice);
    expect(result.output).not.toContain("without --publish");
    expect(ran("gh release edit")).toBe(false);
    answers.pop();
  }
});

test("no delegated latest command after a failed edit or on resuming an older release", async () => {
  expect((await run(["--notes", join(repo.root, "notes.md")])).code).toBe(0);
  calls = [];
  lines = [];
  answers.push(["gh release edit", fail("edit refused")]);
  const failed = await run(["--publish", "--archive"], {});
  expect(failed.code).toBe(1);
  expect(failed.output).toContain("edit refused");
  expect(failed.output).not.toContain("docker buildx imagetools create");
  answers.pop();
  draft = "published";
  lines = [];
  answers.push(["gh release view --json tagName", ok("v1.0.1")]);
  const older = await run(["--publish", "--archive"], {});
  expect(older.code).toBe(0);
  expect(older.output).toContain("latest release is v1.0.1");
  expect(older.output).not.toContain("docker buildx imagetools create");
  expect(ran("docker buildx imagetools create")).toBe(false);
});

test("archive publication explains a missing remote tag before attempting registry access", async () => {
  const result = await run(["--publish", "--archive"], {});
  expect(result.code).toBe(1);
  expect(result.output).toContain("the draft run may not have happened yet");
  expect(ran("docker")).toBe(false);
  await expectNothingPublic();
});

test("a replacement work directory survives a swap during registry login", async () => {
  const work = join(repo.root, "work-area");
  const replacement = join(repo.root, "replacement");
  mkdirSync(join(replacement, "src"), { recursive: true });
  writeFileSync(join(replacement, "src", "keep"), "original");
  const result = await run(
    ["--notes", join(repo.root, "notes.md"), "--dir", work],
    { GHCR_TOKEN: "t" },
    async (command, options) => {
      if (command[0] === "docker" && command[1] === "login") {
        renameSync(work, join(repo.root, "previous"));
        renameSync(replacement, work);
      }
      return runner(command, options);
    },
  );
  expect(ran("docker login")).toBe(true);
  expect(result.code).toBe(1);
  expect(result.output).toContain("refused: --dir");
  expect(ran("rm")).toBe(false);
  expect(readFileSync(join(work, "src", "keep"), "utf-8")).toBe("original");
  await expectNothingPublic();
});
