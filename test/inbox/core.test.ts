import { placeRestoreHold } from "@/settings/hold";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TestClock } from "@/test/server/fixture";
import { openDatabase } from "@/db/connection";
import { runMigrations, productionMigrations } from "@/db/migrations";
import { InboxStore } from "@/inbox/store";
import { createDelivery, ParserSlot } from "@/inbox/deliver";
import type { DeliveryMeta } from "@/inbox/deliver";
import { parseMime } from "@/inbox/mime";
import { createInboxPurge } from "@/inbox/purge";
import type { Draft } from "@/inbox/types";
import { must } from "@/invariant";
import { HttpError } from "@/server/response";
import { seenOf } from "@/test/inbox/wired";
import { endsWithParent } from "@/test/ends-with-parent";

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
const draftFields = () => ({
  mailbox,
  from: address,
  to: [{ address, name: "" }],
  cc: [],
  bcc: [],
  subject: "Invoice",
  html: "<p>Text</p>",
});
const draft = () => store.createDraft(draftFields());
const attach = (uuid: string, id: string = crypto.randomUUID()) =>
  store.addAttachment(store.uploadPlace(uuid, id), "a.txt", "text/plain", Buffer.from("a"));
const failed = (work: Promise<unknown>) => work.catch((error: unknown) => error);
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
      await store.beginSend(
        d.uuid,
        { revision: d.revision, attachments: [] },
        "local@example.com",
        raw("local@example.com"),
      ),
    ).toBe(true);
    expect(store.sendsMail()).toBe(true);
    expect(
      await store.beginSend(
        d.uuid,
        { revision: d.revision, attachments: [] },
        "local@example.com",
        raw("local@example.com"),
      ),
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
    store.endSend(d.uuid);
    await store.deleteThreads([d.thread_uuid]);
    expect(store.sendsMail()).toBe(true);
  });
}

test("a message a crash left sending never keeps its conversation from being deleted", async () => {
  const d = await draft();
  expect(await claimDraft(d)).toBe(true);
  store.patch({ uuids: [d.thread_uuid], folder: "trash" });
  const refused = await store.deleteThreads([d.thread_uuid]).catch((error: unknown) => error);
  expect(refused).toMatchObject({ status: 409 });
  // Another process on the same data, before it even looks at what was left behind.
  const next = new InboxStore(db, dir, clock);
  expect(next.message(d.uuid)?.status).toBe("sending");
  expect(await next.deleteThreads([d.thread_uuid])).toEqual({ changed: 1 });
});

