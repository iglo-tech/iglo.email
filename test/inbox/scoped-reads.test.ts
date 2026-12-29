import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import type { DeliveryMeta } from "@/inbox/deliver";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import { domainRevision, domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { mail } from "@/test/inbox/mail";
import { TestClock } from "@/test/server/fixture";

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
