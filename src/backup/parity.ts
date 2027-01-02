import { Database, constants } from "bun:sqlite";
import { lstatSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { readWholeBackup } from "@/backup/snapshot";
import type { Clock } from "@/clock";
import { instanceMigrations, productionMigrations } from "@/db/migrations";
import { hasInboxData, instanceMailGeneration } from "@/inbox/store";
import { uploadRoot } from "@/media/filesystem";
import { fileSha256 } from "@/projects/generation";
import { INSTANCE_DATABASE, PROJECT_DATABASE, projectDirectory } from "@/projects/layout";
import { registeredSlugs } from "@/projects/registry";
import { holdRecord } from "@/settings/hold";
import { storedUploadPath } from "@/settings/stored";

export function stopped<T>(path: string, read: (db: Database) => T) {
  const db = new Database(
    pathToFileURL(path).href + "?immutable=1",
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  );
  try {
    const row = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    if (row?.integrity_check !== "ok" || db.query("PRAGMA foreign_key_check").get()) {
      throw new Error("Damaged generation database");
    }
    return read(db);
  } finally {
    db.close(true);
  }
}

function version(db: Database) {
  return Number(
    db.query<{ user_version: number | bigint }, []>("PRAGMA user_version").get()?.user_version,
  );
}

// VACUUM and sealing change page layout, implicit rowids and the restore hold.
// Fingerprint declared columns, including SQLite storage types and duplicate rows.
// `columns` restricts the fingerprint to a shared column set: a migrated target may
// carry columns the source predates (instance migration 0011 added envelope_from).
function digest(db: Database, table: string, where: string, columns?: Array<string>) {
  const name = '"' + table.replaceAll('"', '""') + '"';
  const declared =
    columns ??
    db
      .query<{ name: string }, []>("PRAGMA table_info(" + name + ")")
      .all()
      .map(({ name }) => name);
  const fields = declared.map((name, i) => {
    const field = '"' + name.replaceAll('"', '""') + '"';
    return (
      "typeof(" +
      field +
      ") AS t" +
      i +
      ",CAST(" +
      field +
      " AS BLOB) AS v" +
      i +
      ",CASE WHEN typeof(" +
      field +
      ")='real' THEN " +
      field +
      " END AS r" +
      i
    );
  });
  const hash = new Bun.SHA256();
  const sql =
    "SELECT " +
    fields.join(",") +
    " FROM " +
    name +
    where +
    " ORDER BY " +
    Array.from({ length: fields.length * 3 }, (_, i) => i + 1).join(",");
  for (const row of db
    .query<Record<string, string | Uint8Array | number | null>, []>(sql)
    .iterate()) {
    for (const value of Object.values(row)) {
      if (ArrayBuffer.isView(value)) {
        hash.update(value.byteLength + ":").update(value);
      } else {
        hash.update(JSON.stringify(value) + ";");
      }
    }
  }
  return hash.digest("hex");
}

const BRAND_DOMAINS = 18;

const schema = (db: Database) =>
  db
    .query<{ type: string; name: string; sql: string }, []>(
      "SELECT type,name,sql FROM sqlite_schema ORDER BY type,name",
    )
    .all();

const names = (dir: string) =>
  lstatSync(dir, { throwIfNoEntry: false }) ? readdirSync(dir).sort() : [];

const brands = (db: Database) =>
  db
    .query<{ value: string }, []>("SELECT value FROM settings WHERE key='inbox.filter.brands'")
    .get()?.value ?? null;

/** The watched brands of `source` as migration 0018 leaves them, the one setting a migration rewrites. */
function migratedBrands(source: Database) {
  const db = new Database(":memory:");
  try {
    db.run("CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)");
    db.run("INSERT INTO settings VALUES('inbox.filter.brands',?)", [brands(source)]);
    for (const { version: step, sql } of instanceMigrations) {
      if (step === BRAND_DOMAINS) {
        db.run(sql);
      }
    }
    return brands(db);
  } finally {
    db.close();
  }
}

type Comparison = "backup" | "project" | "instance" | "retired";
function compare(source: Database, target: Database, mode: Comparison) {
  const before = schema(source),
    after = schema(target);
  const instance = mode === "instance" || mode === "retired";
  if (
    !instance &&
    (version(source) !== version(target) || JSON.stringify(before) !== JSON.stringify(after))
  ) {
    throw new Error("Generation schema mismatch");
  }
  for (const { type, name, sql } of before) {
    if (type !== "table" || sql?.startsWith("CREATE VIRTUAL TABLE")) {
      continue;
    }
    if (
      mode !== "backup" &&
      name.startsWith("inbox_") &&
      (mode === "project" ||
        (version(source) >= 9 &&
          ![
            "inbox_intake",
            "inbox_repair_report",
            "inbox_retired_addresses",
            "inbox_sweep_failure",
          ].includes(name)))
    ) {
      continue;
    }
    if (instance && ["domain_revision", "domain_mappings", "domain_changes"].includes(name)) {
      continue;
    }
    if (mode === "retired" && name === "several_projects") {
      continue;
    }
    let where = name === "settings" && mode !== "project" ? " WHERE key!='restore.hold'" : "";
    if (instance && name === "settings" && version(source) < BRAND_DOMAINS) {
      if (migratedBrands(source) !== brands(target)) {
        throw new Error("Generation data mismatch in " + name);
      }
      where += " AND key!='inbox.filter.brands'";
    }
    if (instance && name === "sqlite_sequence") {
      where = " WHERE name!='inbox_messages'";
    }
    if (mode === "retired") {
      if (name === "projects" || name === "domain_projects") {
        where = " WHERE slug!='main'";
      }
      if (name === "hostnames") {
        where = " WHERE project!='main'";
      }
    }
    // A migrated instance target may have columns the source predates; fingerprint the
    // source's column set on both sides so those additions do not read as data changes.
    const declared = instance
      ? source
          .query<{ name: string }, []>('PRAGMA table_info("' + name.replaceAll('"', '""') + '")')
          .all()
          .map(({ name: column }) => column)
      : undefined;
    if (
      digest(source, name, where, declared) !==
      digest(
        target,
        name,
        mode === "retired" && ["projects", "domain_projects", "hostnames"].includes(name)
          ? ""
          : where,
        declared,
      )
    ) {
      throw new Error("Generation data mismatch in " + name);
    }
    // The one column migration 0011 adds to a pre-existing table: a migrated intake
    // row copied from before the migration must carry the empty default, never a value.
    if (
      instance &&
      name === "inbox_intake" &&
      declared &&
      !declared.includes("envelope_from") &&
      target
        .query<{ name: string }, []>('PRAGMA table_info("inbox_intake")')
        .all()
        .some(({ name: column }) => column === "envelope_from") &&
      target.query("SELECT 1 FROM inbox_intake WHERE envelope_from<>'' LIMIT 1").get()
    ) {
      throw new Error("Generation data mismatch in " + name);
    }
  }
  const existing = holdRecord(source);
  const held = holdRecord(target);
  if (
    mode !== "project" &&
    (!held ||
      held.releasedAt !== null ||
      !Number.isFinite(Date.parse(held.since)) ||
      (existing?.releasedAt === null && existing.since !== held.since))
  ) {
    throw new Error("Missing or altered restore hold");
  }
}

function uploadNames(dir: string, allowTemporary: boolean) {
  return names(dir).filter((name) => {
    if (!name.startsWith(".")) {
      return true;
    }
    if (!allowTemporary) {
      throw new Error("Generation file list mismatch");
    }
    const stat = lstatSync(join(dir, name));
    return !stat.isFile() && !stat.isDirectory();
  });
}

function files(
  source: string,
  target: string,
  list: (dir: string, isTarget: boolean) => Array<string> = names,
) {
  const expected = list(source, false);
  if (JSON.stringify(expected) !== JSON.stringify(list(target, true))) {
    throw new Error("Generation file list mismatch");
  }
  for (const name of expected) {
    if (fileSha256(join(source, name)) !== fileSha256(join(target, name))) {
      throw new Error("Generation file checksum mismatch");
    }
  }
}

function projectParity(
  original: string,
  target: string,
  slug: string,
  db: Database,
  backup: boolean,
) {
  const source = projectDirectory(original, slug);
  stopped(join(source, PROJECT_DATABASE), (from) => {
    compare(from, db, backup ? "backup" : "project");
    const uploads = uploadRoot(source, storedUploadPath(from));
    files(uploads, join(target, relative(source, uploads)), (dir, isTarget) =>
      uploadNames(dir, !isTarget || !backup),
    );
    if (backup) {
      files(join(source, "inbox"), join(target, "inbox"));
    } else if (lstatSync(join(target, "inbox"), { throwIfNoEntry: false }) || hasInboxData(db)) {
      throw new Error("Legacy project mail remains");
    }
  });
}

export function verifyWhole(original: string, backup: string, clock: Clock, shared = false) {
  const legacyVersions = Array.from({ length: instanceMigrations.length - 6 }, (_, i) => i + 7);
  const compatibleProjectVersions = Array.from(
    { length: productionMigrations.length - 42 },
    (_, i) => i + 43,
  );
  const { projects } = readWholeBackup(
    backup,
    clock,
    productionMigrations.length,
    (db) =>
      stopped(join(original, INSTANCE_DATABASE), (source) => {
        if (
          !shared &&
          (!legacyVersions.includes(version(source)) || instanceMailGeneration(source) !== null)
        ) {
          throw new Error("Expected a legacy instance");
        }
        compare(source, db, "backup");
        if (shared) {
          files(join(original, "inbox"), join(backup, "inbox"));
        }
      }),
    (db, slug) => {
      projectParity(original, projectDirectory(backup, slug), slug, db, true);
      return slug;
    },
    shared ? [instanceMigrations.length] : legacyVersions,
    compatibleProjectVersions,
  );
  for (const path of [original, backup]) {
    const dir = join(path, "projects");
    const names = lstatSync(dir, { throwIfNoEntry: false }) ? readdirSync(dir).sort() : [];
    if (JSON.stringify(names) !== JSON.stringify(projects)) {
      throw new Error("Unexpected project directories");
    }
  }
  return projects;
}

export function verifyStaged(
  original: string,
  staged: string,
  quarantined: boolean,
  retired: boolean,
) {
  const slugs = stopped(join(original, INSTANCE_DATABASE), (source) =>
    stopped(join(staged, INSTANCE_DATABASE), (target) => {
      if (version(target) !== instanceMigrations.length) {
        throw new Error("Incomplete instance migration");
      }
      compare(source, target, retired ? "retired" : "instance");
      return registeredSlugs(source);
    }),
  );
  for (const slug of slugs) {
    const directory =
      quarantined && slug === "main"
        ? join(staged + ".retirement", "main")
        : projectDirectory(staged, slug);
    stopped(join(directory, PROJECT_DATABASE), (db) =>
      projectParity(original, directory, slug, db, false),
    );
  }
}
