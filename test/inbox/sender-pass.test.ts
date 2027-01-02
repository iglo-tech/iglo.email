// A sender pass over more conversations than one batch (#398): files are deleted between batches, and
// what arrives meanwhile must not be taken by a decision made before it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import { InboxStore } from "@/inbox/store";
import { TestClock } from "@/test/server/fixture";

const spammer = "bulk@spam.test";
const count = 403;
let dir: string, db: ReturnType<typeof openDatabase>, clock: TestClock;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sender-pass-"));
  clock = new TestClock();
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const add = (thread: number, uuid: string, direction: string, status: string, from: string) =>
  db.run(
    `INSERT INTO inbox_messages(uuid,thread_id,mailbox_id,direction,status,is_read,from_address,from_name,
     to_json,cc_json,bcc_json,subject,snippet,text_body,html_body,dedupe_key,message_at,created_at,updated_at)
     VALUES(?,?,1,?,?,1,?,'','[]','[]','[]','Offer','','','',?,'2026-01-02','2026','2026')`,
    [uuid, thread, direction, status, from, uuid],
  );
async function seed(shared: boolean) {
  db = openDatabase(dir, shared ? "instance.db" : undefined);
  runMigrations(db, dir, clock, shared ? instanceMigrations : productionMigrations);
  const store = new InboxStore(db, dir, clock);
  await store.prepare();
  store.saveMailbox({ address: "team@example.com" });
  for (let id = 1; id <= count; id++) {
    db.run(
      `INSERT INTO inbox_threads(id,uuid,mailbox_id,subject,normalized_subject,folder,message_count,last_message_at,created_at,updated_at)
       VALUES(?,?,1,'Offer','offer','inbox',1,'2026-01-01','2026','2026')`,
      [id, `thread${id}`],
    );
    add(id, `message${id}`, "inbound", "received", spammer);
  }
  // Two hundred conversations are deleted, then their files: that is when other things happen.
  const discard = store.files.discard.bind(store.files);
  let waits = 0;
  store.files.discard = async (names) => {
    if ((waits += 1) === 1) {
      add(401, "friend", "inbound", "received", "friend@example.net");
      add(402, "draft", "outbound", "draft", "team@example.com");
    }
    await discard(names);
  };
  return store;
}
const left = () =>
  db
    .query<{ uuid: string }, []>("SELECT uuid FROM inbox_messages ORDER BY uuid")
    .all()
    .map(({ uuid }) => uuid);

test("a project Inbox keeps a conversation somebody else joined, and one with a new draft", async () => {
  const store = await seed(false);
  const result = await store.retroactiveBlock("address", spammer, undefined, "delete");
  expect(result).toEqual({ moved: 0, deleted: 401, skipped: 2 });
  expect(left()).toEqual(["draft", "friend", "message401", "message402"]);
});

test("the shared Inbox keeps somebody else's message, and a conversation with a new draft", async () => {
  const store = await seed(true);
  const writes = new ScopedInboxWrites(
    store,
    { kind: "owner" },
    () => {},
    () => true,
  );
  const result = await writes.retroactiveBlock("address", spammer, undefined, "delete");
  expect(result).toEqual({ moved: 0, deleted: 402, skipped: 1 });
  expect(left()).toEqual(["draft", "friend", "message402"]);
});

test("starring a conversation does not trust the sender reported out of it", async () => {
  const store = await seed(true);
  add(1, "friend1", "inbound", "received", "friend@example.net");
  const writes = new ScopedInboxWrites(
    store,
    { kind: "owner" },
    () => {},
    () => true,
  );
  await writes.spamFromSender("address", spammer, undefined);
  const reads = new ScopedInboxReads(db, { kind: "owner" });
  writes.patch(
    { uuids: ["thread1"], starred: true },
    { revision: reads.revision(), version: reads.version() },
    { view: "inbox" },
  );
  const [box] = store.mailboxes();
  const tier = (address: string) => store.senderTier(box?.uuid ?? "", address);
  expect([tier("friend@example.net"), tier(spammer)]).toEqual(["trusted", "unknown"]);
});

test("the shared Inbox keeps mail filed elsewhere while earlier mail was being deleted", async () => {
  const store = await seed(true);
  const discard = store.files.discard.bind(store.files);
  let waits = 0;
  store.files.discard = async (names) => {
    if ((waits += 1) === 1) {
      db.run(
        `UPDATE inbox_message_state SET folder='spam',trashed_at='2026-01-03'
         WHERE message_id=(SELECT id FROM inbox_messages WHERE uuid='message403')`,
      );
    }
    await discard(names);
  };
  const writes = new ScopedInboxWrites(
    store,
    { kind: "owner" },
    () => {},
    () => true,
  );
  const result = await writes.retroactiveBlock("address", spammer, undefined, "delete");
  expect(result).toEqual({ moved: 0, deleted: 401, skipped: 1 });
  expect(left()).toEqual(["draft", "friend", "message402", "message403"]);
});

test("starring mail while filing it as spam trusts nobody", async () => {
  const store = await seed(true);
  const writes = new ScopedInboxWrites(
    store,
    { kind: "owner" },
    () => {},
    () => true,
  );
  const reads = new ScopedInboxReads(db, { kind: "owner" });
  writes.patch(
    { uuids: ["thread1"], starred: true, folder: "spam" },
    { revision: reads.revision(), version: reads.version() },
    { view: "inbox" },
  );
  const [box] = store.mailboxes();
  expect(store.senderTier(box?.uuid ?? "", spammer)).toBe("unknown");
});
