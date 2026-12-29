// `backup` through the compiled executable: where a backup's output goes, the folders it creates,
// and what it refuses on the way. Split from backup.test.ts (D205) so two workers share the cases;
// the setup is the same.
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { Database } from "bun:sqlite";
import { ascending } from "@/test/order";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createBackup } from "@/backup/snapshot";
import { createRealClock } from "@/clock";
import { productionMigrations } from "@/db/migrations";
import {
  apiClient,
  buildExecutable,
  provisionAuthorization,
  removeDirectory,
  runBackup,
  startServer,
  temporaryDirectory,
  uploadFile,
} from "@/test/backup/fixture";
import type { Server } from "@/test/backup/fixture";
import { registerProjects } from "@/test/projects/fixture";
import { asBody } from "@/test/read-body";

const version = productionMigrations.length;
let executable = "";
let build = "";
let base = "";
let dataDir = "";
/** B138b layout: the primary project's directory, which backup and restore act on. */
const project = () => join(dataDir, "projects", "main");
/** B144a layout: a whole backup holds the primary project at projects/main/. */
const inBackup = (backup: string) => join(backup, "projects", "main");
let authorization = "";
let server: Server | undefined;

beforeAll(async () => {
  build = temporaryDirectory();
  executable = await buildExecutable(build);
});
afterAll(() => removeDirectory(build));
afterEach(async () => {
  await server?.stop();
  server = undefined;
  if (base) {
    removeDirectory(base);
  }
  base = "";
});

/** A running server with a fresh data directory, and an API client for it. */
async function live() {
  base = temporaryDirectory();
  dataDir = join(base, "data");
  mkdirSync(join(project(), "uploads"), { recursive: true });
  registerLegacyPrimary(dataDir);
  server = await startServer(executable, dataDir);
  authorization = await provisionAuthorization(server.origin);
  return apiClient(server.origin, authorization);
}
const stopped = async () => {
  await server!.stop();
  server = undefined;
};
const names = (directory: string) => readdirSync(directory).sort(ascending);

