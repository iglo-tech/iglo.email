import { placeRestoreHold } from "@/settings/hold";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TestClock } from "@/test/server/fixture";
import { openDatabase } from "@/db/connection";
import { runMigrations, productionMigrations } from "@/db/migrations";
import { InboxStore } from "@/inbox/store";
import { createDelivery } from "@/inbox/deliver";
import type { DeliveryMeta } from "@/inbox/deliver";
import { parseMime } from "@/inbox/mime";
import { createInboxPurge } from "@/inbox/purge";

let store: InboxStore,
  deliver: ReturnType<typeof createDelivery>,
  clock: TestClock,
  dir: string,
  db: ReturnType<typeof openDatabase>,
  mailbox: string;
const address = "team@example.com";
const raw = (id: string, subject = "Invoice", headers = "", body = "Hello") =>
  Buffer.from(
    `From: Ana <ana@example.org>\r\nTo: ${address}\r\nSubject: ${subject}\r\n${id ? "Message-ID: <" + id + ">\r\n" : ""}${headers}\r\n${body}`,
  );
const receive = (id: string, refs = "", meta: Partial<DeliveryMeta> = {}, subject = "Invoice") =>
  deliver(raw(id, subject, refs ? "References: " + refs + "\r\n" : ""), { mailbox, ...meta });
