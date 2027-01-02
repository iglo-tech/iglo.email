import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyStaged } from "@/backup/parity";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { INSTANCE_DATABASE, PROJECT_DATABASE, projectDirectory } from "@/projects/layout";
import { createRegistry } from "@/projects/registry";
import { placeRestoreHold } from "@/settings/hold";

// A pre-0011 instance with a non-empty inbox_intake verifies against its migrated
// staged copy: the fingerprint covers the source's columns, and the added
// envelope_from must sit at its empty default on the target (PR #414 review).

const clock = createRealClock();
let root = "";

afterEach(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

test("a v7 instance with intake rows verifies against the migrated staged copy", () => {
  root = mkdtempSync(join(tmpdir(), "intake-parity-"));
  const original = join(root, "original"),
    staged = join(root, "staged");
  const at = "2026-01-01T00:00:00.000Z";
  const instance = openDatabase(original, INSTANCE_DATABASE);
  runMigrations(instance, original, clock, instanceMigrations.slice(0, 7));
  const registry = createRegistry(instance, clock);
  registry.add({ slug: "main", name: "Main", hostname: "main.test", primary: true });
  registry.close();
  placeRestoreHold(instance, at);
  instance.run(
    `INSERT INTO inbox_intake(ses_id,bucket,object_key,recipients_json,source,state,next_attempt_at,received_at,created_at,updated_at)
     VALUES('receipt','bucket','inbound/receipt','[]','sns','kept',?,?,?,?)`,
    [at, at, at, at],
  );
  instance.close();
  const project = projectDirectory(original, "main");
  const projectDb = openDatabase(project);
  runMigrations(projectDb, project, clock, productionMigrations);
  projectDb.close();

  mkdirSync(projectDirectory(staged, "main"), { recursive: true });
  copyFileSync(join(original, INSTANCE_DATABASE), join(staged, INSTANCE_DATABASE));
  copyFileSync(
    join(project, PROJECT_DATABASE),
    join(projectDirectory(staged, "main"), PROJECT_DATABASE),
  );
  const migrated = openDatabase(staged, INSTANCE_DATABASE);
  runMigrations(migrated, staged, clock, instanceMigrations);
  migrated.close();

  expect(() => verifyStaged(original, staged, false, false)).not.toThrow();

  const db = openDatabase(staged, INSTANCE_DATABASE);
  try {
    expect(
      db
        .query<{ envelope_from: string }, []>(
          "SELECT envelope_from FROM inbox_intake WHERE ses_id='receipt'",
        )
        .get(),
    ).toEqual({ envelope_from: "" });
    // A copied row that somehow gained a value is a data mismatch, not a migration.
    db.run("UPDATE inbox_intake SET envelope_from='intruder@example.net' WHERE ses_id='receipt'");
  } finally {
    db.close();
  }
  expect(() => verifyStaged(original, staged, false, false)).toThrow(
    "Generation data mismatch in inbox_intake",
  );
});
