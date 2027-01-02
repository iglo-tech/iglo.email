import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import type { Evidence } from "@/inbox/evidence";
import { parseMime } from "@/inbox/mime";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import { INSTANCE_DATABASE, projectDirectory } from "@/projects/layout";
import { createRegistry } from "@/projects/registry";
import { placeRestoreHold } from "@/settings/hold";

export async function migrationFixture(
  count: number,
  slugs = ["alpha", "beta"],
  versions?: { instanceVersion?: number; projectVersion?: number },
) {
  const instanceVersion = versions?.instanceVersion ?? 7;
  const projectVersion = versions?.projectVersion ?? productionMigrations.length;
  const root = mkdtempSync(join(tmpdir(), "migration-"));
  const original = join(root, "original"),
    staged = join(root, "staged");
  const input = {
    original,
    staged,
    progress: join(root, "journal.db"),
    plan: { projects: slugs.map((slug) => ({ slug })) },
  };
  const clock = createRealClock();
  const instance = openDatabase(original, INSTANCE_DATABASE);
  runMigrations(instance, original, clock, instanceMigrations.slice(0, instanceVersion));
  const registry = createRegistry(instance, clock);
  instance.run(`INSERT INTO push_subscriptions(id,uuid,endpoint,p256dh,auth,label,created_at)
 VALUES(1,'subscription','https://push.invalid/','key','auth','test','2026-01-01');
 INSERT INTO push_outbox(subscription_id,project,dedupe,payload_json,next_attempt_at,expires_at)
 VALUES(1,'alpha','copy','{}','2026-01-01','2026-01-02')`);
  const facts = new Map<string, Evidence>();
  const drafts: Array<string> = [];
  for (const slug of slugs) {
    registry.add({ slug, name: slug, hostname: slug + ".test" });
    const dir = projectDirectory(original, slug);
    const db = openDatabase(dir);
    runMigrations(db, dir, clock, productionMigrations.slice(0, projectVersion));
    const store = new InboxStore(db, dir, clock);
    await store.prepare();
    const address = "team@" + slug + ".test";
    const mailbox = store.saveMailbox({ address }).uuid;
    for (let i = 0; i < count; i++) {
      const bytes = Buffer.from(
        `From: Ana <ana@away.test>\r\nTo: ${address}\r\nSubject: Findable ${i}\r\nMessage-ID: <${i}@away.test>\r\n\r\nHello ${i}`,
      );
      const mail = await parseMime(bytes);
      const digest = Bun.SHA256.hash(bytes, "hex");
      const file = await store.files.put(bytes, true);
      const delivery = store.receive(
        mail,
        { mailbox, starred: true },
        must(mail.identity, "identity"),
        "sha256:" + digest,
        [file],
        bytes.length,
      );
      facts.set(delivery.message, {
        state: "complete",
        origin: "ses",
        reason: "signed",
        source: slug + "-" + i,
        digest,
        matches: [{ recipient: address }],
      });
    }
    const draft = await store.createDraft({
      mailbox,
      from: address,
      to: [],
      cc: [],
      bcc: [],
      subject: "draft",
      html: "<p>Text</p>",
    });
    drafts.push(draft.uuid);
    await store.addAttachment(
      store.uploadPlace(draft.uuid, crypto.randomUUID()),
      "part.txt",
      "text/plain",
      Buffer.from(slug),
    );
    db.run(`INSERT INTO inbox_imap_folders VALUES(1,1,'origin','57',77);
 INSERT INTO inbox_imap_retry VALUES(2,1,6,0),(3,1,11,1);
 INSERT INTO inbox_deleted VALUES(1,'deleted','2026-01-01');
 INSERT INTO inbox_removed_attachments SELECT id,'removed' FROM inbox_messages WHERE status='draft';
 INSERT INTO inbox_replays(mailbox_id,source_key,message_id) SELECT mailbox_id,'alternate-'||id,id FROM inbox_messages WHERE direction='inbound';
 INSERT INTO inbox_import_jobs(uuid,mailbox_id,status,host,username,created_at,updated_at)
 VALUES(lower(hex(randomblob(16))),1,'completed','imap.invalid','test','2026-01-01','2026-01-02');
 INSERT INTO inbox_threads(uuid,mailbox_id,subject,normalized_subject,folder,last_message_at,merged_into,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),mailbox_id,subject,normalized_subject,folder,last_message_at,id,created_at,updated_at FROM inbox_threads WHERE id=1;
 UPDATE inbox_messages SET source_message_id=1 WHERE status='draft' AND id<>1;
 UPDATE inbox_messages SET resend_draft_id=(SELECT id FROM inbox_messages WHERE status='draft') WHERE id=1 AND status!='draft';
 UPDATE inbox_state SET sends_mail=1;`);
    if (projectVersion >= 46) {
      db.run(
        `INSERT INTO inbox_filter_hits(message_id,rule,mode,action,reason,created_at)
 SELECT id,'fixture-rule','shadow','spam','fixture hit','2026-01-01' FROM inbox_messages WHERE direction='inbound' LIMIT 1;`,
      );
    }
    placeRestoreHold(db, "2026-01-01T00:00:00.000Z");
    db.close();
  }
  instance.close();
  mkdirSync(staged);
  copyFileSync(join(original, INSTANCE_DATABASE), join(staged, INSTANCE_DATABASE));
  const dest = openDatabase(staged, INSTANCE_DATABASE);
  runMigrations(dest, staged, clock, instanceMigrations);
  dest.close();
  function evidence(slug: string, uuid: string): Evidence {
    return (
      facts.get(uuid) ?? {
        state: "unknown",
        origin: slug,
        reason: "legacy",
        source: "",
        digest: null,
        matches: [],
      }
    );
  }
  return { root, input, clock, evidence, drafts, facts };
}