const draft = () =>
  store.createDraft({
    mailbox,
    from: address,
    to: [{ address, name: "" }],
    cc: [],
    bcc: [],
    subject: "Invoice",
    html: "<p>Text</p>",
  });
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "inbox-"));
  db = openDatabase(dir);
  clock = new TestClock();
  runMigrations(db, dir, clock, productionMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  deliver = createDelivery(store);
  mailbox = store.saveMailbox({
    address,
    aliases: [{ address: "alias@example.com", display_name: "Alias" }],
    catch_all_domain: "example.net",
  }).uuid;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("routing, pagination, fallback and folder changes", async () => {
  expect(store.mailboxFor("Alias+sale@Example.COM")).toEqual({
    mailbox,
    address: "alias@example.com",
    catchAll: false,
  });
  expect(store.mailboxFor("any@example.net")?.catchAll).toBe(true);
  expect(store.mailboxFor("any@example.com")).toBeNull();
  const a = await receive("a"),
    b = await receive("b");
  expect(a.thread).not.toBe(b.thread);
  expect((await receive("c", "", {}, "Odp: Invoice")).thread).toBe(b.thread);
  expect(store.unread(1).unread).toBe(2);
  const page = store.threads({ limit: 1 });
  expect(store.threads({ before: page.next! }).threads[0]!.uuid).toBe(a.thread);
  store.patch({ uuids: [b.thread], read: true, starred: true, folder: "archive" });
  expect(store.threads({ view: "starred" }).threads[0]?.unread_count).toBe(0);
  expect(store.unread(10).unread).toBe(1);
  store.patch({ uuids: [b.thread], read: false });
  expect(store.thread(b.thread)?.unread_count).toBe(1);
  expect((await receive("d", "<b>")).thread).toBe(b.thread);
  expect(store.thread(b.thread)?.folder).toBe("inbox");
  store.patch({ uuids: [b.thread], folder: "trash" });
  await receive("e", "<d>");
  expect(store.thread(b.thread)?.folder).toBe("inbox");
  clock.advance(31 * 86_400_000);
  expect((await receive("late", "", {}, "Re: Invoice")).thread).not.toBe(b.thread);
});

test("answer first, imports prefer visible folders and a bridge preserves both links", async () => {
  const a = await receive("answer", "<original>", { imported: true, folder: "trash" });
  const b = await receive("other", "", {
    imported: true,
    folder: "archive",
    read: true,
    starred: true,
    direction: "outbound",
  });
  expect((await receive("original", "", { imported: true, folder: "archive" })).thread).toBe(
    a.thread,
  );
  expect(store.thread(a.thread)?.folder).toBe("archive");
  await receive("bridge", "<original> <other>");
  expect(store.thread(b.thread)).toMatchObject({
    uuid: a.thread,
    folder: "inbox",
    is_starred: true,
    message_count: 4,
  });
  expect(store.threads({ view: "sent" }).threads).toHaveLength(1);
});

test("spam has no refs until restored, reporting removes all refs, virus blocks files", async () => {
  const a = await receive("a");
  for (const verdicts of [
    { spam: "FAIL" },
    { virus: "FAIL" },
    { dmarc: "FAIL", policy: "reject" },
    { dmarc: "FAIL", policy: "quarantine" },
  ]) {
    const spam = await receive(crypto.randomUUID(), "<a>", { verdicts });
    expect(spam.push).toBeNull();
    expect(spam.thread).not.toBe(a.thread);
    if (verdicts.virus) {
      expect(() => store.raw(spam.message)).toThrow();
    }
  }
  expect(store.threads({ view: "spam" }).threads).toHaveLength(4);
  expect(store.unread(10).unread).toBe(1);
  store.patch({ uuids: [a.thread], folder: "spam" });
  const b = await receive("b", "<a>");
  expect(b.thread).not.toBe(a.thread);
  expect((await receive("c", "<a>")).thread).toBe(b.thread);
  store.patch({ uuids: [a.thread], folder: "inbox" });
  expect(store.thread(b.thread)?.message_count).toBe(3);
});

test("replay reconstructs push, key collisions and no id", async () => {
  const a = await receive("same");
  expect(await receive("same")).toEqual({ ...a, duplicate: true });
  const b = await receive("same", "", {}, "Another");
  expect(b.message).not.toBe(a.message);
  expect((await receive("same", "", {}, "Another")).duplicate).toBe(true);
  expect((await receive("")).duplicate).toBe(false);
  expect((await receive("")).duplicate).toBe(true);
  expect(readdirSync(join(dir, "inbox"))).toHaveLength(3);
});

for (const early of [true, false]) {
  test("SES local ids, self mail and late settlement, copy first " + early, async () => {
    const d = await draft();
    expect(store.threads({ view: "drafts" }).threads[0]?.draft_uuid).toBe(d.uuid);
    expect(store.sendsMail()).toBe(false);
    expect(
      await store.beginSend(d.uuid, d.revision, "local@example.com", raw("local@example.com")),
    ).toBe(true);
    expect(store.sendsMail()).toBe(true);
    expect(
      await store.beginSend(d.uuid, d.revision, "local@example.com", raw("local@example.com")),
    ).toBe(false);
    if (early) {
      await receive("answer", "<abc@eu-west-1.amazonses.com>");
      await receive("abc@email.amazonses.com");
      store.recover();
      expect(store.message(d.uuid)?.status).toBe("unknown");
    }
    store.settle(d.uuid, { status: "sent", sesId: "abc", visibleId: "abc@email.amazonses.com" });
    if (!early) {
      expect(store.thread(d.thread_uuid)?.folder).toBe("archive");
      await receive("abc@eu-west-1.amazonses.com");
      await receive("answer", "<abc@email.amazonses.com>");
    }
    expect(store.thread(d.thread_uuid)).toMatchObject({ message_count: 3, folder: "inbox" });
    store.patch({ uuids: [d.thread_uuid], folder: "trash" });
    await store.deleteThreads([d.thread_uuid]);
    expect(store.sendsMail()).toBe(true);
  });
}

test("draft revision, attachments, resend, sending from trash or spam", async () => {
  for (const folder of ["trash", "spam"] as const) {
    const d = await draft();
    const next = store.updateDraft(d.uuid, { ...d, subject: "Saved" });
    expect(next.revision).toBe(d.revision + 1);
    expect(() => store.updateDraft(d.uuid, d)).toThrow();
    await store.addAttachment(d.uuid, "a.txt", "text/plain", Buffer.from("data"));
    store.patch({ uuids: [d.thread_uuid], folder });
    await store.beginSend(d.uuid, next.revision, d.uuid, raw(d.uuid));
    expect(store.thread(d.thread_uuid)?.folder).toBe("archive");
    store.settle(d.uuid, { status: "failed", detail: "refused" });
    const copy = await store.resend(d.uuid);
    expect(copy.attachments).toHaveLength(1);
    expect((await store.resend(d.uuid)).uuid).toBe(copy.uuid);
    await store.deleteDraft(copy.uuid);
    expect((await store.resend(d.uuid)).uuid).not.toBe(copy.uuid);
  }
});

test("disk failure, orphan sweep, re-delivery, raw and purge", async () => {
  const stage = join(dir, "stage");
  rmSync(stage, { recursive: true });
  writeFileSync(stage, "blocked");
  expect(await receive("disk").catch((error: unknown) => error)).toBeInstanceOf(Error);
  expect(store.threads().threads).toHaveLength(0);
  rmSync(stage);
  await store.prepare();
  await store.files.put(raw("disk"), true);
  writeFileSync(join(stage, "inbox-abandoned"), "");
  await store.prepare();
  expect(readdirSync(join(dir, "inbox"))).toHaveLength(0);
  const a = await receive("disk");
  expect(await new Response(store.raw(a.message)).text()).toBe(raw("disk").toString());
  store.patch({ uuids: [a.thread], folder: "trash" });
  await receive("junk", "", { verdicts: { spam: "FAIL" } });
  clock.advance(29 * 86_400_000);
  const loop = createInboxPurge(store, {
    error: () => {
      throw new Error("purge");
    },
  });
  loop.start();
  expect(store.thread(a.thread)).not.toBeNull();
  clock.advance(86_400_000);
  await clock.whenSleeping();
  await loop.stop();
  expect(store.thread(a.thread)).toBeNull();
  expect(readdirSync(join(dir, "inbox"))).toHaveLength(0);
});

test("UTF-8, ISO-8859-2, HTML, Polish search and operators", async () => {
  const subject = "=?UTF-8?B?" + Buffer.from("Łódź\u202e").toString("base64") + "?=";
  const a = await deliver(
    raw("utf", subject, "Content-Type: text/html; charset=utf-8\r\n", "<p>Zażółć gęślą jaźń</p>"),
    { mailbox },
  );
  expect(store.message(a.message)?.subject).toBe("Łódź");
  for (const q of [
    "zazolc",
    "zażółć",
    "subject:lodz",
    "from:ana@example.org to:team is:unread before:2027-01-01 after:2025-01-01",
  ]) {
    expect(store.threads({ q }).threads).toHaveLength(1);
  }
  for (const q of ["to:ana", "has:attachment", "before:2025-01-01"]) {
    expect(store.threads({ q }).threads).toHaveLength(0);
  }
  expect(store.contacts("ana")[0]?.name).toBe("Ana");
  const iso = Buffer.concat([
    raw("iso", "ISO", "Content-Type: text/plain; charset=iso-8859-2\r\n", ""),
    Buffer.from([0xa3, 0xf3, 0x64, 0xbc]),
  ]);
  expect((await parseMime(iso)).text).toContain("Łódź");
});

test("hostile structure falls back to original, bounded references, inline ids", async () => {
  const bad = raw("bad", "bad", "X: y\r\n".repeat(60_000));
  const a = await deliver(bad, { mailbox });
  expect(store.message(a.message)?.status_detail).not.toBe("");
  expect(await new Response(store.raw(a.message)).text()).toBe(bad.toString());
  expect(
    (await parseMime(raw("x", "x", "References: " + "<id> ".repeat(5000) + "\r\n"))).references
      .length,
  ).toBeLessThanOrEqual(100);
  const multipart = "Content-Type: multipart/mixed; boundary=b\r\n";
  const part =
    "--b\r\nContent-Type: image/png\r\nContent-ID: <cid>\r\nContent-Disposition: inline; filename=a.png\r\n\r\ndata\r\n";
  expect(
    (await parseMime(raw("x", "x", multipart, part + "--b--"))).attachments[0]?.content_id,
  ).toBe("cid");
  expect((await parseMime(raw("x", "x", multipart, part.repeat(3000)))).failed).toBe(true);
  expect(
    (
      await parseMime(
        raw(
          "x",
          "x",
          multipart,
          Array.from(
            { length: 100 },
            (_, i) =>
              "--b" +
              (i || "") +
              "\r\nContent-Type: multipart/mixed; boundary=b" +
              (i + 1) +
              "\r\n\r\n",
          ).join(""),
        ),
      )
    ).failed,
  ).toBe(true);
});

test("imports use original dates and flags, never notify and only the same correspondent matches", async () => {
  const first = await deliver(raw("old", "Dates", "Date: Mon, 01 Jan 2001 00:00:00 +0000\r\n"), {
    mailbox,
    imported: true,
    read: true,
    starred: true,
  });
  expect(first.push).toBeNull();
  expect(store.thread(first.thread)).toMatchObject({
    last_message_at: "2001-01-01T00:00:00.000Z",
    unread_count: 0,
    is_starred: true,
  });
  const next = await deliver(raw("new", "AW: Dates"), {
    mailbox,
    imported: true,
    receivedAt: new Date("2001-01-02"),
  });
  expect(next.thread).toBe(first.thread);
  const different = await deliver(
    Buffer.from("From: someone@example.net\r\nSubject: Re: Dates\r\n\r\nReply"),
    { mailbox, imported: true, receivedAt: new Date("2001-01-03") },
  );
  expect(different.thread).not.toBe(first.thread);
});
test("concurrent delivery, mailbox conflicts and deletion", async () => {
  const copies = await Promise.all([receive("concurrent"), receive("concurrent")]);
  expect(copies.filter((a) => a.duplicate)).toHaveLength(1);
  expect(readdirSync(join(dir, "inbox"))).toHaveLength(1);
  expect(() => store.saveMailbox({ address: "ALIAS@example.com" })).toThrow();
  const other = store.saveMailbox({ address: "other@example.org" });
  await receive("concurrent", "", { mailbox: other.uuid });
  expect(store.threads({ mailbox }).threads).toHaveLength(1);
  expect(await store.deleteMailbox(mailbox).catch(String)).toContain("Mailbox in use");
  await store.deleteMailbox(mailbox, true);
  expect(store.mailboxFor(address)).toBeNull();
  expect(store.threads().threads[0]?.mailbox_uuid).toBe(other.uuid);
  expect(readdirSync(join(dir, "inbox"))).toHaveLength(1);
});
test("an accepted send can learn its SES id later, then bounce and return to the inbox", async () => {
  const d = await draft();
  await store.beginSend(d.uuid, d.revision, "first@example.com", raw("first@example.com"));
  store.settle(d.uuid, {
    status: "sent",
    refused: [{ address: "a@example.com", reason: "refused" }],
  });
  expect(store.message(d.uuid)?.refused).toHaveLength(1);
  const a = await receive("late", "<late-id@email.amazonses.com>");
  store.settle(d.uuid, {
    status: "sent",
    sesId: "late-id",
    visibleId: "late-id@eu-west-1.amazonses.com",
  });
  expect(store.thread(a.thread)?.uuid).toBe(d.thread_uuid);
  expect(store.message(d.uuid)?.refused).toHaveLength(1);
  expect(store.outbound("first@example.com")?.uuid).toBe(d.uuid);
  expect(store.outbound("late-id")?.uuid).toBe(d.uuid);
  store.patch({ uuids: [d.thread_uuid], folder: "archive", read: true });
  store.settle(d.uuid, { status: "bounced", detail: "permanent" });
  expect(store.thread(d.thread_uuid)).toMatchObject({
    send_problem: "bounced",
    folder: "inbox",
    unread_count: 1,
  });
});
test("attachments survive a forward and its replay, independent of the original", async () => {
  const data = raw(
    "attachment",
    "Files",
    "Content-Type: multipart/mixed; boundary=b\r\n",
    "--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=demo.txt\r\n\r\nbody\r\n--b--",
  );
  const a = await deliver(data, { mailbox });
  expect(store.threads({ q: "has:attachment" }).threads).toHaveLength(1);
  const d = await draft();
  const input = {
    mailbox,
    from: address,
    to: d.to,
    cc: [],
    bcc: [],
    subject: d.subject,
    html: d.html,
    uuid: crypto.randomUUID(),
    forward_message: a.message,
  };
  const [one, two] = await Promise.all([store.createDraft(input), store.createDraft(input)]);
  expect(one).toEqual(two);
  expect(store.threads({ view: "drafts", q: "has:attachment" }).threads).toHaveLength(1);
  store.patch({ uuids: [a.thread], folder: "trash" });
  await store.deleteThreads([a.thread]);
  expect(readdirSync(join(dir, "inbox"))).toHaveLength(1);
  const attachment = one.attachments[0]!;
  expect(await new Response(store.attachment(attachment.uuid).stream).text()).toContain("body");
  await store.deleteAttachment(one.uuid, attachment.uuid);
  expect(store.draft(one.uuid).revision).toBe(one.revision);
  expect(readdirSync(join(dir, "inbox"))).toHaveLength(0);
});

test("a restore hold leaves the draft unclaimed and no files behind", async () => {
  const d = await draft();
  placeRestoreHold(db, clock.now().toISOString());
  expect(
    await store
      .beginSend(d.uuid, d.revision, "id@example.com", raw("held"))
      .catch((error: unknown) => error),
  ).toMatchObject({ status: 503 });
  expect(store.sendsMail()).toBe(false);
  expect(store.draft(d.uuid)).toEqual(d);
  expect(readdirSync(join(dir, "inbox"))).toHaveLength(0);
});

test("recovery releases the mailbox of an interrupted import", async () => {
  const now = clock.now().toISOString();
  db.run(
    `INSERT INTO inbox_import_jobs(uuid,mailbox_id,status,host,username,folders_json,created_at,updated_at)
     SELECT ?,id,'running','imap.example.org','team','[]',?,? FROM inbox_mailboxes WHERE uuid=?`,
    [crypto.randomUUID(), now, now, mailbox],
  );
  expect(await store.deleteMailbox(mailbox, true).catch((error: unknown) => error)).toMatchObject({
    status: 409,
  });
  store.recover();
  await store.deleteMailbox(mailbox, true);
  expect(store.mailboxes()).toHaveLength(0);
});
