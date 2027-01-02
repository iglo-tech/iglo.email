import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { generationSha256 } from "@/projects/generation";
import { INSTANCE_DATABASE, PROJECT_DATABASE, projectDirectory } from "@/projects/layout";
import { createRegistry } from "@/projects/registry";
import { preflightPrimaryRetirement, retireStagedPrimary } from "@/projects/retirement";
import { instanceInventory } from "@/projects/retirement-preflight";
import { placeRestoreHold } from "@/settings/hold";
import { createAdminAccountStore } from "@/users/account";

const verify = () =>
  ({ backupRestored: true, inboxParity: true, unrelatedDataPreserved: true }) as const;

function fixture(sql = "", single = false) {
  const root = mkdtempSync(join(tmpdir(), "retire-"));
  const original = join(root, "original");
  const staged = join(root, "stage");
  const clock = createRealClock();
  const instance = openDatabase(original, INSTANCE_DATABASE);
  runMigrations(instance, original, clock, instanceMigrations);
  const registry = createRegistry(instance, clock);
  createAdminAccountStore(instance, clock).create("owner", "fixture");

  for (const slug of single ? ["main"] : ["main", "other"]) {
    registry.add({
      slug,
      name: slug,
      primary: slug === "main",
      hostname: slug + ".test",
      extra: [slug + "-extra.test"],
    });
    const path = projectDirectory(original, slug);
    const db = openDatabase(path);
    runMigrations(db, path, clock, productionMigrations);
    if (sql && slug === "main") {
      db.run(sql);
    }
    db.close(true);
    writeFileSync(join(path, "media"), slug);
  }
  registry.close();
  instance.close(true);
  cpSync(original, staged, { recursive: true });
  const target = openDatabase(staged, INSTANCE_DATABASE);
  placeRestoreHold(target, clock.now().toISOString());
  target.close(true);
  const plan = {
    action: "retire-primary-main",
    generationSha256: generationSha256(original),
    stagedSha256: generationSha256(staged),
    nonMailArchiveVerified: true,
    externalDependenciesReviewed: true,
  } as const;
  return {
    original,
    staged,
    plan,
    verify,
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("quarantine resumes and verifies only after registry commit", () => {
  using f = fixture();
  expect(preflightPrimaryRetirement(f.original)).toEqual({
    generationSha256: f.plan.generationSha256,
    hosts: ["main-extra.test", "main.test"],
    blockers: [],
    requiresSharedInbox: false,
  });
  const main = projectDirectory(f.staged, "main");
  for (const stop of ["quarantined", "retired"]) {
    expect(() =>
      retireStagedPrimary({
        ...f,
        verify(context) {
          if (context.phase === stop) {
            throw new Error("interrupted");
          }
          return f.verify();
        },
      }),
    ).toThrow("interrupted");
    expect(existsSync(main)).toBe(false);
  }
  const done = generationSha256(f.staged);
  retireStagedPrimary({
    ...f,
    verify(context) {
      expect(context.phase).toBe("retired");
      expect(existsSync(join(context.mainDirectory, "media"))).toBe(true);
      return f.verify();
    },
  });
  expect(generationSha256(f.staged)).toBe(done);
  expect(generationSha256(f.original)).toBe(f.plan.generationSha256);
  const db = openDatabase(f.staged, INSTANCE_DATABASE);
  const registry = createRegistry(db, createRealClock());
  expect(registry.list()).toMatchObject([
    { slug: "other", primary: false, hostname: "other.test", extra: ["other-extra.test"] },
  ]);
  expect(registry.servedSeveral()).toBe(true);
  expect(createAdminAccountStore(db, createRealClock()).get()?.username).toBe("owner");
  registry.close();
  db.close(true);
  writeFileSync(join(f.staged + ".retirement", "main", "media"), "changed");
  expect(() => retireStagedPrimary(f)).toThrow();
});

test("sole primary retires to zero projects and no fallback", () => {
  using f = fixture("", true);
  retireStagedPrimary(f);
  retireStagedPrimary(f);
  const db = openDatabase(f.staged, INSTANCE_DATABASE);
  const registry = createRegistry(db, createRealClock());
  expect(registry.list()).toEqual([]);
  expect(registry.servedSeveral()).toBe(true);
  registry.close();
  db.close(true);
});

test("explicit review, archive, parity and unchanged originals are mandatory", () => {
  using f = fixture();
  for (const key of [
    "action",
    "externalDependenciesReviewed",
    "nonMailArchiveVerified",
    "generationSha256",
    "stagedSha256",
  ]) {
    expect(() => retireStagedPrimary({ ...f, plan: { ...f.plan, [key]: false } })).toThrow();
  }
  for (const key of ["backupRestored", "inboxParity", "unrelatedDataPreserved"]) {
    expect(() =>
      retireStagedPrimary({ ...f, verify: () => ({ ...f.verify(), [key]: false }) }),
    ).toThrow();
  }
  expect(() => retireStagedPrimary({ ...f, staged: f.original })).toThrow();
  writeFileSync(join(projectDirectory(f.original, "other"), "media"), "changed");
  expect(() => retireStagedPrimary(f)).toThrow();
  expect(generationSha256(f.staged)).toBe(f.plan.stagedSha256);
});

test("active integrations, sessions and pending work block retirement", () => {
  using f = fixture(`INSERT INTO webhooks(url,secret) VALUES('https://example.test','fixture');
  INSERT INTO roles(id,name) VALUES (456,'fixture');
  INSERT INTO users(username,email,name,type,user_role_id,status) VALUES('fixture','test@example.test','fixture','api',456,'enabled');
  INSERT INTO sessions(id) VALUES('test');
  INSERT INTO source_stream_retries(kind,record_id,stamp,first_failed_at,next_attempt_at) VALUES('event','id','x','x','x');
  INSERT INTO settings(key,value) VALUES ('source.connector','"pocketbase"');`);
  expect(preflightPrimaryRetirement(f.original).blockers).toEqual([
    "users",
    "sessions",
    "webhooks",
    "sources",
    "retries",
  ]);
  expect(() => retireStagedPrimary(f)).toThrow();
  expect(generationSha256(f.staged)).toBe(f.plan.stagedSha256);
});

test("mixed layouts, sidecars and shared files fail closed", () => {
  using f = fixture();
  const file = join(f.staged, INSTANCE_DATABASE);
  renameSync(file, file + ".saved");
  symlinkSync(join(f.original, INSTANCE_DATABASE), file);
  expect(() => retireStagedPrimary(f)).toThrow();
  rmSync(file);
  linkSync(join(f.original, INSTANCE_DATABASE), file);
  expect(() => retireStagedPrimary(f)).toThrow();
  rmSync(file);
  renameSync(file + ".saved", file);
  const other = join(projectDirectory(f.original, "other"), PROJECT_DATABASE);
  writeFileSync(other + "-wal", "");
  expect(() => preflightPrimaryRetirement(f.original)).toThrow();
  rmSync(other + "-wal");
  rmSync(other);
  expect(() => preflightPrimaryRetirement(f.original)).toThrow();
});

test("a project hold or mail without a shared destination survives in place", () => {
  using held = fixture(
    `INSERT INTO settings(key,value) VALUES ('restore.hold','{"since":"fixture"}')`,
  );
  expect(preflightPrimaryRetirement(held.original).blockers).toContain("project hold");
  expect(() => retireStagedPrimary(held)).toThrow();
  using mail = fixture("UPDATE inbox_state SET sends_mail=1");
  expect(() => retireStagedPrimary(mail)).toThrow();
  expect(generationSha256(mail.staged)).toBe(mail.plan.stagedSha256);
});

test("verification cannot change quarantined data before publication", () => {
  using f = fixture();
  expect(() =>
    retireStagedPrimary({
      ...f,
      verify(context) {
        if (context.phase === "retired") {
          writeFileSync(join(context.mainDirectory, "media"), "changed");
        }
        return verify();
      },
    }),
  ).toThrow("verification failed");
  expect(() => retireStagedPrimary(f)).toThrow();
});

test("instance inventory accepts schemas 11 to 18, filter hits, sender rules, contact trust, volume and spam samples included", () => {
  for (const version of [11, 12, 13, 14, 15, 16, 17, 18] as const) {
    const root = mkdtempSync(join(tmpdir(), "retire-inventory-"));
    try {
      const dir = join(root, "data");
      const clock = createRealClock();
      const db = openDatabase(dir, INSTANCE_DATABASE);
      runMigrations(db, dir, clock, instanceMigrations.slice(0, version));
      const registry = createRegistry(db, clock);
      registry.add({ slug: "main", name: "Main", primary: true, hostname: "main.test" });
      createAdminAccountStore(db, clock).create("owner", "fixture");
      registry.close();
      if (version >= 12) {
        db.run(
          `INSERT INTO inbox_mailboxes(id,uuid,address,display_name,signature_html,is_default,created_at,updated_at)
           VALUES(1,'box-uuid','team@main.test','Main','',1,'2026-01-01','2026-01-01');
           INSERT INTO inbox_threads(id,uuid,mailbox_id,subject,normalized_subject,folder,last_message_at,created_at,updated_at)
           VALUES(1,'thread-uuid',1,'Hi','hi','inbox','2026-01-01','2026-01-01','2026-01-01');
           INSERT INTO inbox_messages(id,uuid,thread_id,mailbox_id,direction,status,is_read,from_address,from_name,to_json,cc_json,bcc_json,subject,snippet,text_body,html_body,dedupe_key,message_at,created_at,updated_at)
           VALUES(1,'message-uuid',1,1,'inbound','received',0,'a@away.test','','[]','[]','[]','Hi','','','','dupe','2026-01-01','2026-01-01','2026-01-01');
           INSERT INTO inbox_filter_hits(message_id,rule,mode,action,reason,created_at)
           VALUES(1,'fixture-rule','shadow','spam','fixture','2026-01-01');`,
        );
        if (version >= 13) {
          db.run(
            `INSERT INTO inbox_sender_blocks(scope_kind,scope_id,kind,value,created_at)
             VALUES('instance','','address','blocked@away.test','2026-01-01');
             INSERT INTO inbox_sender_block_hits(block_id,kind,value,scope_kind,scope_id,ses_id,matched_source,matched_address,created_at)
             VALUES(1,'address','blocked@away.test','instance','','ses-1','from','blocked@away.test','2026-01-01');`,
          );
        }
        if (version >= 14) {
          // A mute row beside the block defaults to posting-day action block in the insert above;
          // this named one proves the rebuilt table carries the action too.
          db.run(
            `INSERT INTO inbox_sender_blocks(scope_kind,scope_id,kind,value,action,created_at)
             VALUES('instance','','address','muted@away.test','mute','2026-01-01');`,
          );
        }
        if (version >= 15) {
          db.run(
            `INSERT INTO inbox_contacts(mailbox_id,address,name,last_at,trusted_manual,trusted_derived)
             VALUES(1,'known@away.test','Known','2026-01-01',1,0);`,
          );
        }
        if (version >= 16) {
          db.run(
            `INSERT INTO inbox_filter_volume(mailbox_id,kind,key,window_start,count)
             VALUES(1,'address','a@away.test','2026-01-01',3);`,
          );
        }
        if (version >= 17) {
          db.run(
            `INSERT INTO inbox_spam_samples(address,domain,subject,body_hash,created_at)
             VALUES('a@away.test','away.test','hi','','2026-01-01');`,
          );
        }
      }
      db.close(true);
      const inventory = instanceInventory(join(dir, INSTANCE_DATABASE));
      expect(inventory.version).toBe(version);
      expect(inventory.sharedInbox).toBe(version >= 12);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
