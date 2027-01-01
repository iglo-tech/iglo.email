// B167 (D195, 14-projects section 12 "CLI"): `backup --verify` reads a bare instance.db, such as a
// pre-migration snapshot `backups/pre-migration/instance-…`, as instance.db: told by its schema,
// checked against the instance schema version and printed with the instance wording and no uploads
// line. A whole backup whose instance.db lacks its projects table is refused by name. On the
// compiled executable.
import { defaultFilterBrands } from "@/inbox/brands";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { openInstanceDatabase } from "@/projects/instance";
import {
  buildExecutable,
  removeDirectory,
  runBackup,
  temporaryDirectory,
} from "@/test/backup/fixture";

const INSTANCE_HOLD = "a restored instance sends nothing in any project until released";
const PROJECT_HOLD = "a restored server sends nothing until released";

let build = "";
let executable = "";
let base = "";

beforeAll(async () => {
  build = temporaryDirectory();
  executable = await buildExecutable(build);
});
afterAll(() => removeDirectory(build));
afterEach(() => {
  if (base) {
    removeDirectory(base);
  }
  base = "";
});

/** instance.db in `dataDir`, migrated to `version` of the instance schema. */
function instanceAt(dataDir: string, version: number): string {
  mkdirSync(dataDir, { recursive: true });
  const db = openDatabase(dataDir, "instance.db");
  try {
    runMigrations(db, dataDir, createRealClock(), instanceMigrations.slice(0, version));
  } finally {
    db.close();
  }
  return join(dataDir, "instance.db");
}

/** A whole backup, written by the executable, of a stopped data directory with project `main`. */
async function wholeBackup(): Promise<string> {
  const clock = createRealClock();
  const data = join(base, "data");
  const instance = openDatabase(data, "instance.db");
  try {
    runMigrations(instance, data, clock, instanceMigrations);
    instance.run(
      "INSERT INTO projects (slug, name, created_at, is_primary) VALUES ('main', 'main', ?, 1)",
      [clock.now().toISOString()],
    );
  } finally {
    instance.close();
  }
  const directory = join(data, "projects", "main");
  mkdirSync(join(directory, "uploads"), { recursive: true });
  const db = openDatabase(directory);
  try {
    runMigrations(db, directory, clock, productionMigrations);
  } finally {
    db.close();
  }
  const whole = join(base, "whole");
  const made = await runBackup(executable, ["--data-dir", data, "--output", whole]);
  expect(made.exitCode, made.stderr).toBe(0);
  return whole;
}

function setVersion(path: string, version: number): void {
  const db = new Database(path);
  try {
    db.run(`PRAGMA user_version = ${version}`);
  } finally {
    db.close();
  }
}

/** Replaces a database with an empty one, at the given version and with no table. */
function replaceDatabase(path: string, version: number): void {
  rmSync(path);
  const db = new Database(path, { create: true });
  try {
    db.run(`PRAGMA user_version = ${version}`);
  } finally {
    db.close();
  }
}

test("this executable's instance schema is version 18, which the cases below are written for", () => {
  expect(instanceMigrations.length).toBe(18);
});

test("instance migration 18 adds domains to brands still as seeded, and leaves edited ones", () => {
  base = temporaryDirectory();
  const data = join(base, "data");
  instanceAt(data, 17);
  const own = { name: "Fjord Bank", domains: ["fjord.example"] };
  const edited = { name: "Microsoft", domains: ["microsoft.com"] };
  const before = openDatabase(data, "instance.db");
  before.run("INSERT INTO settings(key,value) VALUES('inbox.filter.brands',?)", [
    JSON.stringify([own, { name: "PayPal", domains: ["paypal.com"] }, edited]),
  ]);
  before.close();
  const db = openInstanceDatabase(data, createRealClock());
  const row = db
    .query<{ value: string }, []>("SELECT value FROM settings WHERE key='inbox.filter.brands'")
    .get();
  db.close();
  expect(JSON.parse(row!.value)).toEqual([
    own,
    defaultFilterBrands.find(({ name }) => name === "PayPal"),
    edited,
  ]);
});

test("instance migration 14 turns a v13 block and its hit into block rows, then a mute coexists", () => {
  base = temporaryDirectory();
  const data = join(base, "data");
  const path = instanceAt(data, 13);
  const before = openDatabase(data, "instance.db");
  try {
    before.run(
      `INSERT INTO inbox_sender_blocks(scope_kind,scope_id,kind,value,created_at)
       VALUES('instance','','address','blocked@away.test','2026-01-01');
       INSERT INTO inbox_sender_block_hits(block_id,kind,value,scope_kind,scope_id,ses_id,matched_source,matched_address,created_at)
       VALUES(1,'address','blocked@away.test','instance','','ses-1','from','blocked@away.test','2026-01-01');`,
    );
  } finally {
    before.close();
  }
  // Opening the instance database migrates 13 -> 18, through 14 (the rebuild keeps ids and journal linkage).
  openInstanceDatabase(data, createRealClock()).close();
  const db = new Database(path, { readonly: true });
  try {
    expect(db.query("SELECT value,action FROM inbox_sender_blocks ORDER BY id").all()).toEqual([
      { value: "blocked@away.test", action: "block" },
    ]);
    expect(
      db.query("SELECT block_id,value,action FROM inbox_sender_block_hits ORDER BY id").all(),
    ).toEqual([{ block_id: 1, value: "blocked@away.test", action: "block" }]);
  } finally {
    db.close(true);
  }
  const writable = openDatabase(data, "instance.db");
  try {
    // The rebuilt identity includes action: a mute for the same sender and scope now coexists.
    writable.run(
      `INSERT INTO inbox_sender_blocks(scope_kind,scope_id,kind,value,action,created_at)
       VALUES('instance','','address','blocked@away.test','mute','2026-01-02')`,
    );
    expect(writable.query("SELECT action FROM inbox_sender_blocks ORDER BY id").all()).toEqual([
      { action: "block" },
      { action: "mute" },
    ]);
  } finally {
    writable.close();
  }
});