test("nothing is created for a directory without a database or a bad command line", async () => {
  base = temporaryDirectory();
  dataDir = join(base, "data");
  mkdirSync(join(project(), "uploads"), { recursive: true });
  const empty = join(base, "empty");
  const result = await runBackup(executable, ["--data-dir", empty]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("No database");
  expect(existsSync(empty)).toBe(false);
  expect((await runBackup(executable, ["--unknown"])).exitCode).toBe(1);
  expect((await runBackup(executable, ["--output"])).exitCode).toBe(1);
  expect((await runBackup(executable, ["--verify", "x", "--force"])).exitCode).toBe(1);
  const help = await runBackup(executable, ["--help"]);
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toContain("iglo.email backup --verify");
});

test("on an empty, freshly started data directory, backup --output creates missing parent directories", async () => {
  base = temporaryDirectory();
  dataDir = join(base, "data");
  registerLegacyPrimary(dataDir);
  server = await startServer(executable, dataDir);
  const monday = join(dataDir, "backups", "monday");
  const backup = await runBackup(executable, ["--data-dir", dataDir, "--output", monday]);
  expect(backup.exitCode).toBe(0);
  expect(backup.stderr).toBe("");
  expect(statSync(join(dataDir, "backups")).mode & 0o777).toBe(0o700);
  expect(statSync(monday).mode & 0o777).toBe(0o700);
  expect(statSync(join(inBackup(monday), "iglo-email.db")).mode & 0o777).toBe(0o600);
  const verified = await runBackup(executable, ["--verify", monday]);
  expect(verified.exitCode).toBe(0);
  expect(verified.stdout).toContain("Integrity: ok");
  await stopped();
});

test("a backup refused for no schema creates none of the folders its output would need", async () => {
  base = temporaryDirectory();
  dataDir = join(base, "data");
  // B138b layout: an instance whose primary project has an empty database.
  registerProjects(dataDir, [{ slug: "main", name: "Main", hostname: "127.0.0.1", primary: true }]);
  mkdirSync(project(), { recursive: true });
  new Database(join(project(), "iglo-email.db")).close();
  const result = await runBackup(executable, [
    "--data-dir",
    dataDir,
    "--output",
    join(base, "a", "b", "c", "out"),
  ]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("has no schema yet");
  expect(existsSync(join(base, "a"))).toBe(false);
});

test("a backup refused for an output inside the uploads creates none of the folders it needs", async () => {
  await live();
  const result = await runBackup(executable, [
    "--data-dir",
    dataDir,
    "--output",
    join(project(), "uploads", "a", "b", "c", "out"),
  ]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("is inside the upload directory");
  expect(existsSync(join(project(), "uploads", "a"))).toBe(false);
});

test("a backup refused for too little space creates none of the folders its output would need", async () => {
  await live();
  expect(() =>
    createBackup({
      dataDir,
      output: join(base, "x", "y", "z", "backup"),
      clock: createRealClock(),
      supportedVersion: version,
      available: () => 1024,
      warn() {},
    }),
  ).toThrow("A backup needs about");
  expect(existsSync(join(base, "x"))).toBe(false);
});

test("a refusal keeps the folders that already existed, and what is in them", async () => {
  await live();
  const taken = join(base, "taken");
  mkdirSync(taken);
  writeFileSync(join(taken, "keep.txt"), "kept");
  const exists = await runBackup(executable, ["--data-dir", dataDir, "--output", taken]);
  expect(exists.exitCode).toBe(1);
  expect(exists.stderr).toContain("already exists");
  expect(readFileSync(join(taken, "keep.txt"), "utf-8")).toBe("kept");

  const kept = join(project(), "uploads", "kept");
  mkdirSync(kept);
  writeFileSync(join(kept, "keep.txt"), "kept too");
  const inside = await runBackup(executable, [
    "--data-dir",
    dataDir,
    "--output",
    join(kept, "new", "out"),
  ]);
  expect(inside.exitCode).toBe(1);
  expect(inside.stderr).toContain("is inside the upload directory");
  expect(names(kept)).toEqual(["keep.txt"]);
  expect(readFileSync(join(kept, "keep.txt"), "utf-8")).toBe("kept too");
});

test("a parent that is a regular file is named as a file, not reported as a raw ENOTDIR", async () => {
  await live();
  writeFileSync(join(base, "afile"), "not a folder");
  const result = await runBackup(executable, [
    "--data-dir",
    dataDir,
    "--output",
    join(base, "afile", "out"),
  ]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(`${join(base, "afile")} is a file, not a folder`);
  expect(result.stderr).not.toContain("ENOTDIR");
  expect(readFileSync(join(base, "afile"), "utf-8")).toBe("not a folder");
});

test("a parent through a broken symlink is named as one, not reported as a raw ENOENT", async () => {
  await live();
  symlinkSync(join(base, "nowhere"), join(base, "dangling"));
  const result = await runBackup(executable, [
    "--data-dir",
    dataDir,
    "--output",
    join(base, "dangling", "out"),
  ]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(`${join(base, "dangling")} is a symlink to a missing target`);
  expect(result.stderr).not.toContain("ENOENT");
  expect(existsSync(join(base, "nowhere"))).toBe(false);
});

test("a parent that is a symlink through a file is named as one, not reported as a raw ENOTDIR", async () => {
  await live();
  writeFileSync(join(base, "afile"), "not a folder");
  symlinkSync(join(base, "afile", "below"), join(base, "viafile"));
  const result = await runBackup(executable, [
    "--data-dir",
    dataDir,
    "--output",
    join(base, "viafile", "out"),
  ]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    `${join(base, "viafile")} is a symlink to a path below a file, not a folder`,
  );
  expect(result.stderr).not.toContain("ENOTDIR");
  expect(names(base)).toEqual(["afile", "data", "viafile"]);
});

test("a parent that is a symlink loop is named as one, not reported as a raw ELOOP", async () => {
  await live();
  symlinkSync("loop", join(base, "loop"));
  const result = await runBackup(executable, [
    "--data-dir",
    dataDir,
    "--output",
    join(base, "loop", "out"),
  ]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(`${join(base, "loop")} is a symlink loop`);
  expect(result.stderr).not.toContain("ELOOP");
  expect(names(base)).toEqual(["data", "loop"]);
});

test("a symlink planted in a folder the backup is about to create is refused, not followed", async () => {
  await live();
  const uploads = join(project(), "uploads");
  const before = names(uploads);
  // The hook runs after the checks and before the folders are made: the race the checks cannot see.
  const planted = () => {
    symlinkSync(uploads, join(base, "a"));
    return Number.MAX_SAFE_INTEGER;
  };
  expect(() =>
    createBackup({
      dataDir,
      output: join(base, "a", "b", "out"),
      clock: createRealClock(),
      supportedVersion: version,
      available: planted,
      warn() {},
    }),
  ).toThrow(`${join(base, "a")} changed meanwhile`);
  expect(names(uploads)).toEqual(before);
  expect(existsSync(join(uploads, "b"))).toBe(false);
  expect(names(base)).toEqual(["a", "data"]);
});

test("a symlink planted above the data directory is refused, and --force never replaces the live data", async () => {
  await live();
  const before = names(dataDir);
  const size = statSync(join(project(), "iglo-email.db")).size;
  // The hook plants `a` as an alias of the parent, so `a/data` would be the live data directory.
  const planted = () => {
    symlinkSync(base, join(base, "a"));
    return Number.MAX_SAFE_INTEGER;
  };
  expect(() =>
    createBackup({
      dataDir,
      output: join(base, "a", "data"),
      force: true,
      clock: createRealClock(),
      supportedVersion: version,
      available: planted,
      warn() {},
    }),
  ).toThrow(`${join(base, "a")} changed meanwhile`);
  expect(names(dataDir)).toEqual(before);
  expect(statSync(join(project(), "iglo-email.db")).size).toBe(size);
  expect(names(base)).toEqual(["a", "data"]);
});

test("an existing parent swapped for a symlink during the checks is refused, not followed", async () => {
  await live();
  const uploads = join(project(), "uploads");
  const before = names(uploads);
  mkdirSync(join(base, "x"));
  // `x` existed when it was checked. The hook runs after the checks and before the folders are made.
  const swapped = () => {
    renameSync(join(base, "x"), join(base, "x-moved"));
    symlinkSync(uploads, join(base, "x"));
    return Number.MAX_SAFE_INTEGER;
  };
  expect(() =>
    createBackup({
      dataDir,
      output: join(base, "x", "a", "out"),
      clock: createRealClock(),
      supportedVersion: version,
      available: swapped,
      warn() {},
    }),
  ).toThrow(`${join(base, "x", "a")} changed meanwhile: it no longer resolves to`);
  expect(names(uploads)).toEqual(before);
  expect(names(join(base, "x-moved"))).toEqual([]);
});

test("--force to a path whose existing parent is swapped for an alias of the base is refused, and the live data is intact", async () => {
  await live();
  const before = names(dataDir);
  const size = statSync(join(project(), "iglo-email.db")).size;
  mkdirSync(join(base, "x"));
  const swapped = () => {
    renameSync(join(base, "x"), join(base, "x-moved"));
    symlinkSync(base, join(base, "x"));
    return Number.MAX_SAFE_INTEGER;
  };
  expect(() =>
    createBackup({
      dataDir,
      output: join(base, "x", "data"),
      force: true,
      clock: createRealClock(),
      supportedVersion: version,
      available: swapped,
      warn() {},
    }),
  ).toThrow(`${join(base, "x")} changed meanwhile: it no longer resolves to`);
  expect(names(dataDir)).toEqual(before);
  expect(statSync(join(project(), "iglo-email.db")).size).toBe(size);
  expect(names(base)).toEqual(["data", "x", "x-moved"]);
  expect(names(join(base, "x-moved"))).toEqual([]);
});

test("--force refuses to move the live data directory aside, even when the output came to name it", async () => {
  await live();
  // B138b layout: the live directory that holds the database is the primary project's.
  const before = names(project());
  const size = statSync(join(project(), "iglo-email.db")).size;
  const output = join(base, "x", "data");
  mkdirSync(join(base, "x"));
  // After the checks, the live data directory is moved to the path the output names. The output is
  // then the live directory itself: it holds a database, so `replaceable` would accept it, and a
  // replacement without the identity check would move it aside and delete it.
  const moved = () => renameSync(project(), output);
  expect(() =>
    createBackup({
      dataDir,
      output,
      force: true,
      clock: createRealClock(),
      supportedVersion: version,
      beforePublish: moved,
      warn() {},
    }),
  ).toThrow(`${output} is the live data directory; not replacing it`);
  expect(names(output)).toEqual(before);
  expect(statSync(join(output, "iglo-email.db")).size).toBe(size);
  expect(names(base)).toEqual(["data", "x"]);
  expect(names(join(base, "x"))).toEqual(["data"]);
});

test("a successful backup into new nested folders creates each one 0700", async () => {
  await live();
  const output = join(base, "n1", "n2", "n3", "out");
  const backup = await runBackup(executable, ["--data-dir", dataDir, "--output", output]);
  expect(backup.exitCode).toBe(0);
  expect(backup.stderr).toBe("");
  for (const folder of [
    join(base, "n1"),
    join(base, "n1", "n2"),
    join(base, "n1", "n2", "n3"),
    output,
  ]) {
    expect(statSync(folder).mode & 0o777).toBe(0o700);
  }
  expect(statSync(join(inBackup(output), "iglo-email.db")).mode & 0o777).toBe(0o600);
  const verified = await runBackup(executable, ["--verify", output]);
  expect(verified.exitCode).toBe(0);
  expect(verified.stdout).toContain("Integrity: ok");
});

test("a failure after folders were created removes exactly those, and keeps what existed", async () => {
  const client = await live();
  await uploadFile(client, "unreadable.txt", "bytes");
  chmodSync(join(project(), "uploads", "unreadable.txt"), 0o000);
  const kept = join(base, "keep");
  mkdirSync(kept);
  writeFileSync(join(kept, "keep.txt"), "kept");
  const result = await runBackup(executable, [
    "--data-dir",
    dataDir,
    "--output",
    join(kept, "f2", "out"),
  ]);
  chmodSync(join(project(), "uploads", "unreadable.txt"), 0o644);
  expect(result.exitCode).toBe(1);
  expect(names(kept)).toEqual(["keep.txt"]);
  expect(readFileSync(join(kept, "keep.txt"), "utf-8")).toBe("kept");
});

const PARTIAL_PREFIX = ".iglo-email-backup-partial-";
const REPLACED_PREFIX = ".iglo-email-backup-replaced-";
const entriesStarting = (directory: string, prefix: string) =>
  readdirSync(directory).filter((name) => name.startsWith(prefix));

/** The message of a refusal. The test fails if the call does not refuse. */
function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return asBody<Error>(error).message;
  }
  throw new Error("the call did not refuse");
}

test("a parent renamed away after the partial exists is refused as changed meanwhile, and the partial is named", async () => {
  await live();
  const parent = join(base, "x", "a");
  mkdirSync(join(base, "x"), { recursive: true });
  const warnings: Array<string> = [];
  // The parent moves once the partial backup is made, so the partial is no longer where it was made.
  const message = refusal(() =>
    createBackup({
      dataDir,
      output: join(parent, "out"),
      clock: createRealClock(),
      supportedVersion: version,
      beforePublish: () => renameSync(join(base, "x"), join(base, "x-moved")),
      warn: (message) => warnings.push(message),
    }),
  );
  expect(message).toContain("changed meanwhile");
  expect(message).not.toContain("ENOENT");
  const [partial] = entriesStarting(join(base, "x-moved", "a"), PARTIAL_PREFIX);
  expect(partial).toBeDefined();
  expect(existsSync(join(inBackup(join(base, "x-moved", "a", partial!)), "iglo-email.db"))).toBe(
    true,
  );
  expect(warnings.join("\n")).toContain(join(parent, partial!));
  expect(names(base)).toEqual(["data", "x-moved"]);
});

test("two backups into one parent that the first one made both succeed", async () => {
  await live();
  const shared = join(base, "shared");
  const secondWarnings: Array<string> = [];
  const firstWarnings: Array<string> = [];
  let nested = false;
  // The first backup's clock is read once its partial is in the new parent. The second backup then
  // finds that parent with the first one's partial in it, and writes its own backup beside it.
  const clock = {
    ...createRealClock(),
    now() {
      if (!nested) {
        nested = true;
        createBackup({
          dataDir,
          output: join(shared, "b"),
          clock: createRealClock(),
          supportedVersion: version,
          warn: (message) => secondWarnings.push(message),
        });
      }
      return new Date();
    },
  };
  const first = createBackup({
    dataDir,
    output: join(shared, "a"),
    clock,
    supportedVersion: version,
    warn: (message) => firstWarnings.push(message),
  });
  // The result names the output by its real path: on macOS the temporary folder is under a link.
  expect(first.path).toBe(join(realpathSync(shared), "a"));
  expect(names(shared)).toEqual(["a", "b"]);
  expect((await runBackup(executable, ["--verify", join(shared, "a")])).exitCode).toBe(0);
  expect((await runBackup(executable, ["--verify", join(shared, "b")])).exitCode).toBe(0);
  expect(firstWarnings.join("\n")).not.toContain("could not be removed");
  expect(secondWarnings.join("\n")).not.toContain("could not be removed");
});

test("a parent that another backup creates after this one checked it is used, and both succeed", async () => {
  await live();
  const shared = join(base, "shared");
  const warnings: Array<string> = [];
  // The other backup runs inside this one's free-space check, so the parent appears after the check
  // that found it missing, and before this backup makes its folders.
  const otherBackup = () => {
    createBackup({
      dataDir,
      output: join(shared, "b"),
      clock: createRealClock(),
      supportedVersion: version,
      warn() {},
    });
    return Number.MAX_SAFE_INTEGER;
  };
  const first = createBackup({
    dataDir,
    output: join(shared, "a"),
    clock: createRealClock(),
    supportedVersion: version,
    available: otherBackup,
    warn: (message) => warnings.push(message),
  });
  // The result names the output by its real path: on macOS the temporary folder is under a link.
  expect(first.path).toBe(join(realpathSync(shared), "a"));
  expect(names(shared)).toEqual(["a", "b"]);
  expect(warnings).toEqual([]);
});

test("a folder another process starts using is kept, and no warning is given", async () => {
  await live();
  const parent = join(base, "new");
  const warnings: Array<string> = [];
  const message = refusal(() =>
    createBackup({
      dataDir,
      output: join(parent, "out"),
      clock: createRealClock(),
      supportedVersion: version,
      beforePublish() {
        writeFileSync(join(parent, "theirs.txt"), "theirs");
        throw new Error("stopped before publication");
      },
      warn: (message) => warnings.push(message),
    }),
  );
  expect(message).toBe("stopped before publication");
  expect(warnings).toEqual([]);
  expect(names(parent)).toEqual(["theirs.txt"]);
});

test("a forced backup whose replaced copy cannot be removed is published, warned about, and not cleaned up", async () => {
  await live();
  const output = join(base, "backup");
  const args = ["--data-dir", dataDir, "--output", output];
  expect((await runBackup(executable, args)).exitCode).toBe(0);
  // A file in the old backup's upload folder, which the folder's read-only mode keeps from being removed.
  writeFileSync(join(inBackup(output), "uploads", "held.txt"), "held");
  const restore = () => {
    for (const name of entriesStarting(base, REPLACED_PREFIX)) {
      chmodSync(join(inBackup(join(base, name)), "uploads"), 0o700);
    }
  };
  const warnings: Array<string> = [];
  try {
    const result = createBackup({
      dataDir,
      output,
      force: true,
      clock: createRealClock(),
      supportedVersion: version,
      beforePublish: () => chmodSync(join(inBackup(output), "uploads"), 0o500),
      warn: (message) => warnings.push(message),
    });
    expect(result.path).toBe(realpathSync(output));
    const [replaced] = entriesStarting(base, REPLACED_PREFIX);
    expect(replaced).toBeDefined();
    expect(warnings).toEqual([expect.stringContaining(join(base, replaced!))]);
    expect(warnings.join("\n")).not.toContain("kept");
    expect((await runBackup(executable, ["--verify", output])).exitCode).toBe(0);
  } finally {
    restore();
  }
});

test("a folder that took the name of one this backup made is left alone", async () => {
  await live();
  const made = join(base, "n");
  const warnings: Array<string> = [];
  // The folder this backup made is moved away with its partial, and an empty folder takes its name.
  const message = refusal(() =>
    createBackup({
      dataDir,
      output: join(made, "out"),
      clock: createRealClock(),
      supportedVersion: version,
      beforePublish() {
        renameSync(made, join(base, "n-moved"));
        mkdirSync(made);
      },
      warn: (message) => warnings.push(message),
    }),
  );
  expect(message).toContain("changed meanwhile");
  expect(message).not.toContain("ENOENT");
  expect(names(base)).toEqual(["data", "n", "n-moved"]);
  expect(names(made)).toEqual([]);
  const [partial] = entriesStarting(join(base, "n-moved"), PARTIAL_PREFIX);
  expect(warnings.join("\n")).toContain(join(made, partial!));
});

test("a failed sync of the folder after publication is an error, names the replaced backup, and keeps it", async () => {
  await live();
  const output = join(base, "backup");
  expect((await runBackup(executable, ["--data-dir", dataDir, "--output", output])).exitCode).toBe(
    0,
  );
  const warnings: Array<string> = [];
  let message = "";
  try {
    // Without read permission the folder cannot be opened for its sync, but the rename still works.
    message = refusal(() =>
      createBackup({
        dataDir,
        output,
        force: true,
        clock: createRealClock(),
        supportedVersion: version,
        beforePublish: () => chmodSync(base, 0o300),
        warn: (message) => warnings.push(message),
      }),
    );
  } finally {
    chmodSync(base, 0o700);
  }
  const [replaced] = entriesStarting(base, REPLACED_PREFIX);
  expect(replaced).toBeDefined();
  expect(message).toContain(`${output} is in place`);
  expect(message).toContain("may not survive a crash");
  expect(message).toContain(join(base, replaced!));
  expect(warnings).toEqual([]);
  expect((await runBackup(executable, ["--verify", output])).exitCode).toBe(0);
  expect((await runBackup(executable, ["--verify", join(base, replaced!)])).exitCode).toBe(0);
});

test("a parent renamed away during the copy is refused as changed meanwhile, and the partial is named", async () => {
  await live();
  mkdirSync(join(base, "x"));
  const warnings: Array<string> = [];
  // The clock is read once the partial's database file is in place, before the database is copied.
  const clock = {
    ...createRealClock(),
    now() {
      if (existsSync(join(base, "x"))) {
        renameSync(join(base, "x"), join(base, "x-moved"));
      }
      return new Date();
    },
  };
  const message = refusal(() =>
    createBackup({
      dataDir,
      output: join(base, "x", "a", "out"),
      clock,
      supportedVersion: version,
      warn: (message) => warnings.push(message),
    }),
  );
  expect(message).toContain("changed meanwhile");
  const [partial] = entriesStarting(join(base, "x-moved", "a"), PARTIAL_PREFIX);
  expect(partial).toBeDefined();
  expect(warnings.join("\n")).toContain(join(base, "x", "a", partial!));
});

test("an error while the partial is inspected keeps the original failure, and is not named as a change", async () => {
  await live();
  mkdirSync(join(base, "x"));
  const warnings: Array<string> = [];
  // Once the partial is in place, its parent loses search permission: the copy fails, and so does
  // the look at the partial that follows it.
  const clock = {
    ...createRealClock(),
    now() {
      chmodSync(join(base, "x"), 0o000);
      return new Date();
    },
  };
  let message = "";
  try {
    // Two folders are made (x/a and x/a/b), so cleanup has a second folder after the first fails.
    message = refusal(() =>
      createBackup({
        dataDir,
        output: join(base, "x", "a", "b", "out"),
        clock,
        supportedVersion: version,
        warn: (message) => warnings.push(message),
      }),
    );
  } finally {
    chmodSync(join(base, "x"), 0o700);
  }
  expect(message).not.toContain("changed meanwhile");
  expect(message).toContain("unable to open database");
  // Both made folders are named: removal continues past the first one that cannot be inspected.
  expect(warnings.join("\n")).toContain(
    `${join(base, "x", "a", "b")} was made by this backup and could not be removed: EACCES`,
  );
  expect(warnings.join("\n")).toContain(
    `${join(base, "x", "a")} was made by this backup and could not be removed: EACCES`,
  );
});