test("draft revision, attachments, resend, sending from trash or spam", async () => {
  for (const folder of ["trash", "spam"] as const) {
    const d = await draft();
    const next = store.updateDraft(d.uuid, { ...d, subject: "Saved" });
    expect(next.revision).toBe(d.revision + 1);
    expect(() => store.updateDraft(d.uuid, d)).toThrow();
    const part = await store.addAttachment(
      store.uploadPlace(d.uuid, crypto.randomUUID()),
      "a.txt",
      "text/plain",
      Buffer.from("data"),
    );
    store.patch({ uuids: [d.thread_uuid], folder });
    await store.beginSend(
      d.uuid,
      { revision: next.revision, attachments: [part.uuid] },
      d.uuid,
      raw(d.uuid),
    );
    expect(store.thread(d.thread_uuid)?.folder).toBe("archive");
    store.settle(d.uuid, { status: "failed", detail: "refused" });
    const copy = await store.resend(d.uuid);
    expect(copy.attachments).toHaveLength(1);
    expect((await store.resend(d.uuid)).uuid).toBe(copy.uuid);
    await store.deleteDraft(copy.uuid, {
      revision: copy.revision,
      attachments: copy.attachments.map((file) => file.uuid),
    });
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
  expect((await receive("disk")).duplicate).toBe(false);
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
  expect(store.message(a.message)).toMatchObject({
    status_detail: "Unable to parse message",
    subject: "bad",
    from: { address: "ana@example.org" },
  });
  expect(store.body(a.message).rfc_message_id).toBe("bad");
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
  const excess = raw("limit@example.org", "Too many parts", multipart, part.repeat(3000));
  const over = await deliver(excess, { mailbox });
  expect(store.message(over.message)).toMatchObject({
    status_detail: "Unable to parse message",
    subject: "Too many parts",
    from: { address: "ana@example.org" },
  });
  expect(store.body(over.message).rfc_message_id).toBe("limit@example.org");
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
  await store.beginSend(
    d.uuid,
    { revision: d.revision, attachments: [] },
    "first@example.com",
    raw("first@example.com"),
  );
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
const begin = async (d: Draft, id: string) =>
  store.beginSend(d.uuid, { revision: d.revision, attachments: [] }, id, raw(id));
const refusal = { address: "a@example.com", reason: "550 no such user" };
for (const [what, outcome, problem] of [
  ["wasn't sent", { status: "failed", detail: "refused" }, "failed"],
  ["may not have been sent", { status: "unknown" }, "unknown"],
  ["wasn't sent to everyone", { status: "sent", refused: [refusal] }, "refused"],
] as const) {
  test(`a new message that ${what} comes to the inbox as unread, once`, async () => {
    const d = await draft();
    await begin(d, "trouble@example.com");
    expect(store.thread(d.thread_uuid)).toMatchObject({ folder: "archive", unread_count: 0 });
    store.settle(d.uuid, outcome);
    expect(store.threads({ view: "inbox" }).threads).toMatchObject([
      { uuid: d.thread_uuid, unread_count: 1, send_problem: problem },
    ]);

    store.patch({ uuids: [d.thread_uuid], folder: "archive", read: true });
    store.settle(d.uuid, outcome);
    // A notice that knows less, or adds a line, is no new trouble either.
    store.settle(d.uuid, { status: "unknown" });
    expect(store.thread(d.thread_uuid)).toMatchObject({
      folder: "archive",
      unread_count: 0,
      send_problem: problem,
    });
  });
}
test("a message that went out stays where it is, and one confirmed later loses its label", async () => {
  const [plain, late] = [await draft(), await draft()];
  await begin(plain, "plain@example.com");
  store.settle(plain.uuid, { status: "sent" });
  expect(store.thread(plain.thread_uuid)).toMatchObject({
    folder: "archive",
    unread_count: 0,
    send_problem: null,
  });
  await begin(late, "late@example.com");
  store.settle(late.uuid, { status: "unknown" });
  store.settle(late.uuid, { status: "sent", notes: ["a@example.com: a temporary problem"] });
  expect(store.thread(late.thread_uuid)).toMatchObject({ folder: "inbox", send_problem: null });
  store.patch({ uuids: [late.thread_uuid], folder: "archive", read: true });
  store.settle(late.uuid, { status: "sent" });
  expect(store.thread(late.thread_uuid)).toMatchObject({ folder: "archive", unread_count: 0 });
});
test("refusals the inbox already told of don't come back, and those SES's notice overtook still come", async () => {
  const [told, overtaken] = [await draft(), await draft()];
  await begin(told, "told@example.com");
  store.settle(told.uuid, { status: "unknown", refused: [refusal] });
  expect(store.thread(told.thread_uuid)).toMatchObject({ folder: "inbox", unread_count: 1 });
  store.patch({ uuids: [told.thread_uuid], folder: "archive", read: true });
  store.settle(told.uuid, { status: "sent" });
  expect(store.thread(told.thread_uuid)).toMatchObject({
    folder: "archive",
    unread_count: 0,
    send_problem: "refused",
  });

  await begin(overtaken, "overtaken@example.com");
  store.settle(overtaken.uuid, { status: "sent" });
  store.settle(overtaken.uuid, { status: "sent", refused: [refusal] });
  expect(store.thread(overtaken.thread_uuid)).toMatchObject({
    folder: "inbox",
    unread_count: 1,
    send_problem: "refused",
  });
});
test("a restart brings only the messages it interrupted to the inbox, once", async () => {
  const [before, cut] = [await draft(), await draft()];
  await begin(before, "before@example.com");
  store.settle(before.uuid, { status: "failed" });
  store.patch({ uuids: [before.thread_uuid], folder: "archive", read: true });
  const question = await receive("question");
  store.patch({ uuids: [question.thread], folder: "archive", read: true });
  const answer = await store.createDraft({ ...draftFields(), reply_to_message: question.message });
  await begin(cut, "cut@example.com");
  await begin(answer, "answer@example.com");
  const state = () =>
    [before.thread_uuid, cut.thread_uuid, question.thread].map((uuid) => {
      const thread = store.thread(uuid);
      return [thread?.folder, thread?.send_problem, thread?.messages.map((m) => m.is_read)];
    });
  store.recover();
  expect(state()).toEqual([
    ["archive", "failed", [true]],
    ["inbox", "unknown", [false]],
    ["inbox", "unknown", [true, false]],
  ]);
  store.patch({ uuids: [cut.thread_uuid, question.thread], folder: "archive", read: true });
  const settled = state();
  store.recover();
  expect(state()).toEqual(settled);
});
for (const spamFirst of [false, true]) {
  for (const [what, replies, other] of [
    ["one reply", 1, 0],
    ["two replies", 2, 0],
    ["a reply in each conversation", 1, 1],
  ] as const) {
    const which = spamFirst ? "older" : "newer";
    test(`a restart that merges the ${which} conversation out of spam keeps ${what}, the counts and both links`, async () => {
      const ids = spamFirst ? ["b", "a"] : ["a", "b"];
      const got = new Map<string, Awaited<ReturnType<typeof receive>>>();
      for (const id of ids) {
        got.set(id, await receive(id, "", {}, id));
      }
      const [a, b] = [must(got.get("a"), "a"), must(got.get("b"), "b")];
      const reply = async (message: string, id: string) =>
        begin(await store.createDraft({ ...draftFields(), reply_to_message: message }), id);
      for (let n = 0; n < replies; n++) {
        await reply(b.message, `to-b-${n}@example.com`);
      }
      for (let n = 0; n < other; n++) {
        await reply(a.message, `to-a-${n}@example.com`);
      }
      store.patch({ uuids: [b.thread], folder: "spam", read: true });
      await receive("c", "<a> <b>", {}, "c");
      store.patch({ uuids: [a.thread], folder: "archive", read: true });
      expect(store.thread(a.thread)?.uuid).not.toBe(store.thread(b.thread)?.uuid);

      store.recover();
      const survivor = spamFirst ? b.thread : a.thread;
      for (const link of [a.thread, b.thread]) {
        expect(store.thread(link)).toMatchObject({
          uuid: survivor,
          folder: "inbox",
          unread_count: replies + other,
          message_count: 3 + replies + other,
          send_problem: "unknown",
        });
      }
      expect(store.threads({ view: "inbox" }).threads.map(({ uuid }) => uuid)).toEqual([survivor]);
      const listed = store.mailboxes();
      expect(listed).toMatchObject([{ thread_count: 1, unread_count: 1 }]);
      store.recover();
      expect(store.mailboxes()).toEqual(listed);
    });
  }
}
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
      .beginSend(d.uuid, { revision: d.revision, attachments: [] }, "id@example.com", raw("held"))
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

test("the startup sweep preserves referenced files while dropping orphans", async () => {
  const a = await receive("keep");
  const d = await draft();
  const part = await store.addAttachment(
    store.uploadPlace(d.uuid, crypto.randomUUID()),
    "keep.txt",
    "text/plain",
    Buffer.from("keep"),
  );
  await store.files.put(raw("orphan"), true);
  await store.prepare();
  expect(readdirSync(join(dir, "inbox"))).toHaveLength(2);
  expect(await new Response(store.raw(a.message)).text()).toBe(raw("keep").toString());
  expect(await new Response(store.attachment(part.uuid).stream).text()).toBe("keep");
});

test("only one visible identity of the importing mailbox can become the reply sender", async () => {
  const support = "support@example.org";
  const tagged = "support+vip@example.org";
  store.saveMailbox(
    {
      aliases: [support, tagged].map((address) => ({ address, display_name: "Support" })),
    },
    mailbox,
  );
  store.saveMailbox({ address: "support+other@example.org" });
  const many = Array.from({ length: 250 }, (_, i) => `user${i}@example.org`);
  for (const [headers, expected] of [
    ["To: HELP <SUPPORT@EXAMPLE.ORG>\r\nCc: guest@example.com", support],
    [`To: ${support}\r\nDelivered-To: ${tagged}\r\nBcc: ${address}`, support],
    ["To: guest@example.com\r\nCc: support+case@example.org", support],
    [`To: guest@example.com\r\nCc: support+case@example.org, ${support}`, support],
    [`To: ${tagged}`, tagged],
    [`To: ${support}\r\nCc: ${tagged}`, address],
    [`To: ${support}, ${address}`, address],
    [`To: ${support}, ${many.join(", ")}, ${tagged}`, address],
    ["To: support+other@example.org", address],
    ["To: unknown@example.net", address],
    [`To: "${support}" <guest@example.com>`, address],
    ["To: sales . support @ example . org", address],
    [`To: undisclosed-recipients:;\r\nBcc: ${support}`, address],
    [`Delivered-To: ${support}\r\nX-Original-To: ${support}\r\nResent-To: ${support}`, address],
  ] as const) {
    const source = Buffer.from(
      `From: Ana <ana@example.org>\r\n${headers}\r\n\r\nForwarded message\r\nTo: ${support}`,
    );
    const copy = await deliver(source, { mailbox, imported: true });
    expect(store.message(copy.message)?.delivered_to, headers).toBe(expected);
  }
});

test("visible aliases never override delivery metadata, live mail, Sent or a duplicate", async () => {
  const visible = "support@example.org";
  const trusted = "billing@example.org";
  store.saveMailbox(
    {
      aliases: [visible, trusted].map((address) => ({ address, display_name: "" })),
    },
    mailbox,
  );
  for (const [meta, expected] of [
    [{}, address],
    [{ deliveredTo: address }, address],
    [{ imported: true, deliveredTo: address }, address],
    [{ imported: true, deliveredTo: "billing+case@example.org" }, trusted],
    [{ imported: true, direction: "outbound" }, ""],
  ] as const) {
    const source = Buffer.from(
      `To: ${visible}\r\nMessage-ID: <${crypto.randomUUID()}@example.org>\r\n\r\nHi`,
    );
    const first = await deliver(source, { mailbox, ...meta });
    const repeat = await deliver(source, { mailbox, imported: true });
    expect(repeat).toMatchObject({ duplicate: true, message: first.message, thread: first.thread });
    expect(store.message(first.message)?.delivered_to).toBe(expected);
  }
});

test("an explicit tagged alias remains a valid reply identity", async () => {
  const alias = "ana+team@example.com";
  store.saveMailbox({ aliases: [{ address: alias, display_name: "Team" }] }, mailbox);
  const received = await receive("tagged", "", { deliveredTo: alias });
  expect(store.message(received.message)?.delivered_to).toBe(alias);
  expect(
    (
      await store.createDraft({
        ...draftFields(),
        uuid: crypto.randomUUID(),
        from: alias,
        reply_to_message: received.message,
      })
    ).from,
  ).toBe(alias);
});

test("spam stays out of contacts and subject fallback until restored", async () => {
  const a = await receive("spam", "", { verdicts: { spam: "FAIL" } });
  expect(store.contacts("ana")).toEqual([]);
  store.patch({ uuids: [a.thread], folder: "inbox" });
  expect(store.contacts("ana")).toEqual([{ address: "ana@example.org", name: "Ana" }]);
  store.patch({ uuids: [a.thread], folder: "spam" });
  const b = await receive(
    "new",
    "",
    { verdicts: { dmarc: "FAIL", policy: "none" } },
    "Re: Invoice",
  );
  expect(b.thread).not.toBe(a.thread);
  expect(store.thread(b.thread)?.folder).toBe("inbox");
});

test("a reply draft and a restored thread outlive the old trash deadline", async () => {
  const a = await receive("old"),
    b = await receive("restore");
  store.patch({ uuids: [a.thread, b.thread], folder: "trash" });
  clock.advance(29 * 86_400_000);
  store.patch({ uuids: [b.thread], folder: "archive" });
  const reply = await store.createDraft({
    ...draftFields(),
    uuid: crypto.randomUUID(),
    reply_to_message: a.message,
  });
  clock.advance(86_400_000);
  const loop = createInboxPurge(store, {
    error: () => {
      throw new Error("purge");
    },
  });
  loop.start();
  await clock.whenSleeping();
  await loop.stop();
  expect(store.draft(reply.uuid)).toEqual(reply);
  expect(store.thread(b.thread)?.folder).toBe("archive");
});

test("a second merge keeps old notification links pointed at the survivor", async () => {
  const a = await receive("first"),
    b = await receive("second"),
    c = await receive("third");
  await receive("link", "<second> <third>");
  await receive("another", "<first> <second>");
  for (const old of [b, c]) {
    expect(store.thread(old.thread)?.uuid).toBe(a.thread);
  }
});

test("an attachment id settled while its file is being written keeps that outcome", async () => {
  const d = await draft();
  const add = (id: string, name: string) =>
    store.addAttachment(store.uploadPlace(d.uuid, id), name, "text/plain", Buffer.from(name));
  const [twice, removed] = [crypto.randomUUID(), crypto.randomUUID()];
  const [first, second] = await Promise.all([add(twice, "a.txt"), add(twice, "b.txt")]);
  expect(second).toEqual(first);
  const late = add(removed, "c.txt").catch((error: unknown) => error);
  await store.deleteAttachment(d.uuid, removed);
  expect(await late).toMatchObject({ status: 409 });
  expect(store.draft(d.uuid).attachments).toEqual([first]);
  expect(readdirSync(join(dir, "inbox"))).toHaveLength(1);
});

test("work that began on a draft never lands on a later one with the same id", async () => {
  const d = await draft();
  const put = (name: string) =>
    store.addAttachment(
      store.uploadPlace(d.uuid, crypto.randomUUID()),
      name,
      "text/plain",
      Buffer.from(name),
    );
  await put("a.txt");
  const late = failed(put("late.txt"));
  const copy = failed(store.createDraft({ ...draftFields(), forward_message: d.uuid }));
  const seen = store.draft(d.uuid);
  const gone = store.deleteDraft(d.uuid, {
    revision: seen.revision,
    attachments: seen.attachments.map((file) => file.uuid),
  });
  const again = await store.createDraft({ ...draftFields(), uuid: d.uuid });
  await gone;
  expect(again.uuid).toBe(d.uuid);
  expect(await late).toMatchObject({ status: 404 });
  expect(await copy).toMatchObject({ status: 404 });
  expect(store.draft(d.uuid).attachments).toEqual([]);
  expect(store.threads({ view: "drafts" }).threads).toHaveLength(1);
  expect(() => store.updateDraft(d.uuid, seen)).toThrow("Draft changed");
  expect(readdirSync(join(dir, "inbox"))).toEqual([]);
});

test("an upload whose draft is gone is 404, whatever became of its attachment id since", async () => {
  const other = await draft();
  for (const change of [
    (uuid: string, id: string) => store.deleteAttachment(uuid, id),
    (_: string, id: string) => attach(other.uuid, id),
    (uuid: string, id: string) => attach(uuid, id),
  ]) {
    const d = await draft();
    const id = crypto.randomUUID();
    const place = store.uploadPlace(d.uuid, id);
    const late = () => failed(store.addAttachment(place, "a.txt", "text/plain", Buffer.from("a")));
    const writing = late();
    const gone = store.deleteDraft(d.uuid, { revision: d.revision, attachments: [] });
    await store.createDraft({ ...draftFields(), uuid: d.uuid });
    await change(d.uuid, id);
    expect(await writing).toMatchObject({ status: 404 });
    expect(await late()).toMatchObject({ status: 404 });
    await gone;
  }
});

test("a copy whose source is deleted while its files are copied is 404", async () => {
  const d = await draft();
  for (let n = 0; n < 4; n++) {
    await attach(d.uuid);
  }
  const seen = store.draft(d.uuid);
  const copy = failed(store.createDraft({ ...draftFields(), forward_message: d.uuid }));
  await store.deleteDraft(d.uuid, seenOf(seen));
  expect(await copy).toMatchObject({ status: 404 });
  expect(readdirSync(join(dir, "inbox"))).toEqual([]);
});

test("a send whose files go away says what became of its draft", async () => {
  const claim = async (change: (d: Draft) => Promise<unknown>) => {
    const empty = await draft();
    await attach(empty.uuid);
    const d = store.draft(empty.uuid);
    const source = async function* () {
      yield Buffer.from("x");
      await change(d);
      throw new HttpError(400, "missing");
    };
    return failed(store.beginSend(d.uuid, seenOf(d), d.uuid, source()));
  };
  const remove = (d: Draft) => store.deleteAttachment(d.uuid, d.attachments[0]!.uuid);
  expect(await claim((d) => store.deleteDraft(d.uuid, seenOf(d)))).toMatchObject({ status: 404 });
  expect(await claim(remove)).toMatchObject({ status: 409 });
  expect(await claim(async () => {})).toMatchObject({ status: 400 });
  expect(store.sendsMail()).toBe(false);
});

test("Send again never links a later draft with the id of the message it copies", async () => {
  const d = await draft();
  const place = store.uploadPlace(d.uuid, crypto.randomUUID());
  const part = await store.addAttachment(place, "a.txt", "text/plain", Buffer.from("a"));
  const seen = { revision: d.revision, attachments: [part.uuid] };
  await store.beginSend(d.uuid, seen, d.uuid, raw(d.uuid));
  store.settle(d.uuid, { status: "failed" });
  store.endSend(d.uuid);
  store.patch({ uuids: [d.thread_uuid], folder: "trash" });
  const copy = failed(store.resend(d.uuid));
  const gone = store.deleteThreads([d.thread_uuid]);
  await store.createDraft({ ...draftFields(), uuid: d.uuid });
  expect(await gone).toEqual({ changed: 1 });
  expect(await copy).toMatchObject({ status: 404 });
  expect(store.threads({ view: "drafts" }).threads).toHaveLength(1);
});

test("a claim rejects stale text and changed attachments even with the same count", async () => {
  const d = await draft();
  const next = store.updateDraft(d.uuid, { ...d, subject: "edited" });
  const claim = (revision: number, parts: Array<string>) =>
    store.beginSend(d.uuid, { revision, attachments: parts }, "new@example.org", raw("outgoing"));
  expect(await claim(d.revision, []).catch((error: unknown) => error)).toMatchObject({
    status: 409,
  });
  const file = () =>
    store.addAttachment(
      store.uploadPlace(d.uuid, crypto.randomUUID()),
      "a.txt",
      "text/plain",
      Buffer.from("content"),
    );
  const a = await file();
  expect(await claim(next.revision, []).catch((error: unknown) => error)).toMatchObject({
    status: 409,
  });
  await store.deleteAttachment(d.uuid, a.uuid);
  const b = await file();
  expect(await claim(next.revision, [a.uuid]).catch((error: unknown) => error)).toMatchObject({
    status: 409,
  });
  expect(store.sendsMail()).toBe(false);
  expect(store.draft(d.uuid).revision).toBe(next.revision);
  const c = await file();
  expect(
    await claim(next.revision, [b.uuid, b.uuid]).catch((error: unknown) => error),
  ).toMatchObject({ status: 409 });
  expect(await claim(next.revision, [c.uuid, b.uuid])).toBe(true);
  expect(await claim(0, [])).toBe(false);
  store.settle(d.uuid, { status: "sent" });
  for (const status of ["unknown", "failed"] as const) {
    expect(store.settle(d.uuid, { status }).status).toBe("sent");
  }
});

const bad = () =>
  deliver(raw("shared", "Subject", "", "untrusted"), {
    mailbox,
    verdicts: { dmarc: "FAIL", policy: "reject" },
  });
const good = () =>
  deliver(raw("shared", "Subject", "", "trusted"), { mailbox, verdicts: { dmarc: "PASS" } });

for (const order of ["bad first", "good first", "together"]) {
  test("a verdict cannot swallow a good copy, " + order, async () => {
    const [a, b] =
      order === "together"
        ? await Promise.all([bad(), good()])
        : order === "bad first"
          ? ([await bad(), await good()] as const)
          : await good().then(async (accepted) => [await bad(), accepted] as const);
    expect(b.duplicate).toBe(false);
    expect(b.push).not.toBeNull();
    expect(a.push).toBeNull();
    expect(store.threads().threads.map((t) => t.uuid)).toEqual([b.thread]);
    expect(store.body(b.message).text_body.trim()).toBe("trusted");
    if (order === "bad first" || !a.duplicate) {
      expect(store.thread(a.thread)?.folder).toBe("spam");
      expect(store.body(a.message).text_body.trim()).toBe("untrusted");
      expect(a.thread).not.toBe(b.thread);
    } else {
      expect(a.message).toBe(b.message);
    }
    const files = readdirSync(join(dir, "inbox"));
    expect((await bad()).duplicate).toBe(true);
    expect((await bad()).push).toBeNull();
    expect((await good()).duplicate).toBe(true);
    expect(readdirSync(join(dir, "inbox"))).toEqual(files);
    for (const folder of ["spam", "trash"] as const) {
      store.patch({ uuids: [b.thread], folder });
      expect(await good()).toMatchObject({ message: b.message, duplicate: true, push: null });
    }
  });
}

for (const [failure, code] of [
  ["throws", "throw new Error()"],
  ["exits", "process.exit(0)"],
  ["hangs", "setInterval(()=>{},1000)"],
] as const) {
  test("a parser that " + failure + " stores the original with safe headers", async () => {
    const input = raw("lost@example.org", "Saved");
    const delivery = createDelivery(store, endsWithParent(process.execPath, "-e", code))(input, {
      mailbox,
    });
    if (failure === "hangs") {
      await clock.whenSleeping();
      clock.advance(30_000);
    }
    const message = (await delivery).message;
    expect(store.message(message)).toMatchObject({
      subject: "Saved",
      from: { address: "ana@example.org" },
      status_detail: "Unable to parse message",
    });
    expect(store.body(message).rfc_message_id).toBe("lost@example.org");
    expect(await new Response(store.raw(message)).text()).toBe(input.toString());
    expect(clock.sleeping).toBe(0);
  });
}

test("spam moved to trash remains isolated until an explicit restore", async () => {
  const real = await receive("real");
  for (const folder of ["archive", "inbox", null] as const) {
    const junk = await receive(
      crypto.randomUUID(),
      "<real>",
      { verdicts: { spam: "FAIL" } },
      "Re: Invoice",
    );
    store.patch({ uuids: [junk.thread], folder: "trash" });
    const reopened = new InboxStore(db, dir, clock);
    expect(reopened.thread(junk.thread)?.folder).toBe("trash");
    expect(reopened.thread(real.thread)?.uuid).not.toBe(junk.thread);
    expect((await receive(crypto.randomUUID(), "<real>")).thread).toBe(real.thread);
    if (folder) {
      reopened.patch({ uuids: [junk.thread], folder });
      expect(reopened.thread(junk.thread)?.uuid).toBe(real.thread);
    } else {
      expect(await reopened.deleteThreads([junk.thread])).toEqual({ changed: 1 });
      expect(reopened.thread(real.thread)?.folder).toBe("inbox");
    }
  }
  const isolated = await receive("unique", "", { verdicts: { spam: "FAIL" } }, "Other");
  store.patch({ uuids: [isolated.thread], folder: "trash" });
  expect((await receive("clean", "", {}, "Re: Other")).thread).not.toBe(isolated.thread);
});

test("id spelling survives replies and comments never link unrelated mail", async () => {
  const id = "CAF+AbCdEfGh=XyZ@mail.example.org";
  const original = await deliver(
    raw(
      "",
      "Original",
      "Message-ID: <" +
        id +
        "> (added by postmaster@example.org)\r\nReferences: <Prior@x> (was cut by gateway)\r\n",
    ),
    { mailbox },
  );
  const reply = await store.createDraft({ ...draftFields(), reply_to_message: original.message });
  expect(store.body(reply.uuid)).toMatchObject({
    in_reply_to: id,
    references_json: JSON.stringify(["Prior@x", id]),
  });
  const one = await deliver(
    raw(
      "one",
      "Answer",
      "In-Reply-To: Your message of Mon, 1 Dec 2025 <" + id.toLowerCase() + ">\r\n",
    ),
    { mailbox },
  );
  expect(one.thread).toBe(original.thread);
  const two = await deliver(
    raw(
      "two",
      "Another",
      "In-Reply-To: Your message of Mon, 1 Dec 2025 <other@x>\r\nReferences: <different@x> (was cut by gateway)\r\n",
    ),
    { mailbox },
  );
  expect(two.thread).not.toBe(one.thread);
  expect(store.body(two.message).in_reply_to).toBe("other@x");
  const parsed = await parseMime(
    raw(
      "",
      "Third",
      "Message-ID: bare@x\r\nIn-Reply-To: words only\r\nReferences: text (comment <fake@x>) <Yes@x>\r\n",
    ),
  );
  expect(parsed).toMatchObject({ id: "bare@x", inReplyTo: "", references: ["Yes@x"] });
  const d = await draft();
  await store.beginSend(
    d.uuid,
    { revision: d.revision, attachments: [] },
    "Local@Example.org",
    raw("Local@Example.org"),
  );
  store.settle(d.uuid, { status: "sent", visibleId: "SesId@email.amazonses.com", sesId: "SesId" });
  expect(store.body(d.uuid)).toMatchObject({
    rfc_message_id: "SesId@email.amazonses.com",
    sent_message_id: "Local@Example.org",
  });
  expect(store.outbound("local@example.org")?.uuid).toBe(d.uuid);
});

test("blank alternative uses HTML for search and preview, and a NUL cannot reach FTS", async () => {
  const a = await deliver(
    raw(
      "alt",
      "Alternative",
      "Content-Type: multipart/alternative; boundary=b\r\n",
      "--b\r\nContent-Type: text/plain\r\n\r\n  \r\n--b\r\nContent-Type: text/html\r\n\r\n<p>Findable</p>\r\n--b--",
    ),
    { mailbox },
  );
  expect(a.push?.snippet).toBe("Findable");
  expect(store.threads({ q: "Findable" }).threads).toHaveLength(1);
  expect(store.threads({ q: "Findable\0" }).threads).toEqual([]);
});

const image = (cid: string, size: number) =>
  "--b\r\nContent-Type: image/png\r\nContent-ID: <" +
  cid +
  ">\r\nContent-Disposition: inline; filename=logo.png\r\n\r\n" +
  "x".repeat(size) +
  "\r\n";

test("inline signature logos, image budget and virus download refusal", async () => {
  const related = "Content-Type: multipart/related; boundary=b\r\n";
  const html =
    '--b\r\nContent-Type: text/html\r\n\r\n<img src="cid:logo"><img src="cid:extra">\r\n';
  const logo = await deliver(raw("logo", "Logo", related, html + image("logo", 10) + "--b--"), {
    mailbox,
  });
  expect(store.thread(logo.thread)?.has_attachments).toBe(false);
  expect(store.threads({ q: "has:attachment" }).threads).toHaveLength(0);
  const large = await deliver(
    raw(
      "budget",
      "Photos",
      related,
      html + image("logo", 6 * 1024 * 1024) + image("extra", 6 * 1024 * 1024) + "--b--",
    ),
    { mailbox },
  );
  expect(store.attachments(large.message).map((p) => p.disposition)).toEqual([
    "embedded",
    "inline",
  ]);
  const virus = await deliver(raw("bad", "Virus", related, html + image("logo", 10) + "--b--"), {
    mailbox,
    verdicts: { virus: "FAIL" },
  });
  const part = store.message(virus.message)!.attachments[0]!;
  expect(() => store.attachment(part.uuid)).toThrow();
});

test("raw byte and address limits apply before the store writes", async () => {
  expect(
    await deliver(new Uint8Array(40 * 1024 * 1024 + 1), { mailbox }).catch(
      (error: unknown) => error,
    ),
  ).toBeInstanceOf(RangeError);
  expect(store.threads().threads).toEqual([]);
  const recipients = Array.from({ length: 300 }, (_, i) => "person" + i + "@example.org");
  expect(
    (await parseMime(raw("to", "People", "Cc: " + recipients.join(", ") + "\r\n"))).cc,
  ).toHaveLength(250);
});

test("the backup hashes cover compressed originals, uploads, forward and resend copies", async () => {
  const input = raw(
    "file",
    "Files",
    "Content-Type: multipart/mixed; boundary=b\r\n",
    "--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=demo.txt\r\n\r\nbody\r\n--b--",
  );
  const inbound = await deliver(input, { mailbox });
  const d = await store.createDraft({ ...draftFields(), forward_message: inbound.message });
  const part = await store.addAttachment(
    store.uploadPlace(d.uuid, crypto.randomUUID()),
    "more.txt",
    "text/plain",
    Buffer.from("more"),
  );
  await store.beginSend(
    d.uuid,
    { revision: d.revision, attachments: [d.attachments[0]!.uuid, part.uuid] },
    "send@example.org",
    raw("outgoing"),
  );
  store.settle(d.uuid, { status: "failed" });
  await store.resend(d.uuid);
  const manifest = db
    .query<{ file: string; sha256: string }, []>(
      `SELECT raw_file file,raw_file_sha256 sha256 FROM inbox_messages WHERE raw_file IS NOT NULL
 UNION ALL SELECT file,sha256 FROM inbox_attachments`,
    )
    .all();
  expect(manifest).toHaveLength(7);
  expect(manifest.map((r) => r.file).sort()).toEqual(readdirSync(join(dir, "inbox")).sort());
  for (const { file, sha256 } of manifest) {
    expect(sha256).toBe(Bun.SHA256.hash(await Bun.file(join(dir, "inbox", file)).bytes(), "hex"));
  }
});

const report = (subject: string, parts = 1) =>
  Buffer.from(
    "From: Ana <ana@example.org>\r\nMessage-ID: <report@example.org>\r\n" +
      ("X-Padding: " + "x".repeat(800) + "\r\n").repeat(45) +
      "Subject: " +
      subject +
      "\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n" +
      ("--b\r\nContent-Type: text/plain\r\n\r\n" + subject + "\r\n").repeat(parts) +
      "--b--\r\n",
  );
const failedParser = () => createDelivery(store, [process.execPath, "-e", "process.exit(1)"]);

test("partial headers never discard a distinct over-limit report", async () => {
  for (const subject of ["first", "second"]) {
    const source = report(subject, 520);
    const result = await deliver(source, { mailbox });
    expect(result.duplicate).toBe(false);
    expect(store.message(result.message)?.status_detail).toBe("Unable to parse message");
    expect(await new Response(store.raw(result.message)).bytes()).toEqual(new Uint8Array(source));
    expect(await deliver(source, { mailbox })).toMatchObject({
      duplicate: true,
      message: result.message,
    });
  }
});
for (const failedFirst of [true, false]) {
  test("raw replay across a parser failure, failure first " + failedFirst, async () => {
    const prior = await deliver(report("Earlier"), { mailbox });
    const source = report("Once");
    const rejected = { mailbox, verdicts: { spam: "FAIL" } };
    const bad = await (failedFirst ? failedParser() : deliver)(source, rejected);
    const first = await (failedFirst ? failedParser() : deliver)(source, { mailbox });
    expect(first.message).not.toBe(bad.message);
    expect(first.message).not.toBe(prior.message);
    store = new InboxStore(db, dir, clock);
    await store.prepare();
    const retry = failedFirst ? createDelivery(store) : failedParser();
    expect(await retry(source, { mailbox })).toMatchObject({
      duplicate: true,
      message: first.message,
    });
    expect(await retry(source, rejected)).toMatchObject({
      duplicate: true,
      message: bad.message,
      push: null,
    });
  });
}
test("a transport variant stays a replay when the parser later fails", async () => {
  const first = await deliver(report("Variant"), { mailbox });
  const source = Buffer.concat([Buffer.from("Received: by example.org\r\n"), report("Variant")]);
  for (const attempt of [deliver, failedParser()]) {
    expect(await attempt(source, { mailbox })).toMatchObject({
      duplicate: true,
      message: first.message,
    });
  }
});

const claimDraft = (d: { uuid: string; revision: number }) =>
  store.beginSend(
    d.uuid,
    { revision: d.revision, attachments: [] },
    "Local@example.com",
    raw("Local@example.com"),
  );
const notice = { status: "sent", sesId: "Final", visibleId: "Final@email.amazonses.com" } as const;
for (const status of ["unknown", "sent"] as const) {
  for (const early of [true, false]) {
    test(
      "SES and SMTP merge refusals and ids, SMTP " + status + ", notice first " + early,
      async () => {
        const d = await draft();
        await claimDraft(d);
        const smtp = { status, refused: [{ address: "a@example.com", reason: "refused" }] };
        for (const event of early ? [notice, smtp, smtp] : [smtp, notice, notice]) {
          store.settle(d.uuid, event);
        }
        expect(store.message(d.uuid)).toMatchObject({ status: "sent", refused: smtp.refused });
        expect(store.outbound("Final")?.uuid).toBe(d.uuid);
        expect(store.body(d.uuid)).toMatchObject({
          rfc_message_id: notice.visibleId,
          sent_message_id: "Local@example.com",
        });
        store.settle(d.uuid, { status: "bounced", detail: "permanent" });
        store.patch({ uuids: [d.thread_uuid], folder: "archive", read: true });
        const extra = { address: "b@example.com", reason: "also refused" };
        store.settle(d.uuid, { status, refused: [extra], visibleId: "Local@example.com" });
        expect(store.message(d.uuid)).toMatchObject({
          status: "bounced",
          status_detail: "permanent",
          refused: [...smtp.refused, extra],
          is_read: true,
        });
        expect(store.thread(d.thread_uuid)?.folder).toBe("archive");
        expect(store.body(d.uuid).rfc_message_id).toBe(notice.visibleId);
      },
    );
  }
}

test("a transferred alias invalidates a claim while its raw file is staged", async () => {
  const from = "alias@example.com";
  const d = await store.createDraft({ ...draftFields(), from });
  const result = claimDraft(d).catch((error: unknown) => error);
  store.saveMailbox({ aliases: [] }, mailbox);
  store.saveMailbox({ address: from });
  expect(await result).toMatchObject({ status: 409 });
  expect(store.draft(d.uuid)).toEqual(d);
  expect(store.sendsMail()).toBe(false);
  expect(readdirSync(join(dir, "inbox"))).toEqual([]);
});

test("recreating a draft UUID rejects old claims before and during staging", async () => {
  const original = await draft();
  const saved = store.updateDraft(original.uuid, { ...original, subject: "edited" });
  const pending = claimDraft(saved).catch((error: unknown) => error);
  await store.deleteDraft(saved.uuid, { revision: saved.revision, attachments: [] });
  const replacement = await store.createDraft({
    ...draftFields(),
    uuid: original.uuid,
    subject: "replacement",
  });
  const next = store.updateDraft(replacement.uuid, { ...replacement, subject: "new edit" });
  expect(await pending).toMatchObject({ status: 409 });
  expect(replacement.revision).toBeGreaterThan(saved.revision);
  for (const old of [original, saved, replacement]) {
    expect(await claimDraft(old).catch((error: unknown) => error)).toMatchObject({ status: 409 });
  }
  expect(store.draft(next.uuid)).toEqual(next);
  expect(await claimDraft(next)).toBe(true);
});

test("mixed-case To matches the contact and the reply subject", async () => {
  const d = await store.createDraft({
    ...draftFields(),
    to: [{ address: "Ana@EXAMPLE.org", name: "Ana" }],
  });
  await claimDraft(d);
  store.settle(d.uuid, notice);
  const reply = await receive("reply", "", {}, "Re: Invoice");
  expect(store.contacts("ana")).toEqual([{ address: "ana@example.org", name: "Ana" }]);
  expect(reply.thread).toBe(d.thread_uuid);
});

test("a pending reply uses the late SES id and rejects a stale built source", async () => {
  const parent = await draft();
  await claimDraft(parent);
  store.settle(parent.uuid, { status: "unknown" });
  const d = await store.createDraft({ ...draftFields(), reply_to_message: parent.uuid });
  expect(store.body(d.uuid).in_reply_to).toBe("Local@example.com");
  store.settle(parent.uuid, notice);
  expect(store.body(d.uuid)).toMatchObject({
    in_reply_to: notice.visibleId,
    references_json: JSON.stringify([notice.visibleId]),
  });
  expect(await claimDraft(d).catch((error: unknown) => error)).toMatchObject({ status: 409 });
  const current = store.draft(d.uuid);
  expect(
    await store.beginSend(
      d.uuid,
      { revision: current.revision, attachments: [] },
      "reply@example.com",
      raw(
        "reply@example.com",
        "Re: Invoice",
        "In-Reply-To: <" + store.body(d.uuid).in_reply_to + ">\r\n",
      ),
    ),
  ).toBe(true);
  expect(await new Response(store.raw(d.uuid)).text()).toContain(
    "In-Reply-To: <" + notice.visibleId + ">",
  );
});

test("search pages past 4096 matches with tied dates", () => {
  db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4101)
INSERT INTO inbox_threads(id,uuid,mailbox_id,subject,normalized_subject,folder,message_count,last_message_at,created_at,updated_at)
SELECT i,'thread'||i,1,'Sample','sample','inbox',1,'2026-01-01T00:00:00.000Z','2026','2026' FROM n`);
  db.run(`INSERT INTO inbox_messages(uuid,thread_id,mailbox_id,direction,status,is_read,from_address,from_name,to_json,cc_json,bcc_json,subject,snippet,text_body,html_body,dedupe_key,message_at,created_at,updated_at)
SELECT uuid,id,mailbox_id,'inbound','received',1,'ana@example.org','Ana','[]','[]','[]',subject,'','example','','key'||id,last_message_at,created_at,updated_at FROM inbox_threads`);
  const query = { q: "example", mailbox, limit: 100 };
  let page = store.threads(query);
  const results = page.threads.map((t) => t.uuid);
  while (page.next && results.length <= 4101) {
    page = store.threads({ ...query, before: page.next });
    results.push(...page.threads.map((t) => t.uuid));
  }
  expect(results).toEqual(Array.from({ length: 4101 }, (_, i) => "thread" + (4101 - i)));
  expect(page.next).toBeNull();
});

test("a spam-only replay keeps its verdict key, restoring from trash adds the contact", async () => {
  const verdict = { verdicts: { spam: "FAIL" } };
  const first = await receive("junk", "", verdict);
  expect(await receive("junk", "", verdict)).toEqual({ ...first, duplicate: true });
  store.patch({ uuids: [first.thread], folder: "trash" });
  expect(store.contacts("ana")).toEqual([]);
  store.patch({ uuids: [first.thread], folder: "archive" });
  expect(store.contacts("ana")).toEqual([{ address: "ana@example.org", name: "Ana" }]);
});

test("delivery identity ignores the case of the Message-ID", async () => {
  const first = await receive("MiXeD@Example.org");
  expect(await receive("mixed@example.org")).toEqual({ ...first, duplicate: true });
  expect(store.body(first.message).rfc_message_id).toBe("MiXeD@Example.org");
});

test("an image-only alternative with a blank text part has no truncation notice", async () => {
  const input = raw(
    "image-only",
    "Image",
    "Content-Type: multipart/alternative; boundary=b\r\n",
    '--b\r\nContent-Type: text/plain\r\n\r\n   \r\n\r\n--b\r\nContent-Type: text/html\r\n\r\n<img src="cid:image">\r\n--b--',
  );
  const { message } = await deliver(input, { mailbox });
  expect(store.body(message).html_body).toContain("cid:image");
  expect(store.message(message)?.status_detail).toBe("");
});

test("unmatched opening parentheses keep real ids while nested comments hide theirs", async () => {
  const first = await receive("Real@example.org");
  const reply = await deliver(
    raw(
      "answer",
      "Other",
      'In-Reply-To: Your "hi :(" mail <Real@example.org>\r\nReferences: :( (see <fake@x> (or <other@x>)) <Prior@x>\r\n',
    ),
    { mailbox },
  );
  expect(reply.thread).toBe(first.thread);
  expect(store.body(reply.message)).toMatchObject({
    in_reply_to: "Real@example.org",
    references_json: '["Prior@x"]',
  });
});

test("an id matching the generated key of another reused id cannot block delivery", async () => {
  const second = report("Second");
  await deliver(report("First"), { mailbox });
  await receive("report@example.org#sha256:" + Bun.SHA256.hash(second, "hex"));
  const result = await deliver(second, { mailbox });
  expect(result.duplicate).toBe(false);
  expect(await failedParser()(second, { mailbox })).toMatchObject({
    duplicate: true,
    message: result.message,
  });
  expect(await new Response(store.raw(result.message)).bytes()).toEqual(new Uint8Array(second));
});

const folded = ("x".repeat(70) + "\r\n ").repeat(29) + "x".repeat(69);
for (const [label, subjects, display] of [
  ["tabs", ["Order 1\t23", "Order 12\t3"], "Order 123"],
  [
    "folded subject suffix",
    [folded + "A", folded + "B"],
    folded.replaceAll("\r\n", "").slice(0, 2000),
  ],
] as const) {
  test("a reused id retains both reports when display cleanup hides " + label, async () => {
    const ids = new Set<string>();
    for (const [i, subject] of subjects.entries()) {
      const input = raw(
        "order@example.org",
        subject,
        "Date: Tue, 1 Dec 2026 10:00:00 +0000\r\n",
        "report " + i,
      );
      const result = await deliver(input, { mailbox });
      expect(result.duplicate).toBe(false);
      expect(store.message(result.message)).toMatchObject({ subject: display, status_detail: "" });
      expect(await new Response(store.raw(result.message)).text()).toBe(input.toString());
      expect(await deliver(input, { mailbox })).toMatchObject({
        duplicate: true,
        message: result.message,
      });
      ids.add(result.message);
    }
    expect(ids.size).toBe(2);
  });
}

test("a failed stdout read holds the parser slot until the killed child exits", async () => {
  const slot = new ParserSlot();
  const stopped = new InboxStore(db, dir, clock);
  const killed = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<number>();
  const broken = createDelivery(
    stopped,
    () => ({
      pid: process.pid,
      exitCode: null,
      exited: exited.promise,
      stdout: new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
          controller.error(new Error("stdout read failed"));
        },
      }),
      kill() {
        killed.resolve();
      },
    }),
    slot,
  );
  const first = broken(raw("broken"), { mailbox, imported: true }).catch((error: unknown) => error);
  const next = createDelivery(store, undefined, slot);
  let started = false;
  class Waiting extends Blob {
    override arrayBuffer() {
      started = true;
      return super.arrayBuffer();
    }
  }
  const second = next(new Waiting([raw("waiting")]), { mailbox });
  await killed.promise;
  stopped.stop();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  const startedBeforeExit = started;
  exited.resolve(137);
  expect(await first).toMatchObject({ status: 503 });
  expect((await second).push?.subject).toBe("Invoice");
  expect(startedBeforeExit).toBe(false);
  expect(started).toBe(true);
});

const multipartReport = (
  text: string,
  html: string,
  attachment: string,
  boundary = "a",
  encoded = false,
) =>
  raw(
    "reused@example.org",
    "Report",
    "Content-Type: multipart/mixed; boundary=" + boundary + "\r\n",
    ["text/plain", "text/html", "application/octet-stream"]
      .map((type, i) => {
        const body = [text, html, attachment][i]!;
        return (
          "--" +
          boundary +
          "\r\nContent-Type: " +
          type +
          "\r\n" +
          (i === 2 ? "Content-Disposition: attachment; filename=x.bin\r\n" : "") +
          (encoded ? "Content-Transfer-Encoding: base64\r\n" : "") +
          "\r\n" +
          (encoded ? Buffer.from(body).toString("base64") : body) +
          "\r\n"
        );
      })
      .join("") +
      "--" +
      boundary +
      "--\r\n",
  );
test("decoded text, HTML and attachments distinguish reused IDs across delivery and import", async () => {
  const first = await deliver(multipartReport("one", "html", "bytes"), { mailbox });
  for (const message of [
    multipartReport("two", "html", "bytes"),
    multipartReport("one", "changed", "bytes"),
    multipartReport("one", "html", "other"),
  ]) {
    expect((await deliver(message, { mailbox, imported: true })).duplicate).toBe(false);
  }
  expect(
    await deliver(
      Buffer.concat([
        Buffer.from("Received: by example.org\r\n"),
        multipartReport("one", "html", "bytes", "b", true),
      ]),
      { mailbox, imported: true },
    ),
  ).toMatchObject({ duplicate: true, message: first.message });
});

const inlineReport = (ids: Array<string>) =>
  raw(
    "inline@example.org",
    "Images",
    "Content-Type: multipart/related; boundary=b\r\n",
    '--b\r\nContent-Type: text/html\r\n\r\n<img src="cid:left">\r\n' +
      ids
        .map(
          (id, i) =>
            "--b\r\nContent-Type: image/png\r\nContent-ID: <" +
            id +
            ">\r\nContent-Disposition: inline\r\n\r\nimage " +
            i +
            "\r\n",
        )
        .join("") +
      "--b--\r\n",
  );
const encodedBody = (type: string, body: string, encoding = "base64") =>
  raw(
    type + "@example.org",
    "Encoding",
    "Content-Type: text/" +
      type +
      "; charset=utf-8\r\nContent-Transfer-Encoding: " +
      encoding +
      "\r\n",
    encoding === "base64" ? Buffer.from(body).toString("base64") : body,
  );
const namedPart = (name: string, bytes = "QQ==") =>
  raw(
    "part@example.org",
    "Files",
    'Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="' +
      name +
      '"\r\n',
    bytes,
  );
const flowed = (body: string, encoding = "base64") =>
  raw(
    "flow@example.org",
    "Flow",
    "Content-Type: text/plain; charset=utf-8; format=flowed; delsp=yes\r\nContent-Transfer-Encoding: " +
      encoding +
      "\r\n",
    encoding === "base64" ? Buffer.from(body).toString("base64") : body,
  );
const leaf = (type: string, body: string, encoding = "base64") =>
  raw(
    "leaf@example.org",
    "Leaf",
    "Content-Type: " + type + "\r\nContent-Transfer-Encoding: " + encoding + "\r\n",
    body,
  );
const binary = "application/octet-stream";
const longName = "x".repeat(512);
const longBody = "a".repeat(1024 * 1024);
for (const [label, left, right, duplicate] of [
  [
    "charset",
    leaf("text/plain; charset=UTF-8", "w6k="),
    leaf("text/plain; charset=iso-8859-1", "w6k="),
    false,
  ],
  [
    "format",
    leaf("text/plain; format=flowed; delsp=yes", "QSANCkI="),
    leaf("text/plain", "QSANCkI="),
    false,
  ],
  [
    "delsp",
    leaf("text/plain; format=flowed; delsp=yes", "QSANCkI="),
    leaf("text/plain; format=flowed", "QSANCkI="),
    false,
  ],
  [
    "UTF-16 characters",
    leaf("text/plain; charset=utf-16le", "DU5MiA=="),
    leaf("text/plain; charset=utf-16le", "Ck5MiA=="),
    false,
  ],
  [
    "undeclared charset",
    leaf("text/plain", "6Q=="),
    leaf("text/plain; charset=utf-8", "6Q=="),
    false,
  ],
  [
    "HTML charset sniffing",
    leaf("text/html", "PG1ldGEgY2hhcnNldD13aW5kb3dzLTEyNTI+PHA+w6k8L3A+"),
    leaf("text/html; charset=UTF-8", "PG1ldGEgY2hhcnNldD13aW5kb3dzLTEyNTI+PHA+w6k8L3A+"),
    false,
  ],
  ["single binary", leaf(binary, "=41=42", "quoted-printable"), leaf(binary, "QUI="), true],
  ["binary CRLF", leaf(binary, "QUINCg=="), leaf(binary, "QUI="), true],
  ["two binary endings", leaf(binary, "QUIKCg=="), leaf(binary, "QUI="), false],
  ["filename suffix", namedPart(longName + ".pdf"), namedPart(longName + ".doc"), false],
  ["filename tab", namedPart("a\tb.pdf"), namedPart("ab.pdf"), false],
  [
    "swapped inline Content-IDs",
    inlineReport(["left", "right"]),
    inlineReport(["right", "left"]),
    false,
  ],
  ["flowed trailing spaces", flowed("A=20", "quoted-printable"), flowed("A "), true],
  ["flowed soft wrap", flowed("A \r\nB"), flowed("AB"), false],
  ["line breaks", encodedBody("plain", "a\r\nb"), encodedBody("plain", "a\nb"), true],
  ["long body", encodedBody("plain", longBody + "x"), encodedBody("plain", longBody + "y"), false],
  ["attachment only", namedPart("a"), namedPart("a", "Qg=="), false],
  ["empty body", encodedBody("plain", ""), encodedBody("plain", "", "quoted-printable"), true],
] as const) {
  test("leaf content identity across delivery and import: " + label, async () => {
    const first = await deliver(left, { mailbox });
    const other = await deliver(
      Buffer.concat([Buffer.from("Received: by example.org\r\n"), right]),
      { mailbox, imported: true },
    );
    expect(other.duplicate).toBe(duplicate);
    expect(other.message === first.message).toBe(duplicate);
    expect((await deliver(right, { mailbox })).message).toBe(other.message);
  });
}

test("a page's own read mark leaves alone what came or changed since it looked", async () => {
  const question = await receive("q", "", { deliveredTo: address });
  const d = await store.createDraft({ ...draftFields(), reply_to_message: question.message });
  await begin(d, "ours@example.com");
  const thread = () => must(store.thread(question.thread), "thread");
  const look = () =>
    thread().messages.map(({ uuid, status, refused }) => ({
      uuid,
      status,
      refused: refused.length,
    }));
  const read = () => thread().messages.map((message) => message.is_read);
  const mark = (seen: ReturnType<typeof look>) =>
    store.patch({ uuids: [question.thread], read: true, seen });

  const sending = look();
  store.settle(d.uuid, {
    status: "sent",
    refused: [{ address: "bad@example.net", reason: "550 no such user" }],
  });
  clock.advance(1000);
  await receive("more", "<q>", {}, "Re: Invoice");
  expect(read()).toEqual([false, false, false]);
  mark(sending);
  expect(read()).toEqual([true, false, false]);
  expect(thread().unread_count).toBe(2);

  // Sent, before the refusal was known.
  mark(look().map((message) => ({ ...message, refused: 0 })));
  expect(read()).toEqual([true, false, true]);
  const refusal = look();
  store.settle(d.uuid, { status: "bounced", detail: "permanent" });
  mark(refusal);
  expect(read()).toEqual([true, false, true]);
  mark([]);
  expect(store.unread(0).unread).toBe(1);
  mark(look());
  expect(read()).toEqual([true, true, true]);
  expect(store.unread(0).unread).toBe(0);
});