test("a pre-migration instance snapshot verifies as instance.db and migrates to the instance version", async () => {
  base = temporaryDirectory();
  const data = join(base, "data");
  instanceAt(data, 3);
  // A start of this executable migrates it from 3 to 18 and leaves the snapshot of version 3.
  openInstanceDatabase(data, createRealClock()).close();
  const folder = join(data, "backups", "pre-migration");
  const snapshots = readdirSync(folder).filter((name) => name.startsWith("instance-"));
  expect(snapshots).toHaveLength(1);
  const snapshot = join(folder, snapshots[0] ?? "");

  const verified = await runBackup(executable, ["--verify", snapshot]);
  expect(verified.exitCode, verified.stderr).toBe(0);
  expect(verified.stdout).toContain("Schema version: 3\n");
  expect(verified.stdout).not.toContain("Uploads:");
  expect(verified.stdout).toContain(INSTANCE_HOLD);
  expect(verified.stdout).not.toContain(PROJECT_HOLD);
  expect(verified.stdout).toContain(
    "Integrity: ok; the server migrates this backup to version 18\n",
  );
});

test("a current bare instance.db verifies with the instance wording and no uploads line", async () => {
  base = temporaryDirectory();
  const whole = await wholeBackup();
  const bare = join(base, "instance.db");
  copyFileSync(join(whole, "instance.db"), bare);

  const verified = await runBackup(executable, ["--verify", bare]);
  expect(verified.exitCode, verified.stderr).toBe(0);
  expect(verified.stdout).toContain("Schema version: 18\n");
  expect(verified.stdout).not.toContain("Uploads:");
  expect(verified.stdout).toContain(INSTANCE_HOLD);
  expect(verified.stdout).not.toContain(PROJECT_HOLD);
  expect(verified.stdout).toEndWith("Integrity: ok\n");
});

test("a bare instance.db ahead of this executable is refused as ahead", async () => {
  base = temporaryDirectory();
  const bare = instanceAt(join(base, "data"), 18);
  setVersion(bare, 18);

  const verified = await runBackup(executable, ["--verify", bare]);
  expect(verified.exitCode, verified.stdout).toBe(1);
  expect(verified.stderr).toContain(
    "Database version 19 is ahead of this executable, which supports 18: restore it with a newer one",
  );
  expect(verified.stdout).not.toContain("Integrity: ok");
});

test("a bare instance.db at version 1, before its settings table, verifies", async () => {
  base = temporaryDirectory();
  const bare = instanceAt(join(base, "data"), 1);

  const verified = await runBackup(executable, ["--verify", bare]);
  expect(verified.exitCode, verified.stderr).toBe(0);
  expect(verified.stdout).toContain("Schema version: 1\n");
  expect(verified.stdout).not.toContain("Uploads:");
  expect(verified.stdout).toContain(
    "Integrity: ok; the server migrates this backup to version 18\n",
  );
});

test("a bare project database still verifies as a project's", async () => {
  base = temporaryDirectory();
  const whole = await wholeBackup();
  const bare = join(whole, "projects", "main", "iglo-email.db");

  const verified = await runBackup(executable, ["--verify", bare]);
  expect(verified.exitCode, verified.stderr).toBe(0);
  expect(verified.stdout).toContain(`Schema version: ${productionMigrations.length}\n`);
  expect(verified.stdout).toContain("Uploads: 0 files, 0 bytes\n");
  expect(verified.stdout).toContain(PROJECT_HOLD);
  expect(verified.stdout).toEndWith("Integrity: ok\n");
});

test("a whole backup whose instance.db has no projects table is refused by name", async () => {
  base = temporaryDirectory();
  const whole = await wholeBackup();
  const instance = join(whole, "instance.db");
  for (const version of [1, 2]) {
    replaceDatabase(instance, version);
    const verified = await runBackup(executable, ["--verify", whole]);
    expect(verified.exitCode, verified.stdout).toBe(1);
    expect(verified.stderr).toContain(
      `${instance} has no projects table at schema version ${version}: not a backup`,
    );
    expect(verified.stderr).not.toContain("no such table");
    expect(verified.stdout).not.toContain("Integrity: ok");
  }
});
