import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import type { DeliveryMeta } from "@/inbox/deliver";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import { scopedWriteRoutes } from "@/inbox/scoped-write-api";
import { readJson } from "@/test/read-body";
import { HttpError } from "@/server/response";
import { MONTH } from "@/inbox/threading";
import { writeTransaction } from "@/db/transaction";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import { domainRevision, domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { mail } from "@/test/inbox/mail";
import { TestClock } from "@/test/server/fixture";

const failure = (p: Promise<Response>) => p.catch((error: unknown) => error);
let dir: string,
  db: ReturnType<typeof openDatabase>,
  store: InboxStore,
  clock: TestClock,
  mailbox: string,
  owner: ScopedInboxReads;
const alpha = "sales+one@alpha.test",
  beta = "other@beta.test",
  extra = "anything@bücher.test";
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "scoped-reads-"));
  db = openDatabase(dir, "instance.db");
  clock = new TestClock();
  runMigrations(db, dir, clock, instanceMigrations.slice(0, 7));
  runMigrations(db, dir, clock, instanceMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  mailbox = store.saveMailbox({
    address: "private@unmapped.test",
    aliases: [
      { address: "sales@alpha.test", display_name: "Sales" },
      { address: beta, display_name: "Other" },
    ],
    catch_all_domain: "xn--bcher-kva.test",
  }).uuid;
  owner = new ScopedInboxReads(db, { kind: "owner" });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function assign(domain: string, project_id: string | null) {
  updateDomains(db, domainRevision(db), [{ domain, project_id }]);
}
function projects() {
  const registry = createRegistry(db, clock);
  for (const slug of ["alpha", "beta"]) {
    registry.add({ slug, name: slug, hostname: slug + ".test" });
  }
  const [a, b] = domainSnapshot(db).projects;
  const first = must(a, "alpha"),
    second = must(b, "beta");
  assign("alpha.test", first.id);
  assign("bücher.test", first.id);
  assign("beta.test", second.id);
  return {
    first,
    second,
    read: new ScopedInboxReads(db, { kind: "project", id: first.id }),
    other: new ScopedInboxReads(db, { kind: "project", id: second.id }),
  };
}
async function receive(
  key: string,
  recipients: Array<string>,
  refs = "",
  meta: Partial<DeliveryMeta> = {},
  file = false,
) {
  clock.advance(1000);
  const text = mail({
    id: key + "@example.org",
    from: meta.direction === "outbound" ? beta : key + " <" + key + "@sender.test>",
    to: "list@example.org",
    subject: key,
    text: key + " body",
    headers: refs ? ["References: " + refs] : [],
  });
  const raw = Buffer.from(
    file
      ? text
          .replace("text/plain; charset=utf-8", "multipart/mixed; boundary=part")
          .replace(
            key + " body",
            "--part\r\nContent-Type: text/plain\r\n\r\n" +
              key +
              " body\r\n--part\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=secret.txt\r\n\r\nsecret\r\n--part--\r\n",
          )
      : text,
  );
  return createDelivery(store)(raw, {
    mailbox,
    imported: true,
    ...meta,
    evidence: {
      state: recipients.length ? "complete" : "unknown",
      origin: "fixture",
      reason: "synthetic",
      source: key,
      digest: Bun.SHA256.hash(raw, "hex"),
      matches: recipients.map((recipient) => ({ recipient })),
    },
  });
}

test("only selected messages supply search hits, summaries, links, parts and suggestions", async () => {
  const { first, second, read, other } = projects();
  const a = await receive("visible", [alpha], "", { read: true });
  const b = await receive("hidden", [beta], "<visible@example.org>", { starred: true }, true);
  expect(b.thread).toBe(a.thread);
  const hidden = must(other.message(b.message), "hidden");
  const part = must(hidden.attachments[0], "attachment");
  expect(other.attachment(part.uuid)?.filename).toBe("secret.txt");
  expect(read.attachment(part.uuid)).toBeNull();
  expect(read.message(b.message)).toBeNull();
  expect(read.thread(a.thread)).toMatchObject({
    subject: "visible",
    message_count: 1,
    unread_count: 0,
    is_starred: false,
    has_attachments: false,
    projects: [first],
    messages: [{ uuid: a.message, delivered_to: "", project: first }],
  });
  expect(owner.thread(a.thread)?.projects).toEqual([first, second]);
  expect(read.threads().threads[0]?.last_message_at).toBe(read.message(a.message)?.message_at);
  expect(read.contacts("hidden")).toEqual([]);
  expect(read.contacts("visible", mailbox)).toEqual([
    { address: "visible@sender.test", name: "visible" },
  ]);
  for (const q of ["hidden", "subject:hidden", "from:hidden", "has:attachment", "is:unread"]) {
    expect(read.threads({ q }).threads).toEqual([]);
    expect(other.threads({ q }).threads).toHaveLength(1);
  }
  expect(owner.threads({ q: "visible is:unread" }).threads).toEqual([]);
  expect(owner.threads({ q: "visible after:" + hidden.message_at }).threads).toEqual([]);
  expect(owner.threads({ q: "before:" + hidden.message_at }).threads).toMatchObject([
    { subject: "visible", message_count: 1, projects: [first] },
  ]);
  expect(read.threads({ q: "to:list@example.org" }).threads).toHaveLength(1);
  expect(owner.threads({ q: "visible has:attachment" }).threads).toEqual([]);
  expect(read.threads({ view: "starred" }).threads).toEqual([]);
  expect(read.threads({ ownerOnly: true }).threads).toEqual([]);
  expect(owner.threads({ domain: "alpha.test", q: "hidden" }).threads).toEqual([]);
  expect(read.revision()).toBe(read.unread(0).revision);
  expect(read.revision()).not.toBe(owner.revision());
  expect(read.unread().unread).toBe(0);
  expect(owner.unread().unread).toBe(1);
});

test("zero projects, evidence across domains, removed aliases, remapping and cursor invalidation", async () => {
  const dual = await receive("dual", [alpha, extra]);
  await receive("unknown", []);
  await receive("mixed", [alpha, beta]);
  await receive("pending", [alpha, "nobody@unmapped.test"]);
  expect(owner.unread().unread).toBe(4);
  expect(owner.threads({ ownerOnly: true }).threads).toHaveLength(4);
  const { read, other, second } = projects();
  store.saveMailbox({ aliases: [] }, mailbox);
  expect(read.threads({ address: alpha }).threads).toHaveLength(1);
  expect(read.threads({ address: "ANYTHING@BÜCHER.test." }).threads).toHaveLength(1);
  expect(read.threads({ domain: "" }).threads).toEqual([]);
  expect(read.threads({ address: "" }).threads).toEqual([]);
  expect(read.threads({ domain: "BÜCHER.test" }).threads).toHaveLength(1);
  expect(read.threads({ address: extra, domain: "alpha.test" }).threads).toEqual([]);
  expect(read.threads({ address: extra, mailbox }).threads).toHaveLength(1);
  expect(read.threads({ mailbox: "missing" }).threads).toEqual([]);
  expect(read.unread(0).unread).toBe(1);
  expect(owner.threads({ ownerOnly: true }).threads).toHaveLength(3);
  await receive("later", [alpha]);
  const before = must(read.threads({ limit: 1 }).next, "cursor");
  expect(read.threads({ before }).threads[0]?.uuid).toBe(dual.thread);
  expect(() => owner.threads({ before })).toThrow();
  expect(() => read.threads({ before, domain: "alpha.test" })).toThrow();
  assign("bücher.test", second.id);
  expect(() => read.threads({ before })).toThrow();
  expect(read.thread(dual.thread)).toBeNull();
  expect(other.thread(dual.thread)).toBeNull();
  expect(owner.message(dual.message)?.project).toBeNull();
  assign("alpha.test", second.id);
  expect(other.thread(dual.thread)?.message_count).toBe(1);
  expect(read.contacts()).toEqual([]);
});

test("a merged conversation resolves only to selected rows, with per-folder flags and unread messages", async () => {
  const { read, other } = projects();
  const a = await receive("first", [alpha]);
  const b = await receive("next", [alpha]);
  await receive("bridge", [alpha], "<first@example.org> <next@example.org>", {
    folder: "archive",
    starred: true,
  });
  await receive("junk", [alpha], "", { folder: "spam" });
  expect(read.contacts("junk")).toEqual([]);
  expect(read.unread()).toMatchObject({
    unread: 2,
    threads: [{ unread_count: 2, message_count: 2, is_starred: false }],
  });
  expect(read.thread(a.thread)?.uuid).toBe(read.thread(b.thread)?.uuid);
  expect(read.thread(b.thread, { view: "archive" })).toMatchObject({
    subject: "bridge",
    is_starred: true,
    message_count: 1,
  });
  expect(other.thread(b.thread)).toBeNull();
  expect(other.mailboxCounts()).toEqual([]);
  expect(read.mailboxCounts()).toEqual([
    { mailbox_uuid: mailbox, thread_count: 2, unread_count: 2, draft_count: 0 },
  ]);
  expect(read.thread(a.thread)?.messages).toHaveLength(3);
});

test("owner drafts, sent status and resend links are scoped separately from their conversation", async () => {
  const { read, other } = projects();
  const original = await receive("original", [alpha]);
  const sent = await receive("answer", [beta], "<original@example.org>", { direction: "outbound" });
  store.settle(sent.message, { status: "bounced", detail: "synthetic" });
  const resend = await store.resend(sent.message);
  const reply = await store.createDraft({
    mailbox,
    from: beta,
    reply_to_message: original.message,
    to: [],
    cc: [],
    bcc: [],
    subject: "private draft",
    html: "<p>draft</p>",
  });
  expect(owner.message(reply.uuid)?.reply_to_message).toBe(original.message);
  expect(owner.message(sent.message)?.resend_draft_uuid).toBe(resend.uuid);
  expect(owner.thread(original.thread)).toMatchObject({
    draft_count: 2,
    send_problem: "bounced",
    message_count: 2,
  });
  const first = owner.threads({ view: "drafts", limit: 1 });
  const second = owner.threads({ view: "drafts", before: must(first.next, "draft cursor") });
  expect(new Set([first.threads[0]?.draft_uuid, second.threads[0]?.draft_uuid])).toEqual(
    new Set([reply.uuid, resend.uuid]),
  );
  expect(other.message(sent.message)?.resend_draft_uuid).toBeNull();
  expect(other.threads({ view: "sent" }).threads[0]).toMatchObject({
    draft_count: 0,
    send_problem: "bounced",
    recipients: [{ address: "list@example.org", name: "" }],
  });
  expect(read.thread(original.thread)).toMatchObject({
    draft_count: 0,
    draft_uuid: null,
    send_problem: null,
    recipients: [],
  });
  expect(read.threads({ view: "drafts" }).threads).toEqual([]);
  expect(read.threads({ view: "sent" }).threads).toEqual([]);
  expect(read.threads({ q: "private" }).threads).toEqual([]);
});

test("a visible copy cannot disclose the UUID of an unavailable source", async () => {
  const { read, second } = projects();
  const source = await receive("source", [extra]);
  const copy = await receive("copy", [alpha]);
  // Simulate a migrated source link independent of the current draft writer.
  db.run(
    "UPDATE inbox_messages SET source_kind='forward',source_message_id=(SELECT id FROM inbox_messages WHERE uuid=?) WHERE uuid=?",
    [source.message, copy.message],
  );
  expect(read.message(copy.message)?.forward_message).toBe(source.message);
  assign("bücher.test", second.id);
  expect(read.message(copy.message)?.forward_message).toBeNull();
  expect(owner.message(copy.message)?.forward_message).toBe(source.message);
  expect(read.thread(copy.thread)?.messages[0]?.forward_message).toBeNull();
});

function guard(read: ScopedInboxReads) {
  return { revision: read.revision(), version: read.version() };
}
function writer(id?: string, canChange: (uuid: string) => boolean = () => true) {
  return new ScopedInboxWrites(
    store,
    id ? { kind: "project", id } : { kind: "owner" },
    () => {},
    canChange,
  );
}

test("thread changes bind to scope, visible filters and the client revision and reject partial batches", async () => {
  const { first, read, other } = projects();
  const a = await receive("start", [alpha]);
  const b = await receive("next", [beta], "<start@example.org>");
  const c = await receive("last", [extra], "<start@example.org>");
  const foreign = await receive("foreign", [beta]);
  const change = writer(first.id);
  const old = guard(read);
  expect(() => change.patch({ uuids: [a.thread, foreign.thread], read: true }, old)).toThrow();
  expect(() =>
    writer(first.id, (uuid) => uuid !== c.message).patch({ uuids: [a.thread], starred: true }, old),
  ).toThrow();
  expect(read.unread().unread).toBe(2);
  expect(read.thread(a.thread)?.is_starred).toBe(false);
  change.patch({ uuids: [a.thread], starred: true, folder: "archive", read: true }, old, {
    address: alpha,
  });
  expect(() => change.patch({ uuids: [a.thread], read: true }, old)).toThrow();
  expect(read.message(a.message)).toMatchObject({
    folder: "archive",
    is_starred: true,
    is_read: true,
  });
  expect(other.message(b.message)).toMatchObject({
    folder: "inbox",
    is_starred: false,
    is_read: false,
  });
  expect(read.message(c.message)).toMatchObject({
    folder: "inbox",
    is_starred: false,
    is_read: false,
  });
  change.patch(
    { uuids: [a.thread], read: true, seen: [{ uuid: c.message, status: "sent", refused: 0 }] },
    guard(read),
  );
  expect(read.message(c.message)?.is_read).toBe(false);
  change.patch({ uuids: [a.thread], read: true }, guard(read));
  change.patch({ uuids: [a.thread], read: false }, guard(read));
  expect(read.message(a.message)?.is_read).toBe(true);
  expect(read.message(c.message)?.is_read).toBe(false);
  expect(other.message(b.message)?.is_read).toBe(false);
});

test("permanent deletion removes only discarded selections and keeps surviving references", async () => {
  const { first, read, other } = projects();
  const a = await receive("start", [alpha]);
  const b = await receive("next", [beta], "<start@example.org>");
  const c = await receive("last", [alpha], "<start@example.org>", {}, true);
  const part = must(read.message(c.message)?.attachments[0], "file");
  const change = writer(first.id);
  change.patch({ uuids: [a.thread], folder: "trash" }, guard(read), { q: "last" });
  expect(
    await change.deleteThreads([a.thread], guard(read)).catch((error: unknown) => error),
  ).toBeInstanceOf(Error);
  expect(read.attachment(part.uuid)).not.toBeNull();
  await change.deleteThreads([a.thread], guard(read), { view: "trash" });
  expect(read.attachment(part.uuid)).toBeNull();
  expect(owner.message(c.message)).toBeNull();
  expect(other.message(b.message)?.thread_uuid).toBe(a.thread);
  expect((await receive("future", [alpha], "<next@example.org>")).thread).toBe(a.thread);
  expect((await receive("new", [alpha], "<last@example.org>")).thread).not.toBe(a.thread);
  expect(
    await receive("last", [alpha], "<start@example.org>", {}, true).catch(
      (error: unknown) => error,
    ),
  ).toEqual(new Error("Permanently deleted import"));
});

test("spam moved to trash remains isolated until restoring merges references without importing flags", async () => {
  const { first, read, other } = projects();
  const a = await receive("start", [alpha]);
  const change = writer(first.id);
  change.patch({ uuids: [a.thread], folder: "spam", starred: true }, guard(read));
  change.patch({ uuids: [a.thread], folder: "trash" }, guard(read), { view: "spam" });
  expect(read.contacts("start")).toEqual([]);
  const b = await receive("next", [beta], "<start@example.org>");
  expect(b.thread).not.toBe(a.thread);
  change.patch({ uuids: [a.thread], folder: "inbox" }, guard(read), { view: "trash" });
  expect(owner.thread(b.thread)?.message_count).toBe(2);
  expect(other.thread(b.thread)?.is_starred).toBe(false);
  expect(read.thread(b.thread)?.is_starred).toBe(true);
});

test("expiry skips held messages and drafts, and keeps younger siblings", async () => {
  const { first, read } = projects();
  const a = await receive("start", [alpha], "", { folder: "trash" });
  const b = await receive("next", [beta], "<start@example.org>", { folder: "spam" });
  const draft = await store.createDraft({
    mailbox,
    from: beta,
    reply_to_message: a.message,
    to: [],
    cc: [],
    bcc: [],
    subject: "draft",
    html: "",
  });
  writer().patch({ uuids: [a.thread], folder: "trash" }, guard(owner), { view: "drafts" });
  clock.advance(MONTH);
  const c = await receive("later", [alpha], "<start@example.org>", { folder: "trash" });
  const purge = writer(undefined, (uuid) => uuid !== a.message);
  expect(() => writeTransaction(db, () => writer(first.id).claimExpired(clock.now(), 1))).toThrow();
  const files = writeTransaction(db, () => purge.claimExpired(clock.now(), 1));
  expect(files).toHaveLength(1);
  await store.files.discard(files.flat());
  expect(owner.message(b.message)).toBeNull();
  expect(read.message(a.message)).not.toBeNull();
  const rest = writeTransaction(db, () => writer().claimExpired(clock.now(), 10));
  await store.files.discard(rest.flat());
  expect(read.message(a.message)).toBeNull();
  expect(read.message(c.message)?.thread_uuid).toBe(a.thread);
  expect(owner.message(draft.uuid)?.status).toBe("draft");
});

test("undo is bound to the returned messages, revision, scope and thread", async () => {
  const { read, first } = projects();
  const a = await receive("start", [alpha]);
  const b = await receive("later", [extra], "<start@example.org>", { folder: "archive" });
  const another = await receive("unrelated", [alpha]);
  const change = writer(first.id);
  const result = change.patch({ uuids: [a.thread], folder: "archive" }, guard(read), {
    view: "inbox",
  });
  expect(result.messages).toEqual([a.message]);
  expect(result.revision).toBe(read.revision());
  const undo = { uuids: [a.thread], folder: "inbox" } as const;
  expect(() => change.patch(undo, result, {}, [a.message, another.message])).toThrow();
  expect(() => change.patch(undo, result, {}, [])).toThrow();
  expect(read.message(a.message)?.folder).toBe("archive");
  change.patch(undo, result, {}, result.messages);
  expect(read.message(b.message)?.folder).toBe("archive");
  assign("alpha.test", null);
  expect(() => change.patch(undo, result, {}, result.messages)).toThrow();
});

test("thread routes check revision after body reads, authorize in transaction and support exact undo", async () => {
  const { read, first, second } = projects();
  const a = await receive("start", [alpha]);
  const b = await receive("later", [extra], "<start@example.org>");
  let allow = true;
  const routes = scopedWriteRoutes({
    store,
    assertWritable() {
      if (!allow) {
        throw new HttpError(503);
      }
    },
    canChange: () => true,
  });
  const patch = must(
    routes.find((r) => r.method === "PATCH"),
    "patch",
  );
  const remove = must(
    routes.find((r) => r.method === "DELETE"),
    "delete",
  );
  expect(patch.permission).toBe("inbox:send");
  expect(remove.permission).toBe("inbox:manage");
  let inside = false;
  function call(fields: Record<string, unknown>, query: string, wait?: () => void) {
    const revision = read.revision();
    return {
      query: new URLSearchParams(
        "revision=" + revision + "&version=" + read.version() + "&" + query,
      ),
      scope: { kind: "project" as const, id: first.id },
      revision,
      reads: read,
      revalidate() {
        inside ||= db.inTransaction;
      },
      async json() {
        wait?.();
        return new Map(Object.entries(fields));
      },
    };
  }
  const move = { uuids: [a.thread], folder: "trash" };
  expect(
    await failure(patch.handler(call(move, "view=inbox", () => assign("bücher.test", second.id)))),
  ).toMatchObject({ status: 409 });
  expect(
    await failure(
      patch.handler(
        call(move, "view=inbox", () => {
          allow = false;
        }),
      ),
    ),
  ).toMatchObject({ status: 503 });
  allow = true;
  assign("bücher.test", first.id);
  const response = await patch.handler(call(move, "domain=alpha.test&view=inbox"));
  expect(inside).toBe(true);
  expect(response.headers.get("X-Inbox-Revision")).toBe(read.revision());
  const { data } = await readJson<{ data: { messages: Array<string>; revision: string } }>(
    response,
  );
  expect(data.messages).toEqual([a.message]);
  expect(data.revision).toBe(read.revision());
  expect(read.message(b.message)?.folder).toBe("inbox");
  const undo = { ...move, folder: "inbox", messages: data.messages };
  await patch.handler(call(undo, ""));
  expect(read.message(a.message)?.folder).toBe("inbox");
  await patch.handler(call(move, "view=inbox"));
  const deleted = await remove.handler(
    call({ uuids: [a.thread], messages: data.messages }, "view=trash"),
  );
  expect(deleted.status).toBe(200);
  expect(read.message(a.message)).toBeNull();
  expect(read.message(b.message)?.folder).toBe("trash");
});

test("access survives ordinary mail changes while stale lists cannot act on an expanded conversation", async () => {
  const { read, first } = projects();
  const a = await receive("start", [alpha]);
  const page = read.threads();
  expect(page.version).toBe(read.version());
  expect(read.unread(0).version).toBe(page.version);
  const b = await receive("later", [extra], "<start@example.org>");
  expect(read.revision()).toBe(page.revision);
  expect(read.version()).not.toBe(page.version);
  const change = writer(first.id);
  const action = { uuids: [a.thread], read: true };
  expect(() => change.patch(action, page)).toThrow();
  expect(() => change.patch(action, { revision: page.revision })).toThrow();
  change.patch(action, { revision: page.revision }, {}, [a.message]);
  expect(read.message(b.message)?.is_read).toBe(false);
  expect(read.revision()).toBe(page.revision);
  const before = read.version();
  await store.createDraft({
    mailbox,
    from: beta,
    to: [],
    cc: [],
    bcc: [],
    subject: "draft",
    html: "",
  });
  expect(read.revision()).toBe(page.revision);
  expect(read.version()).not.toBe(before);
  store.saveMailbox({ aliases: [] }, mailbox);
  const removed = read.revision();
  expect(removed).not.toBe(page.revision);
  store.saveMailbox(
    {
      aliases: [
        { address: beta, display_name: "Other" },
        { address: "sales@alpha.test", display_name: "Sales" },
      ],
    },
    mailbox,
  );
  expect(read.revision()).not.toBe(removed);
  expect(read.revision()).not.toBe(page.revision);
  const prior = read.revision();
  await receive("start", [beta]);
  expect(read.revision()).not.toBe(prior);
  expect(read.message(a.message)).toBeNull();
});

test("choosing a verified first sender advances the draft and page version without invalidating unrelated editors", async () => {
  const { read, other } = projects();
  const fields = { mailbox, from: beta, to: [], cc: [], bcc: [], subject: "draft", html: "" };
  const authorized = { check() {}, changed() {} };
  const source = await receive("unproved", []);
  const draft = await store.createDraft(
    { ...fields, from: "", reply_to_message: source.message },
    undefined,
    authorized,
  );
  const before = guard(read);
  const selected = store.updateDraft(
    draft.uuid,
    { ...fields, revision: draft.revision },
    authorized,
  );
  expect(selected.revision).not.toBe(draft.revision);
  expect(read.revision()).toBe(before.revision);
  expect(other.message(draft.uuid)).toBeNull();
  expect(owner.message(draft.uuid)?.project).toBeNull();
  expect(read.version()).not.toBe(before.version);
  expect(() =>
    store.updateDraft(draft.uuid, { ...fields, revision: draft.revision }, authorized),
  ).toThrow();
  store.updateDraft(
    draft.uuid,
    { ...fields, from: "sales@alpha.test", revision: selected.revision },
    authorized,
  );
  expect(read.revision()).not.toBe(before.revision);
  expect(read.message(draft.uuid)).toBeNull();
});

test("default thread actions use the inbox list selection and never include archive or trash siblings", async () => {
  const { read, first } = projects();
  const a = await receive("start", [alpha]);
  const b = await receive("archived", [alpha], "<start@example.org>", { folder: "archive" });
  const change = writer(first.id);
  const action = { uuids: [a.thread], folder: "trash" } as const;
  const page = read.threads();
  expect(page.threads[0]?.message_count).toBe(1);
  expect(change.patch(action, page).messages).toEqual([a.message]);
  expect(read.message(b.message)?.folder).toBe("archive");
  change.patch(action, guard(read), { view: "archive" });
  expect(
    await change.deleteThreads([a.thread], guard(read)).catch((error: unknown) => error),
  ).toMatchObject({ status: 404 });
  expect(read.thread(a.thread)?.message_count).toBe(2);
  await change.deleteThreads([a.thread], guard(read), { view: "trash" });
  expect(read.thread(a.thread)).toBeNull();
});

test("undo restores the prior folder of each search hit across multiple conversations", async () => {
  const { read, first } = projects();
  const a = await receive("one", [alpha]);
  const b = await receive("two", [extra], "<one@example.org>", { folder: "archive" });
  const c = await receive("three", [alpha]);
  const hidden = await receive("hidden", [beta], "<one@example.org>");
  const patch = must(
    scopedWriteRoutes({ store, assertWritable() {}, canChange: () => true }).find(
      (route) => route.method === "PATCH",
    ),
    "patch",
  );
  const page = read.threads({ q: "body" });
  expect(page.threads).toHaveLength(2);
  const call = (fields: Record<string, unknown>, query: string) =>
    patch.handler({
      query: new URLSearchParams("revision=" + page.revision + "&" + query),
      scope: { kind: "project", id: first.id },
      revision: read.revision(),
      reads: read,
      revalidate() {},
      async json() {
        return new Map(Object.entries(fields));
      },
    });
  const response = await call(
    { uuids: [a.thread, c.thread], folder: "trash" },
    "q=body&version=" + page.version,
  );
  const { data } = await readJson<{ data: ReturnType<ScopedInboxWrites["patch"]> }>(response);
  expect(new Set(data.previous)).toEqual(
    new Set([
      { uuid: a.message, thread_uuid: a.thread, folder: "inbox" },
      { uuid: b.message, thread_uuid: a.thread, folder: "archive" },
      { uuid: c.message, thread_uuid: c.thread, folder: "inbox" },
    ]),
  );
  expect(read.threads({ view: "trash" }).threads).toHaveLength(2);
  expect(owner.message(hidden.message)?.folder).toBe("inbox");
  expect(
    await failure(
      call({ uuids: [a.thread, c.thread], messages: [b.message], folder: "archive" }, ""),
    ),
  ).toMatchObject({ status: 404 });
  expect(read.message(b.message)?.folder).toBe("trash");
  for (const [folder, entries] of Map.groupBy(data.previous, (row) => row.folder)) {
    const uuids = [...new Set(entries.map((row) => row.thread_uuid))];
    const messages = entries.map((row) => row.uuid);
    expect((await call({ uuids, messages, folder }, "")).status).toBe(200);
  }
  expect(read.message(a.message)?.folder).toBe("inbox");
  expect(read.message(b.message)?.folder).toBe("archive");
  expect(read.message(c.message)?.folder).toBe("inbox");
});
