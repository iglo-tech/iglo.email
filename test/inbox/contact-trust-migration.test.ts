import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { InboxStore } from "@/inbox/store";
import { TestClock } from "@/test/server/fixture";

// Migrations 0047 (project) and 0015 (instance) (#400): existing contacts become `seen`,
// recipients of sent/bounced outbound history become derived-trusted, and nothing else
// earns trust. Seeded at the previous version with raw rows, then migrated for real.

const dirs: Array<string> = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "contact-trust-migration-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seed(db: ReturnType<typeof openDatabase>) {
  db.run(
    `INSERT INTO inbox_mailboxes(id,uuid,address,display_name,signature_html,is_default,created_at,updated_at)
     VALUES(1,'box-1','team@example.com','Team','',1,'2026-01-01','2026-01-01');
     INSERT INTO inbox_threads(id,uuid,mailbox_id,subject,normalized_subject,folder,last_message_at,created_at,updated_at)
     VALUES(1,'thread-1',1,'Hi','hi','inbox','2026-01-01','2026-01-01','2026-01-01');
     INSERT INTO inbox_contacts(mailbox_id,address,name,last_at)
     VALUES(1,'writer@away.test','Writer','2026-01-01'),
            (1,'penpal@away.test','Pen','2026-01-01'),
            (1,'drafty@away.test','Drafty','2026-01-01'),
            (1,'failed@away.test','Failed','2026-01-01'),
            (1,'refused@away.test','Refused','2026-01-01'),
            (1,'starred@away.test','Starred','2026-01-01');
     INSERT INTO inbox_threads(id,uuid,mailbox_id,subject,normalized_subject,folder,is_starred,last_message_at,created_at,updated_at)
     VALUES(2,'thread-2',1,'Star','star','inbox',1,'2026-01-01','2026-01-01','2026-01-01');
     INSERT INTO inbox_messages(uuid,thread_id,mailbox_id,direction,status,is_read,from_address,from_name,to_json,cc_json,bcc_json,subject,snippet,text_body,html_body,dedupe_key,message_at,created_at,updated_at)
     VALUES('m-starred',2,1,'inbound','received',1,'Starred@Away.Test','Starred','[]','[]','[]','Star','','','','m-starred','2026-01-01','2026-01-01','2026-01-01');`,
  );
  const send = db.query(
    `INSERT INTO inbox_messages(uuid,thread_id,mailbox_id,direction,status,is_read,from_address,from_name,to_json,cc_json,bcc_json,subject,snippet,text_body,html_body,dedupe_key,message_at,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const rows: Array<[string, string, string, string]> = [
    // [id, direction/status pair via status column below, to, distinct subject]
    ["m-sent", "sent", '[{"name":"Pen","address":"Penpal@Away.Test"}]', "sent"],
    ["m-bounced", "bounced", '[{"name":"Pen","address":"penpal@away.test"}]', "bounced"],
    ["m-draft", "draft", '[{"name":"Drafty","address":"drafty@away.test"}]', "draft"],
    ["m-failed", "failed", '[{"name":"Failed","address":"failed@away.test"}]', "failed"],
    ["m-unknown", "unknown", '[{"name":"Ghost","address":"ghost@away.test"}]', "unknown"],
  ];
  for (const [uuid, status, to] of rows) {
    send.run(
      uuid,
      1,
      1,
      "outbound",
      status,
      1,
      "team@example.com",
      "Team",
      to,
      "[]",
      "[]",
      uuid,
      "",
      "",
      "",
      "sent:" + uuid,
      "2026-01-02",
      "2026-01-02",
      "2026-01-02",
    );
  }
  // A sent message whose server refused one recipient: that recipient earns nothing from
  // it, the accepted one beside them still does (folded match on the refused address).
  db.run(
    `INSERT INTO inbox_messages(uuid,thread_id,mailbox_id,direction,status,is_read,from_address,from_name,to_json,cc_json,bcc_json,refused_json,subject,snippet,text_body,html_body,dedupe_key,message_at,created_at,updated_at)
     VALUES('m-refused',1,1,'outbound','sent',1,'team@example.com','Team',
     '[{"name":"Refused","address":"refused@away.test"},{"name":"Pen","address":"penpal@away.test"}]','[]','[]',
     '[{"address":"Refused@Away.Test","reason":"no such user"}]','m-refused','','','','sent:m-refused','2026-01-03','2026-01-03','2026-01-03')`,
  );
  send.run(
    "m-inbound",
    1,
    1,
    "inbound",
    "received",
    0,
    "writer@away.test",
    "Writer",
    '[{"name":"Team","address":"team@example.com"}]',
    "[]",
    "[]",
    "inbound",
    "",
    "",
    "",
    "m-inbound",
    "2026-01-01",
    "2026-01-01",
    "2026-01-01",
  );
}

test("project migration 0047 backfills derived trust from sent history only", () => {
  const dir = temp();
  const clock = new TestClock();
  const db = openDatabase(dir);
  runMigrations(db, dir, clock, productionMigrations.slice(0, 46));
  seed(db);
  runMigrations(db, dir, clock, productionMigrations);
  expect(db.query<{ user_version: bigint }, []>("PRAGMA user_version").get()?.user_version).toBe(
    49n,
  );

  const store = new InboxStore(db, dir, clock);
  // Every prior contact is seen; the sent and bounced recipients (matched folded) are trusted.
  expect(store.senderTrust("box-1", "writer@away.test")).toEqual({
    address: "writer@away.test",
    tier: "seen",
    manual: false,
    derived: false,
  });
  expect(store.senderTrust("box-1", "penpal@away.test")).toEqual({
    address: "penpal@away.test",
    tier: "trusted",
    manual: false,
    derived: true,
  });
  // Starring trusts the sender from now on, so a conversation starred before does too.
  expect(store.senderTier("box-1", "starred@away.test")).toBe("trusted");
  expect(store.senderTier("box-1", "drafty@away.test")).toBe("seen");
  expect(store.senderTier("box-1", "failed@away.test")).toBe("seen");
  // Refused on the only outbound message to them: earned nothing, stays seen.
  expect(store.senderTrust("box-1", "refused@away.test")).toEqual({
    address: "refused@away.test",
    tier: "seen",
    manual: false,
    derived: false,
  });
  // An unknown-outcome send earned nothing, and no contact was invented for its recipient.
  expect(store.senderTier("box-1", "ghost@away.test")).toBe("unknown");
  expect(store.contacts("ghost")).toEqual([]);
  // Names and autocomplete survive the rebuild.
  expect(store.contacts("pen")).toEqual([{ name: "Pen", address: "penpal@away.test" }]);
  expect(store.contacts("writer")).toEqual([{ name: "Writer", address: "writer@away.test" }]);

  // The artificial rerun after a user_version rewind stays runnable and re-earns derived trust.
  db.run("PRAGMA user_version = 46");
  runMigrations(db, dir, clock, productionMigrations);
  expect(store.senderTrust("box-1", "penpal@away.test")).toMatchObject({
    tier: "trusted",
    derived: true,
  });
  db.close();
});

test("instance migration 0015 backfills the same way", () => {
  const dir = temp();
  const clock = new TestClock();
  const db = openDatabase(dir, "instance.db");
  runMigrations(db, dir, clock, instanceMigrations.slice(0, 14));
  seed(db);
  runMigrations(db, dir, clock, instanceMigrations);
  expect(db.query<{ user_version: bigint }, []>("PRAGMA user_version").get()?.user_version).toBe(
    BigInt(instanceMigrations.length),
  );
  expect(
    db
      .query<{ address: string; trusted_manual: bigint; trusted_derived: bigint }, []>(
        "SELECT address,trusted_manual,trusted_derived FROM inbox_contacts ORDER BY address",
      )
      .all(),
  ).toEqual([
    { address: "drafty@away.test", trusted_manual: 0n, trusted_derived: 0n },
    { address: "failed@away.test", trusted_manual: 0n, trusted_derived: 0n },
    { address: "penpal@away.test", trusted_manual: 0n, trusted_derived: 1n },
    { address: "refused@away.test", trusted_manual: 0n, trusted_derived: 0n },
    { address: "starred@away.test", trusted_manual: 0n, trusted_derived: 1n },
    { address: "writer@away.test", trusted_manual: 0n, trusted_derived: 0n },
  ]);
  db.close();
});
