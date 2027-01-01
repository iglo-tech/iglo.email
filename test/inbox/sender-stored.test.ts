// What the store keeps of a message's sender, and that both readers judge it by the configured brands.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import { TestClock } from "@/test/server/fixture";

const brands = () => [{ name: "Fjord Bank", domains: ["fjord.example"] }];
const verdicts = { spf: "PASS", dkim: "PASS", dmarc: "PASS" };
let dir: string, db: ReturnType<typeof openDatabase>, store: InboxStore, mailbox: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sender-stored-"));
  db = openDatabase(dir, "instance.db");
  const clock = new TestClock();
  runMigrations(db, dir, clock, instanceMigrations);
  store = new InboxStore(db, dir, clock, undefined, brands);
  await store.prepare();
  mailbox = store.saveMailbox({ address: "me@example.org" }).uuid;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const raw = (from: string) =>
  Buffer.from(
    `${from}\r\nTo: me@example.org\r\nSubject: Hi\r\nMessage-ID: <1@x.example>\r\n\r\nHi\r\n`,
  );
const senders = (uuid: string) =>
  [store, new ScopedInboxReads(db, { kind: "owner" }, brands)].map(
    (reads) => must(reads.message(uuid), "message").sender,
  );

test("a second sender keeps a passed DMARC from confirming the first, also after a repair", async () => {
  const deliver = createDelivery(store);
  const two = raw("From: billing@openai.example, x@evil.test");
  const { message } = await deliver(two, { mailbox, verdicts });
  const expected = { level: "unverified", dmarc: "pass", unclear_sender: true };
  for (const sender of senders(message)) {
    expect(sender).toMatchObject(expected);
  }
  await deliver(two, { mailbox, verdicts, repair: message });
  for (const sender of senders(message)) {
    expect(sender).toMatchObject(expected);
  }
  await deliver(two, { mailbox, verdicts: { spf: "PASS", dkim: "PASS" }, repair: message });
  for (const sender of senders(message)) {
    expect(sender).toMatchObject({ ...expected, dmarc: "none" });
  }
});

test("one sender is confirmed, and an import stays unchecked", async () => {
  const deliver = createDelivery(store);
  const one = await deliver(raw("From: Shop <a@shop.example>"), { mailbox, verdicts });
  expect(senders(one.message).map(({ level }) => level)).toEqual(["verified", "verified"]);
  const imported = await deliver(raw("From: a@shop.example, x@evil.test"), {
    mailbox,
    imported: true,
  });
  expect(senders(imported.message).map(({ level }) => level)).toEqual(["unchecked", "unchecked"]);
});

test("both readers watch the configured brands", async () => {
  const { message } = await createDelivery(store)(raw("From: Fjord Bank <a@evil.test>"), {
    mailbox,
    verdicts,
  });
  for (const sender of senders(message)) {
    expect(sender).toMatchObject({ level: "suspicious", claims: "Fjord Bank" });
  }
});
