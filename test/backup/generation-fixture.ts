import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { must } from "@/invariant";
import { createBackup } from "@/backup/snapshot";
import { resolveDomain } from "@/projects/domains";
import { instanceMigrations, runMigrations, productionMigrations } from "@/db/migrations";
import { migrationFixture } from "@/test/inbox/migration-fixture";
import { fileSha256 } from "@/projects/generation";
import { INSTANCE_DATABASE, PROJECT_DATABASE, projectDirectory } from "@/projects/layout";
import { holdRecord } from "@/settings/hold";
import { createAdminAccountStore } from "@/users/account";

export async function generationFixture(
  retirePrimary = false,
  multipleDomains = false,
  versions?: { instanceVersion?: number; projectVersion?: number },
) {
  const { root, input, clock, facts } = await migrationFixture(2, ["main", "other"], versions);
  const { original } = input;
  const backup = join(root, "backup");
  const binary = join(root, "previous");
  writeFileSync(binary, "fixture binary");
  const instance = new Database(join(original, INSTANCE_DATABASE), { safeIntegers: true });
  createAdminAccountStore(instance, clock).create("owner", "fixture");
  instance.run("UPDATE projects SET is_primary=1 WHERE slug='main'");
  if (retirePrimary) {
    const version = versions?.instanceVersion ?? instanceMigrations.length;
    runMigrations(instance, original, clock, instanceMigrations.slice(0, version));
  }
  if (multipleDomains) {
    const db = new Database(join(projectDirectory(original, "main"), PROJECT_DATABASE));
    const mailbox = must(
      db.query<{ uuid: string }, []>("SELECT uuid FROM inbox_mailboxes").get(),
      "mailbox",
    ).uuid;
    db.close(true);
    const message = must([...facts.keys()][0], "message");
    const served = ["first@one.test", "second@two.test"];
    const route = {
      envelope: served,
      remaining: [],
      review: [],
      sweptAt: null,
      unknownReceipt: false,
      scanPending: false,
      hash: facts.get(message)?.digest,
      copies: [{ project: "main", message, mailbox, served }],
    };
    const at = clock.now().toISOString();
    instance.run(
      `INSERT INTO inbox_intake(ses_id,bucket,object_key,recipients_json,source,state,next_attempt_at,received_at,created_at,updated_at)
    VALUES('receipt','bucket','key',?,'sns','kept',?,?,?,?)`,
      [JSON.stringify(route), at, at, at, at],
    );
  }
  instance.close(true);
  const project = projectDirectory(original, "main");
  if (retirePrimary) {
    const db = new Database(join(project, PROJECT_DATABASE));
    db.run("DELETE FROM settings WHERE key='restore.hold'; DELETE FROM inbox_imap_retry");
    db.close(true);
  }
  mkdirSync(join(project, "uploads"), { recursive: true });
  writeFileSync(join(project, "uploads", "synthetic.txt"), "media");
  createBackup({
    dataDir: original,
    output: backup,
    clock,
    supportedVersion: productionMigrations.length,
    warn(message) {
      throw new Error(message);
    },
  });
  const options = {
    original,
    backup,
    clock,
    plan: {
      ...input.plan,
      retirePrimary,
      previousBinarySha256: fileSha256(binary),
      mappings: [{ domain: "BÜCHER.test", project: "other" }],
    },
    steps: {
      inventory: () => ({ blockers: [] }),

      smoke(path: string): true {
        const db = new Database(join(path, INSTANCE_DATABASE));
        try {
          if (
            holdRecord(db)?.releasedAt !== null ||
            resolveDomain(db, "bücher.test")?.slug !== "other" ||
            db.query("SELECT uuid FROM inbox_messages").all().length !== 6
          ) {
            throw new Error("Unheld or incomplete instance");
          }
        } finally {
          db.close(true);
        }
        return true;
      },
    },
  };
  return {
    options,
    root,
    binary,
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
