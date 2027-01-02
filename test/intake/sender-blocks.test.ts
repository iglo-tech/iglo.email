import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { openDatabase } from "@/db/connection";
import { writeTransaction } from "@/db/transaction";
import { createPushStore } from "@/push/store";
import { InboxStore } from "@/inbox/store";
import { blockInput, senderBlockStore, senderMatch } from "@/intake/blocks";
import type { SenderBlock, SenderBlockCreated } from "@/inbox/types";
import { must } from "@/invariant";
import { openInstanceDatabase } from "@/projects/instance";
import { INSTANCE_DATABASE } from "@/projects/layout";
import { holdRecord, placeRestoreHold, releaseRestoreHold } from "@/settings/hold";
import { createInstanceSettings } from "@/settings/instance";
import { envelope, network, TOPIC } from "@/test/bounces/ses-fixture";
import {
  bucket,
  fakeS3,
  fixture,
  inbound,
  IntakeClock,
  isSettled,
  minute,
  other,
  prefix,
  secret,
  team,
  unknown,
  sweeps,
} from "@/test/intake/fixture";
import { request } from "@/test/projects/fixture";
import { device } from "@/test/push/fixture";
import {
  createProject,
  deleteProject,
  openLifecycle,
  PRIMARY,
} from "@/test/projects/lifecycle-fixture";
import { asBody, readJson } from "@/test/read-body";
import { HttpError } from "@/server/response";
import { TestClock } from "@/test/server/fixture";
import { watchTest } from "@/test/watch-test";

// Sender blocks (#399): intake drops a blocked copy before delivery, on both the signed-notice
// and sweep paths. The loopback S3 double is the observable proof: a dropped original is gone
// at once even with a 30-day keep, a delivered one stays.

let f: Awaited<ReturnType<typeof fixture>>;
const blocksPath = "/api/instance/inbox/sender-blocks";
const day = 1440 * minute;

function raw(id: string, from = "sender@example.net") {
  return (
    `From: Sender <${from}>\r\nTo: Team <team@example.com>\r\nSubject: Blocked ${id}\r\n` +
    `Message-ID: <${id}@example.net>\r\n\r\nBody`
  );
}

function mail(id: string, subject: string, extra = "") {
  return (
    `From: Sender <sender@example.net>\r\nTo: Team <team@example.com>\r\nSubject: ${subject}\r\n` +
    `Message-ID: <${id}@example.net>\r\n${extra}\r\nBody`
  );
}

function threadShape(slug: string) {
  const box = f.project(slug);
  try {
    return (["inbox", "spam", "archive"] as const).flatMap((view) =>
      box.threads({ view }).threads.map((t) => ({
        folder: t.folder,
        messages: box.thread(t.uuid)!.messages.length,
        unread: t.unread_count,
      })),
    );
  } finally {
    box.db.close();
  }
}

function unreadOf(slug: string) {
  const box = f.project(slug);
  try {
    return box.unread(0).unread;
  } finally {
    box.db.close();
  }
}

function sharedRaw(id: string, to: string) {
  return (
    `From: Sender <sender@example.net>\r\nTo: Team <${to}>\r\nSubject: Shared ${id}\r\n` +
    `Message-ID: <${id}@example.net>\r\n\r\nBody`
  );
}

function copies(slug: string) {
  const box = f.project(slug);
  try {
    return (["inbox", "spam", "archive"] as const).flatMap((view) =>
      box.threads({ view }).threads.flatMap((t) => box.thread(t.uuid)!.messages),
    );
  } finally {
    box.db.close();
  }
}

function foldersOf(slug: string) {
  const box = f.project(slug);
  try {
    return (["inbox", "spam", "archive"] as const).flatMap((view) =>
      box.threads({ view }).threads.map((t) => t.folder),
    );
  } finally {
    box.db.close();
  }
}

/** The original leaves S3 just before its row closes, so a test waits for the row. */
function stateOf(id: string) {
  const instance = f.instanceDb();
  try {
    return instance
      .query<{ state: string }, [string]>("SELECT state FROM inbox_intake WHERE ses_id=?")
      .get(id)?.state;
  } finally {
    instance.close();
  }
}

function pushCount() {
  const instance = f.instanceDb();
  try {
    return Number(instance.query<{ n: bigint }, []>("SELECT count(*) n FROM push_outbox").get()?.n);
  } finally {
    instance.close();
  }
}

/** Queued pushes are only inserted for a registered device, so push proofs subscribe one first. */
async function subscribePhone() {
  const subscribed = await f.call(
    "POST",
    "/api/instance/push/subscriptions",
    device("phone").subscription,
  );
  expect(subscribed.status).toBe(200);
}

/** Claims queued pushes under a lease (the recovery.test pattern), so the sender loop cannot drain them first. */
function claimedPushes() {
  const instance = f.instanceDb();
  try {
    const store = createPushStore(instance, f.clock);
    const now = f.clock.now();
    return writeTransaction(instance, () =>
      store.claim(now, new Date(now.getTime() + minute), () => 99),
    );
  } finally {
    instance.close();
  }
}

async function create(body: Record<string, unknown>) {
  const response = await f.call("POST", blocksPath, body);
  expect(response.status, await response.clone().text()).toBe(201);
  return (await readJson<{ data: SenderBlock }>(response)).data;
}

async function createRetro(body: Record<string, unknown>) {
  const response = await f.call("POST", blocksPath, body);
  expect(response.status, await response.clone().text()).toBe(201);
  return (await readJson<{ data: SenderBlockCreated }>(response)).data;
}

function rawFrom(id: string, from: string, subject: string) {
  return (
    `From: Someone <${from}>\r\nTo: Team <team@example.com>\r\nSubject: ${subject}\r\n` +
    `Message-ID: <${id}@example.net>\r\n\r\nBody`
  );
}

function folderOf(slug: string, threadUuid: string) {
  const box = f.project(slug);
  try {
    return box.thread(threadUuid)?.folder ?? null;
  } finally {
    box.db.close();
  }
}

function messagesOf(slug: string, threadUuid: string) {
  const box = f.project(slug);
  try {
    return box.thread(threadUuid)?.messages ?? [];
  } finally {
    box.db.close();
  }
}

function threadUuidOf(slug: string, subject: string) {
  return copies(slug).find((message) => message.subject === subject)?.thread_uuid;
}

function patchFolder(
  slug: string,
  threadUuid: string,
  folder: "inbox" | "archive" | "spam" | "trash",
) {
  const box = f.project(slug);
  try {
    box.patch({ uuids: [threadUuid], folder });
  } finally {
    box.db.close();
  }
}

async function draftReply(slug: string, address: string, subject: string) {
  const target = copies(slug).find((message) => message.subject === subject);
  expect(target).toBeTruthy();
  const box = f.project(slug);
  try {
    const mailbox = box.mailboxFor(address)?.mailbox;
    expect(mailbox).toBeTruthy();
    return await box.createDraft({
      mailbox: mailbox!,
      from: address,
      to: [{ name: "Sender", address: "sender@example.net" }],
      cc: [],
      bcc: [],
      subject: `Re: ${subject}`,
      html: "<p>Draft</p>",
      reply_to_message: target!.uuid,
    });
  } finally {
    box.db.close();
  }
}

async function blocks(): Promise<Array<SenderBlock>> {
  return (await readJson<{ data: Array<SenderBlock> }>(await f.call("GET", blocksPath))).data;
}

async function hits() {
  return (await blocks()).reduce((total, block) => total + block.hits, 0);
}

beforeEach(async () => {
  f = await fixture(false);
  await f.set("s3_keep_days", 30);
  await f.set("enabled", true);
});

afterEach(() => f?.close());

test("an envelope block drops only the matching envelope, even with the same header From", async () => {
  const block = await create({ kind: "address", value: "Bounce@Evil.example" });
  expect(block).toMatchObject({
    scope_kind: "instance",
    scope_id: "",
    value: "bounce@evil.example",
    hits: 0,
  });
  await f.set("enabled", true);
  f.s3.put("dropped", raw("dropped"));
  expect(await f.notify("dropped", [team], { source: "bounce@evil.example" })).toBe(200);
  await f.wait(async () => (await hits()) === 1);
  await f.wait(() => !f.s3.has("dropped"));
  expect(copies("main")).toHaveLength(0);
  // No copy means no push queued and no filter hit recorded for the dropped message.
  expect(pushCount()).toBe(0);
  const main = f.project("main");
  try {
    expect(
      Number(main.db.query<{ n: bigint }, []>("SELECT count(*) n FROM inbox_filter_hits").get()?.n),
    ).toBe(0);
  } finally {
    main.db.close();
  }

  // The same header From under a different envelope is not the blocked sender.
  f.s3.put("allowed", raw("allowed"));
  expect(await f.notify("allowed", [team], { source: "other@elsewhere.example" })).toBe(200);
  await f.wait(() => copies("main").length === 1);
  expect(f.s3.has("allowed")).toBe(true);
  expect(await hits()).toBe(1);
});

test("a header block drops by From on the notice path and on the sweep", async () => {
  await create({ kind: "address", value: "sender@example.net" });
  await f.set("enabled", true);
  f.s3.put("byfrom", raw("byfrom"));
  expect(await f.notify("byfrom", [team], { source: "someone@elsewhere.example" })).toBe(200);
  await f.wait(async () => (await hits()) === 1);
  await f.wait(() => !f.s3.has("byfrom"));
  expect(copies("main")).toHaveLength(0);

  // No signed notice: the sweep has no envelope, so From alone decides.
  await f.settled();
  f.s3.put("swept", raw("swept"), 80);
  f.clock.advance(6 * minute);
  await f.wait(async () => (await hits()) === 2);
  await f.wait(() => !f.s3.has("swept"));
  expect(copies("main")).toHaveLength(0);
});

test("a domain block matches that exact domain only, never a subdomain", async () => {
  await create({ kind: "domain", value: "Example.NET" });
  await f.set("enabled", true);
  f.s3.put("exact", raw("exact", "sender@example.net"));
  expect(await f.notify("exact", [team], { source: "any@other.example" })).toBe(200);
  await f.wait(async () => (await hits()) === 1);
  expect(copies("main")).toHaveLength(0);

  f.s3.put("sub", raw("sub", "sender@sub.example.net"));
  expect(await f.notify("sub", [team], { source: "any@other.example" })).toBe(200);
  await f.wait(() => copies("main").length === 1);
});

test("a project block drops only that project's copy of a split delivery", async () => {
  await create({
    kind: "address",
    value: "sender@example.net",
    scope_kind: "project",
    scope_id: "alpha",
  });
  await f.set("enabled", true);
  f.s3.put("split", raw("split"));
  expect(await f.notify("split", [team, other])).toBe(200);
  await f.wait(() => copies("main").length === 1);
  await f.wait(async () => (await hits()) === 1);
  expect(copies("alpha")).toHaveLength(0);
  expect(f.s3.has("split")).toBe(true);
  // Past the 30-day keep the kept original is cleaned up and the row closes.
  await f.settled();
  f.clock.advance(31 * day);
  await f.wait(() => !f.s3.has("split"));
  await f.wait(() => stateOf("split") === "done");
});

test("a mailbox block drops only that mailbox's copy", async () => {
  const main = f.project("main");
  const mailbox = main.mailboxFor(team)?.mailbox;
  main.db.close();
  expect(mailbox).toBeTruthy();
  await create({
    kind: "address",
    value: "sender@example.net",
    scope_kind: "mailbox",
    scope_id: mailbox,
  });
  await f.set("enabled", true);
  // With no retention the row must close at once: the blocked copy is not an unserved
  // envelope recipient recovery would wait for forever.
  await f.set("s3_keep_days", 0);
  f.s3.put("split", raw("split"));
  expect(await f.notify("split", [team, other])).toBe(200);
  await f.wait(() => copies("alpha").length === 1);
  await f.wait(async () => (await hits()) === 1);
  await f.wait(() => !f.s3.has("split"));
  expect(copies("main")).toHaveLength(0);
  await f.wait(() => stateOf("split") === "done");
});

test("a project block leaves a recipient without a mailbox in Undelivered mail; an instance block does not", async () => {
  const narrow = await create({
    kind: "address",
    value: "sender@example.net",
    scope_kind: "project",
    scope_id: "main",
  });
  f.s3.put("part", raw("part"));
  expect(await f.notify("part", [team, unknown])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  expect((await f.list())[0]?.recipients).toEqual([unknown]);
  expect(f.s3.has("part")).toBe(true);
  expect(copies("main")).toHaveLength(0);
  expect(await hits()).toBe(1);

  expect((await f.call("DELETE", blocksPath + "/" + narrow.id)).status).toBe(204);
  await create({ kind: "address", value: "sender@example.net" });
  f.s3.put("whole", raw("whole"));
  expect(await f.notify("whole", [team, unknown])).toBe(200);
  await f.wait(() => !f.s3.has("whole"));
  // Nobody here has a mailbox for it, and it is dropped and counted all the same.
  const before = await hits();
  f.s3.put("nobody", raw("nobody"));
  expect(await f.notify("nobody", [unknown])).toBe(200);
  await f.wait(() => !f.s3.has("nobody"));
  expect(await hits()).toBe(before + 1);
  expect(await f.list()).toHaveLength(1);
});

test("a late notice still delivers to a recipient the block didn't cover and the sweep couldn't see", async () => {
  await f.set("s3_keep_days", 30);
  await create({
    kind: "address",
    value: "sender@example.net",
    scope_kind: "project",
    scope_id: "main",
  });
  f.s3.put("bcc", raw("bcc"), 80);
  f.clock.advance(6 * minute);
  await f.wait(async () => (await hits()) === 1);
  await f.settled();
  expect(f.s3.has("bcc")).toBe(true);

  expect(await f.notify("bcc", [team, other])).toBe(200);
  await f.wait(() => copies("alpha").length === 1);
  await f.settled();
  expect(copies("main")).toHaveLength(0);
  expect(await hits()).toBe(1);

  // Without that notice the original goes when the keep period ends, with nothing to repair.
  f.s3.put("alone", raw("alone"), 80);
  f.clock.advance(6 * minute);
  await f.wait(async () => (await hits()) === 2);
  await f.settled();
  expect((await f.call("POST", "/api/instance/inbox/kept/reingest")).status).toBe(202);
  await f.settled();
  expect(copies("main")).toHaveLength(0);
});

test("a rule matches its sender however the address is spelled", () => {
  const db = f.instanceDb();
  try {
    const store = senderBlockStore(db, f.clock);
    const everyone = { projects: new Set<string>(), mailbox: "" };
    const match = (address: string) =>
      store.match([{ source: "from", address }], everyone)?.block.value ?? null;
    const rules = [
      ["address", "u@münchen.test", "u@xn--mnchen-3ya.test"],
      ["address", "u@xn--bcher-kva.test", "U@bücher.test"],
      ["address", "bob@quoted.test", '"bob"@quoted.test'],
      ["address", '"a b"@space.test', '"A B"@space.test.'],
      ["domain", "evil.test", '"a@b c"@evil.test'],
      ["domain", "evil.test", "a@b@evil.test"],
      ["domain", "evil.test", "x@evil.test."],
    ] as const;
    for (const [kind, value, sender] of rules) {
      const input = blockInput({ kind, value });
      store.create(input);
      expect(match(sender), sender).toBe(input.value);
      // The pass over stored mail agrees with intake.
      const inbox = new InboxStore(db, tmpdir(), f.clock);
      const { condition, params } = senderMatch("?", input.kind, input.value);
      expect(
        inbox.db.query<{ n: bigint }, Array<string>>(`SELECT ${condition} n`).get(sender, ...params)
          ?.n,
        sender,
      ).toBe(1n);
    }
    expect(match("x@sub.evil.test")).toBeNull();
    for (const value of ["a b@evil.test", "a@b@evil.test", "@evil.test", "x@", "<x@evil.test>"]) {
      expect(() => blockInput({ kind: "address", value }), value).toThrow("Invalid value");
    }
  } finally {
    db.close();
  }
});

test("a deleted project takes its rules with it", async () => {
  await create({
    kind: "address",
    value: "sender@example.net",
    scope_kind: "project",
    scope_id: "alpha",
  });
  const kept = await create({ kind: "domain", value: "spam.example" });
  expect((await deleteProject(f.live, "alpha")).status).toBe(200);
  expect((await blocks()).map(({ id }) => id)).toEqual([kept.id]);
});

test("a delivery retried for another copy counts one hit for the blocked one", async () => {
  await create({
    kind: "address",
    value: "sender@example.net",
    scope_kind: "project",
    scope_id: "main",
  });
  await f.restart(() => {
    const store = f.project("alpha");
    placeRestoreHold(store.db, f.clock.now().toISOString());
    store.db.close();
  });
  f.s3.put("again", raw("again"));
  expect(await f.notify("again", [team, other])).toBe(200);
  await f.wait(async () => (await hits()) === 1);
  await f.settled();
  await f.restart(() => {
    const store = f.project("alpha");
    releaseRestoreHold(store.db, must(holdRecord(store.db), "hold"), f.clock.now().toISOString());
    store.db.close();
  });
  await f.settled();
  f.clock.advance(5 * minute);
  await f.wait(() => copies("alpha").length === 1);
  expect(await hits()).toBe(1);
  expect(copies("main")).toHaveLength(0);
});

test("repairing a kept original does not bring back the copy a block dropped", async () => {
  await create({
    kind: "address",
    value: "sender@example.net",
    scope_kind: "project",
    scope_id: "main",
  });
  f.s3.put("kept", raw("kept").replace("To: Team <team@example.com>", `To: ${team}, ${other}`), 80);
  f.clock.advance(6 * minute);
  await f.wait(() => copies("alpha").length === 1);
  await f.settled();
  expect(copies("main")).toHaveLength(0);

  const kept = "/api/instance/inbox/kept";
  expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
  await f.wait(async () => {
    const { data } = await readJson<{ data: Array<{ repair: { status: string } | null }> }>(
      await f.call("GET", kept),
    );
    return data[0]?.repair?.status === "complete";
  });
  expect(copies("main")).toHaveLength(0);
  expect(copies("alpha")).toHaveLength(1);
});

test("unblocking lets later mail through and an expired block no longer drops", async () => {
  const block = await create({ kind: "address", value: "sender@example.net" });
  await f.set("enabled", true);
  f.s3.put("first", raw("first"));
  expect(await f.notify("first", [team])).toBe(200);
  await f.wait(async () => (await hits()) === 1);

  const removed = await f.call("DELETE", blocksPath + "/" + block.id);
  expect(removed.status).toBe(204);
  expect(await blocks()).toEqual([]);

  f.s3.put("second", raw("second"));
  expect(await f.notify("second", [team])).toBe(200);
  await f.wait(() => copies("main").length === 1);

  const past = new Date(f.clock.now().getTime() - day).toISOString();
  const expired = await create({
    kind: "address",
    value: "sender@example.net",
    expires_at: past,
  });
  f.s3.put("third", raw("third"));
  expect(await f.notify("third", [team])).toBe(200);
  await f.wait(() => copies("main").length === 2);

  // Re-posting the expired rule reactivates it instead of reporting the old row as success.
  const revived = await create({ kind: "address", value: "sender@example.net" });
  expect(revived).toMatchObject({ id: expired.id, expires_at: null, hits: 0 });
  f.s3.put("fourth", raw("fourth"));
  expect(await f.notify("fourth", [team])).toBe(200);
  await f.wait(async () => (await hits()) === 1);
  expect(copies("main")).toHaveLength(2);
});

// Mutes (#402): the same rule list and matching as blocks, but the copy is delivered to archive
// with no push instead of being dropped.

test("a mute archives without push and stays searchable; unmuting lets later mail reach the inbox", async () => {
  await subscribePhone();
  const mute = await create({ kind: "address", value: "sender@example.net", action: "mute" });
  expect(mute).toMatchObject({ action: "mute", hits: 0 });
  // The default action stays block, for rules created before mutes existed and for new ones.
  expect((await blocks()).find((rule) => rule.id === mute.id)?.action).toBe("mute");
  await f.set("enabled", true);
  f.s3.put("muted1", raw("mutedword"));
  expect(await f.notify("muted1", [team])).toBe(200);
  await f.wait(() => copies("main").length === 1);
  await f.wait(async () => (await hits()) === 1);
  expect(foldersOf("main")).toEqual(["archive"]);
  await f.settled();
  expect(claimedPushes()).toHaveLength(0);
  // Delivered like ordinary mail: the kept original stays for the retention period.
  expect(f.s3.has("muted1")).toBe(true);
  const main = f.project("main");
  try {
    // Archive is inside search: a query with no view finds the muted thread.
    expect(main.threads({ q: "mutedword" }).threads).toHaveLength(1);
    expect(main.threads({ view: "archive" }).threads).toHaveLength(1);
    expect(main.threads({ view: "inbox" }).threads).toHaveLength(0);
  } finally {
    main.db.close();
  }

  const removed = await f.call("DELETE", blocksPath + "/" + mute.id);
  expect(removed.status).toBe(204);
  expect(await blocks()).toEqual([]);

  f.s3.put("unmuted1", raw("unmutedword"));
  expect(await f.notify("unmuted1", [team])).toBe(200);
  await f.wait(() => copies("main").length === 2);
  await f.settled();
  const claims = claimedPushes();
  expect(claims).toHaveLength(1);
  expect(claims[0]!.payload).toContain("/_/inbox/main/t/");
  // No retroaction: the muted copy stays in archive, the new one lands in inbox with its push.
  expect(foldersOf("main")).toEqual(["inbox", "archive"]);
});

test("a mute beats an SES spam verdict but a virus FAIL still files spam with downloads refused", async () => {
  await subscribePhone();
  await create({ kind: "address", value: "sender@example.net", action: "mute" });
  await f.set("enabled", true);

  f.s3.put("spammed", raw("spammedmute"));
  expect(await f.notify("spammed", [team], { spamVerdict: { status: "FAIL" } })).toBe(200);
  await f.wait(() => copies("main").length === 1);
  expect(foldersOf("main")).toEqual(["archive"]);
  expect(pushCount()).toBe(0);

  f.s3.put("infected", raw("infectedmute"));
  expect(await f.notify("infected", [team], { virusVerdict: { status: "FAIL" } })).toBe(200);
  await f.wait(() => copies("main").length === 2);
  expect(foldersOf("main")).toEqual(["spam", "archive"]);
  await f.settled();
  expect(claimedPushes()).toHaveLength(0);
  const main = f.project("main");
  try {
    const spamThread = main.threads({ view: "spam" }).threads[0]!;
    const message = main.thread(spamThread.uuid)!.messages[0]!;
    expect(message).toMatchObject({ has_virus: true });
    let status = 0;
    try {
      main.raw(message.uuid);
    } catch (error) {
      status = error instanceof HttpError ? error.status : 0;
    }
    expect(status).toBe(403);
  } finally {
    main.db.close();
  }
});

test("a block wins over a mute for the same sender and scope", async () => {
  const mute = await create({ kind: "address", value: "sender@example.net", action: "mute" });
  const block = await create({ kind: "address", value: "sender@example.net" });
  expect(block).toMatchObject({ action: "block" });
  expect(block.id).not.toBe(mute.id);
  expect(await blocks()).toHaveLength(2);
  await f.set("enabled", true);
  f.s3.put("conflict", raw("conflict"));
  expect(await f.notify("conflict", [team])).toBe(200);
  await f.wait(async () => (await hits()) === 1);
  await f.wait(() => !f.s3.has("conflict"));
  expect(copies("main")).toHaveLength(0);
  expect(pushCount()).toBe(0);
  const rules = await blocks();
  expect(rules.find((rule) => rule.id === block.id)).toMatchObject({ action: "block", hits: 1 });
  expect(rules.find((rule) => rule.id === mute.id)).toMatchObject({ action: "mute", hits: 0 });
});

test("a project mute archives only that project's copy; the other copy reaches inbox with push", async () => {
  await subscribePhone();
  await create({
    kind: "address",
    value: "sender@example.net",
    action: "mute",
    scope_kind: "project",
    scope_id: "alpha",
  });
  await f.set("enabled", true);
  f.s3.put("splitmute", raw("splitmute"));
  expect(await f.notify("splitmute", [team, other])).toBe(200);
  await f.wait(() => copies("main").length === 1 && copies("alpha").length === 1);
  await f.wait(async () => (await hits()) === 1);
  await f.settled();
  expect(claimedPushes().map((claim) => claim.project)).toEqual(["main"]);
  expect(foldersOf("main")).toEqual(["inbox"]);
  expect(foldersOf("alpha")).toEqual(["archive"]);
  expect(f.s3.has("splitmute")).toBe(true);
});

test("a muted reply by refs does not join the inbox conversation it answers", async () => {
  await subscribePhone();
  await f.set("enabled", true);
  f.s3.put("orig", mail("orig", "Hello there"));
  expect(await f.notify("orig", [team])).toBe(200);
  await f.wait(() => copies("main").length === 1);
  await f.settled();
  expect(claimedPushes()).toHaveLength(1);
  expect(unreadOf("main")).toBe(1);

  await create({ kind: "address", value: "sender@example.net", action: "mute" });
  f.s3.put(
    "reply1",
    mail(
      "reply1",
      "Re: Hello there",
      "In-Reply-To: <orig@example.net>\r\nReferences: <orig@example.net>\r\n",
    ),
  );
  expect(await f.notify("reply1", [team])).toBe(200);
  await f.wait(() => copies("main").length === 2);
  await f.settled();
  expect(claimedPushes()).toHaveLength(0);
  // The original conversation stays alone in the inbox; the muted reply is its own archive thread.
  expect(threadShape("main")).toEqual([
    { folder: "inbox", messages: 1, unread: 1 },
    { folder: "archive", messages: 1, unread: 1 },
  ]);
  expect(unreadOf("main")).toBe(1);

  // A second muted reply threads with the first in archive, not with the original.
  f.s3.put(
    "reply2",
    mail(
      "reply2",
      "Re: Hello there",
      "In-Reply-To: <reply1@example.net>\r\nReferences: <orig@example.net> <reply1@example.net>\r\n",
    ),
  );
  expect(await f.notify("reply2", [team])).toBe(200);
  await f.wait(() => copies("main").length === 3);
  await f.settled();
  expect(claimedPushes()).toHaveLength(0);
  expect(threadShape("main")).toEqual([
    { folder: "inbox", messages: 1, unread: 1 },
    { folder: "archive", messages: 2, unread: 2 },
  ]);
  expect(unreadOf("main")).toBe(1);
});

test("a muted Re: without refs does not join the inbox conversation it answers by subject", async () => {
  await subscribePhone();
  await f.set("enabled", true);
  f.s3.put("orig2", mail("orig2", "Weekly report"));
  expect(await f.notify("orig2", [team])).toBe(200);
  await f.wait(() => copies("main").length === 1);
  await f.settled();
  expect(claimedPushes()).toHaveLength(1);

  await create({ kind: "address", value: "sender@example.net", action: "mute" });
  f.s3.put("replyb1", mail("replyb1", "Re: Weekly report"));
  expect(await f.notify("replyb1", [team])).toBe(200);
  await f.wait(() => copies("main").length === 2);
  await f.settled();
  expect(claimedPushes()).toHaveLength(0);
  expect(threadShape("main")).toEqual([
    { folder: "inbox", messages: 1, unread: 1 },
    { folder: "archive", messages: 1, unread: 1 },
  ]);
  expect(unreadOf("main")).toBe(1);

  // The next muted Re: finds the archive thread by subject, still not the inbox original.
  f.s3.put("replyb2", mail("replyb2", "Re: Weekly report"));
  expect(await f.notify("replyb2", [team])).toBe(200);
  await f.wait(() => copies("main").length === 3);
  await f.settled();
  expect(claimedPushes()).toHaveLength(0);
  expect(threadShape("main")).toEqual([
    { folder: "inbox", messages: 1, unread: 1 },
    { folder: "archive", messages: 2, unread: 2 },
  ]);
  expect(unreadOf("main")).toBe(1);
});

test("the journal is pruned after 90 days", async () => {
  await create({ kind: "address", value: "sender@example.net" });
  await f.set("enabled", true);
  f.s3.put("old", raw("old"));
  expect(await f.notify("old", [team])).toBe(200);
  await f.wait(async () => (await hits()) === 1);
  await f.settled();
  f.clock.advance(91 * day);
  // A fresh start also signs in again after the jump; its first sweep prunes the journal.
  await f.restart();
  await f.wait(async () => (await hits()) === 0);
  expect((await blocks())[0]).toMatchObject({ value: "sender@example.net", hits: 0 });
});

test("blocks are the instance owner's alone: no project mount, no credential, one id per rule", async () => {
  const first = await create({ kind: "address", value: "sender@example.net" });
  const again = await create({ kind: "address", value: "SENDER@example.net" });
  expect(again.id).toBe(first.id);
  expect(await blocks()).toHaveLength(1);

  const invalid = await f.call("POST", blocksPath, { kind: "domain", value: "a@b.example" });
  expect(invalid.status).toBe(400);
  const badAction = await f.call("POST", blocksPath, {
    kind: "address",
    value: "x@example.net",
    action: "loud",
  });
  expect(badAction.status).toBe(400);
  const noScope = await f.call("POST", blocksPath, {
    kind: "address",
    value: "x@example.net",
    scope_kind: "project",
  });
  expect(noScope.status).toBe(400);

  expect((await f.call("GET", "/api/instance/inbox/projects/alpha/sender-blocks")).status).toBe(
    404,
  );
  const anonymous = await request(f.live.port, PRIMARY, blocksPath, { method: "GET" });
  expect(anonymous.status).toBe(401);
  const credential = await request(f.live.port, PRIMARY, blocksPath, {
    method: "GET",
    headers: { authorization: "Basic dGVzdDp0b2tlbg==" },
  });
  expect(credential.status).toBe(401);
});

test("the block list pages by before cursor", async () => {
  for (let i = 0; i < 101; i++) {
    await create({ kind: "domain", value: `d${i}.example` });
  }
  const firstPage = await blocks();
  expect(firstPage).toHaveLength(100);
  const last = firstPage.at(-1)!;
  const rest = (
    await readJson<{ data: Array<SenderBlock> }>(
      await f.call("GET", blocksPath + "?before=" + last.id),
    )
  ).data;
  expect(rest).toHaveLength(1);
  expect(rest[0]!.value).toBe("d0.example");
});

// Retroaction (#398): a block may also move existing inbox/archive conversations from the
// sender, through the store's own patch/delete paths. Counts come back in the create answer.

test("retroactive spam moves inbox and archive threads, leaves mixed ones, and one comes back with Not spam", async () => {
  await f.set("enabled", true);
  f.s3.put("a1", mail("a1", "Alpha"));
  expect(await f.notify("a1", [team])).toBe(200);
  await f.wait(() => copies("main").length === 1);
  const alpha = threadUuidOf("main", "Alpha")!;
  patchFolder("main", alpha, "archive");

  f.s3.put("a2", mail("a2", "Beta"));
  expect(await f.notify("a2", [team])).toBe(200);
  await f.wait(() => copies("main").length === 2);
  const beta = threadUuidOf("main", "Beta")!;

  // A mixed conversation: a friend wrote first, the blocked sender answered in-thread.
  f.s3.put("a3", rawFrom("a3", "friend@example.org", "Gamma"));
  expect(await f.notify("a3", [team])).toBe(200);
  await f.wait(() => copies("main").length === 3);
  const gamma = threadUuidOf("main", "Gamma")!;
  f.s3.put(
    "a4",
    mail("a4", "Re: Gamma", "In-Reply-To: <a3@example.net>\r\nReferences: <a3@example.net>\r\n"),
  );
  expect(await f.notify("a4", [team])).toBe(200);
  await f.wait(() => copies("main").length === 4);
  expect(messagesOf("main", gamma)).toHaveLength(2);

  f.s3.put("a5", rawFrom("a5", "friend@example.org", "Delta"));
  expect(await f.notify("a5", [team])).toBe(200);
  await f.wait(() => copies("main").length === 5);
  const delta = threadUuidOf("main", "Delta")!;

  const created = await createRetro({
    kind: "address",
    value: "sender@example.net",
    retroactive: "spam",
  });
  expect(created.retroactive_result).toEqual({ moved: 2, deleted: 0, skipped: 1 });
  expect(folderOf("main", alpha)).toBe("spam");
  expect(folderOf("main", beta)).toBe("spam");
  // A legacy conversation has one folder, so moving this one would hide the friend's mail.
  expect(folderOf("main", gamma)).toBe("inbox");
  expect(messagesOf("main", gamma)).toHaveLength(2);
  expect(folderOf("main", delta)).toBe("inbox");

  // One conversation comes back alone with "Not spam".
  patchFolder("main", beta, "inbox");
  expect(folderOf("main", beta)).toBe("inbox");
  expect(folderOf("main", alpha)).toBe("spam");

  // And the block itself is live: the next mail from the sender is dropped.
  f.s3.put("a6", mail("a6", "Zeta"));
  expect(await f.notify("a6", [team])).toBe(200);
  await f.wait(async () => (await hits()) === 1);
  expect(copies("main")).toHaveLength(5);
});

test("without a retroactive target history stays put and the answer says so", async () => {
  await f.set("enabled", true);
  f.s3.put("keep1", mail("keep1", "KeepMe"));
  expect(await f.notify("keep1", [team])).toBe(200);
  await f.wait(() => copies("main").length === 1);
  const thread = threadUuidOf("main", "KeepMe")!;
  const created = await createRetro({ kind: "address", value: "sender@example.net" });
  expect(created.retroactive_result).toBeNull();
  expect(folderOf("main", thread)).toBe("inbox");
});

test("retroactive trash moves inbox and archive threads to trash", async () => {
  await f.set("enabled", true);
  f.s3.put("t1", mail("t1", "TrashOne"));
  expect(await f.notify("t1", [team])).toBe(200);
  await f.wait(() => copies("main").length === 1);
  const one = threadUuidOf("main", "TrashOne")!;
  patchFolder("main", one, "archive");
  f.s3.put("t2", mail("t2", "TrashTwo"));
  expect(await f.notify("t2", [team])).toBe(200);
  await f.wait(() => copies("main").length === 2);
  const two = threadUuidOf("main", "TrashTwo")!;
  const created = await createRetro({
    kind: "address",
    value: "sender@example.net",
    retroactive: "trash",
  });
  expect(created.retroactive_result).toEqual({ moved: 2, deleted: 0, skipped: 0 });
  expect(folderOf("main", one)).toBe("trash");
  expect(folderOf("main", two)).toBe("trash");
  expect(copies("main")).toHaveLength(0);
});

test("retroactive delete removes matching threads but leaves one with a draft, counted skipped", async () => {
  await f.set("enabled", true);
  f.s3.put("d1", mail("d1", "DeleteMe"));
  expect(await f.notify("d1", [team])).toBe(200);
  await f.wait(() => copies("main").length === 1);
  const gone = threadUuidOf("main", "DeleteMe")!;
  f.s3.put("d2", mail("d2", "DraftThread"));
  expect(await f.notify("d2", [team])).toBe(200);
  await f.wait(() => copies("main").length === 2);
  const drafted = threadUuidOf("main", "DraftThread")!;
  await draftReply("main", team, "DraftThread");
  f.s3.put("d3", rawFrom("d3", "friend@example.org", "OtherOne"));
  expect(await f.notify("d3", [team])).toBe(200);
  // Four messages now: both sender messages, the draft in one of their threads, and OtherOne.
  await f.wait(() => copies("main").length === 4);
  const otherThread = threadUuidOf("main", "OtherOne")!;

  const created = await createRetro({
    kind: "address",
    value: "sender@example.net",
    retroactive: "delete",
  });
  expect(created.retroactive_result).toEqual({ moved: 0, deleted: 1, skipped: 1 });
  expect(folderOf("main", gone)).toBeNull();
  // The drafted conversation is untouched where it was, draft included.
  expect(folderOf("main", drafted)).toBe("inbox");
  expect(messagesOf("main", drafted).some((message) => message.status === "draft")).toBe(true);
  expect(folderOf("main", otherThread)).toBe("inbox");
});

test("retroactive project and mailbox scopes touch only their own copies", async () => {
  await f.set("enabled", true);
  f.s3.put("s1", mail("s1", "MainScope"));
  expect(await f.notify("s1", [team])).toBe(200);
  await f.wait(() => copies("main").length === 1);
  const mainThread = threadUuidOf("main", "MainScope")!;
  f.s3.put("s2", mail("s2", "AlphaScope"));
  expect(await f.notify("s2", [other])).toBe(200);
  await f.wait(() => copies("alpha").length === 1);
  const alphaThread = threadUuidOf("alpha", "AlphaScope")!;

  const projectCreated = await createRetro({
    kind: "address",
    value: "sender@example.net",
    scope_kind: "project",
    scope_id: "alpha",
    retroactive: "spam",
  });
  expect(projectCreated.retroactive_result).toEqual({ moved: 1, deleted: 0, skipped: 0 });
  expect(folderOf("alpha", alphaThread)).toBe("spam");
  expect(folderOf("main", mainThread)).toBe("inbox");

  const main = f.project("main");
  const mailbox = main.mailboxFor(team)?.mailbox;
  main.db.close();
  expect(mailbox).toBeTruthy();
  const mailboxCreated = await createRetro({
    kind: "address",
    value: "sender@example.net",
    scope_kind: "mailbox",
    scope_id: mailbox,
    retroactive: "trash",
  });
  expect(mailboxCreated.retroactive_result).toEqual({ moved: 1, deleted: 0, skipped: 0 });
  expect(folderOf("main", mainThread)).toBe("trash");
  expect(folderOf("alpha", alphaThread)).toBe("spam");
});

test("a retroactive domain block moves only that exact domain's threads", async () => {
  await f.set("enabled", true);
  f.s3.put("dom1", raw("dom1", "sender@sub.example.net"));
  expect(await f.notify("dom1", [team], { source: "any@other.example" })).toBe(200);
  await f.wait(() => copies("main").length === 1);
  const sub = threadUuidOf("main", "Blocked dom1")!;
  f.s3.put("dom2", raw("dom2", "sender@example.net"));
  expect(await f.notify("dom2", [team], { source: "any@other.example" })).toBe(200);
  await f.wait(() => copies("main").length === 2);
  const exact = threadUuidOf("main", "Blocked dom2")!;
  const created = await createRetro({
    kind: "domain",
    value: "example.net",
    retroactive: "spam",
  });
  expect(created.retroactive_result).toEqual({ moved: 1, deleted: 0, skipped: 0 });
  expect(folderOf("main", exact)).toBe("spam");
  expect(folderOf("main", sub)).toBe("inbox");
});

test("re-posting a block with a retroactive target applies it then, under the same rule", async () => {
  await f.set("enabled", true);
  f.s3.put("re1", mail("re1", "RePost"));
  expect(await f.notify("re1", [team])).toBe(200);
  await f.wait(() => copies("main").length === 1);
  const thread = threadUuidOf("main", "RePost")!;
  const first = await create({ kind: "address", value: "sender@example.net" });
  expect(folderOf("main", thread)).toBe("inbox");
  const again = await createRetro({
    kind: "address",
    value: "sender@example.net",
    retroactive: "spam",
  });
  expect(again.id).toBe(first.id);
  expect(again.retroactive_result).toEqual({ moved: 1, deleted: 0, skipped: 0 });
  expect(folderOf("main", thread)).toBe("spam");
  expect(await blocks()).toHaveLength(1);
});

test("a mute refuses a retroactive target and an unknown target is refused", async () => {
  const mute = await f.call("POST", blocksPath, {
    kind: "address",
    value: "sender@example.net",
    action: "mute",
    retroactive: "spam",
  });
  expect(mute.status).toBe(400);
  const unknown = await f.call("POST", blocksPath, {
    kind: "address",
    value: "sender@example.net",
    retroactive: "archive",
  });
  expect(unknown.status).toBe(400);
  expect(await blocks()).toEqual([]);
  // Explicitly no retroaction is accepted for a mute, and creates it.
  const none = await f.call("POST", blocksPath, {
    kind: "address",
    value: "sender@example.net",
    action: "mute",
    retroactive: "none",
  });
  expect(none.status).toBe(201);
});

// Shared instance Inbox (#399): the same blocks, evaluated per copy against the domain
// mappings. Pattern follows test/intake/dmarc.test.ts's shared fixture: a generation is
// staged directly, mailboxes live in the instance database, projects own domains.

async function sharedBlocksFixture() {
  const clock = new IntakeClock();
  clock.advance(3 * day);
  const provisioned = new TestClock();
  const dataDir = await mkdtemp(join(tmpdir(), "blocks-shared-"));
  const s3 = await fakeS3(clock);
  const sns = network();
  const watch = watchTest({
    progress: () => `${new Set(s3.calls).size} S3 operations, ${s3.objects.size} objects left`,
    describe: () => s3.calls.slice(-20).join(", "),
  });
  const db = openInstanceDatabase(dataDir, provisioned);
  let betaMailbox = "";
  try {
    db.run("INSERT INTO inbox_generation VALUES(1,?)", [crypto.randomUUID()]);
    const now = provisioned.now().toISOString();
    placeRestoreHold(db, now);
    releaseRestoreHold(db, must(holdRecord(db), "hold"), now);
    const settings = createInstanceSettings(db, provisioned);
    settings.update((current) => ({
      ...current,
      "inbox.ses_topic_arns": [TOPIC],
      "inbox.s3_bucket": bucket,
      "inbox.s3_prefix": prefix,
      "inbox.s3_region": "eu-west-1",
      "inbox.s3_access_key": "AKIASYNTHETIC0000000",
      "inbox.s3_secret_key": secret,
      "inbox.enabled": true,
      "inbox.s3_keep_days": 0,
    }));
    settings.close();
    const store = new InboxStore(db, dataDir, provisioned);
    await store.prepare();
    store.saveMailbox({ address: "team@alpha.test" });
    store.saveMailbox({ address: "team@beta.test" });
    betaMailbox = must(
      store.mailboxes().find((box) => box.address === "team@beta.test"),
      "beta mailbox",
    ).uuid;
  } finally {
    db.close();
  }
  const live = await openLifecycle(clock, {
    dataDir,
    transports: { inboxEndpoint: s3.endpoint, snsFetch: sns.fetch },
  });
  await createProject(live, { slug: "alpha", name: "Alpha", hostname: "alpha.test" });
  await createProject(live, { slug: "beta", name: "Beta", hostname: "beta.test" });
  const mappings = await readJson<{
    data: { revision: number; projects: Array<{ slug: string; id: string }> };
  }>(await live.call("GET", "/api/instance/domain-mappings"));
  const ids = new Map(mappings.data.projects.map((p) => [p.slug, p.id]));
  const saved = await live.call("PUT", "/api/instance/domain-mappings", {
    revision: mappings.data.revision,
    mappings: [
      { domain: "alpha.test", project_id: must(ids.get("alpha"), "alpha id") },
      { domain: "beta.test", project_id: must(ids.get("beta"), "beta id") },
    ],
  });
  expect(saved.status, await saved.text()).toBe(200);
  clock.advance(1);

  const notify = async (id: string, recipients: Array<string>, source: string) => {
    const now = clock.now().toISOString();
    const body = envelope(
      { clock },
      {
        TopicArn: TOPIC,
        Timestamp: now,
        Message: JSON.stringify({
          notificationType: "Received",
          mail: { timestamp: now, messageId: id, source, destination: recipients },
          receipt: {
            timestamp: now,
            recipients,
            spamVerdict: { status: "PASS" },
            virusVerdict: { status: "PASS" },
            spfVerdict: { status: "PASS" },
            dkimVerdict: { status: "PASS" },
            dmarcVerdict: { status: "GRAY" },
            action: { type: "S3", topicArn: TOPIC, bucketName: bucket, objectKey: prefix + id },
          },
        }),
      },
    );
    const response = await request(live.port, PRIMARY, inbound, {
      method: "POST",
      headers: { "x-amz-sns-message-type": "Notification" },
      body: JSON.stringify(body),
    });
    return response.status;
  };
  const wait = (done: () => boolean | Promise<boolean>) =>
    watch.until("shared sender-block intake", () => {
      clock.advance(0);
      return done();
    });
  const settled = () => wait(() => isSettled(clock, s3, dataDir));
  const createBlock = async (body: Record<string, unknown>) => {
    const response = await live.call("POST", blocksPath, body);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await readJson<{ data: SenderBlock }>(response)).data;
  };
  const sharedBlocks = async () =>
    (await readJson<{ data: Array<SenderBlock> }>(await live.call("GET", blocksPath))).data;
  const unread = async (slug: string) => {
    const summary = asBody<{
      data: { projects: Array<{ slug: string; unread: number }> };
    }>(JSON.parse(await (await live.call("GET", "/api/instance/inbox/summary")).text()));
    return summary.data.projects.find((p) => p.slug === slug)?.unread ?? -1;
  };
  const instanceCount = (sql: string) => {
    const handle = openDatabase(dataDir, INSTANCE_DATABASE);
    try {
      return Number(must(handle.query<{ n: bigint }, []>(sql).get(), "count").n);
    } finally {
      handle.close();
    }
  };
  return {
    clock,
    dataDir,
    s3,
    live,
    betaMailbox,
    notify,
    wait,
    settled,
    createBlock,
    sharedBlocks,
    unread,
    pushCount: () => instanceCount("SELECT count(*) n FROM push_outbox"),
    filterHits: () => instanceCount("SELECT count(*) n FROM inbox_filter_hits"),
    blockHits: () => instanceCount("SELECT count(*) n FROM inbox_sender_block_hits"),
    claimPushes: () => {
      const handle = openDatabase(dataDir, INSTANCE_DATABASE);
      try {
        const store = createPushStore(handle, clock);
        const now = clock.now();
        return writeTransaction(handle, () =>
          store.claim(now, new Date(now.getTime() + minute), () => 99),
        );
      } finally {
        handle.close();
      }
    },
    archiveThreads: () =>
      instanceCount("SELECT count(*) n FROM inbox_threads WHERE folder='archive'"),
    inboxThreads: () => instanceCount("SELECT count(*) n FROM inbox_threads WHERE folder='inbox'"),
    intakeState: (sesId: string) => {
      const handle = openDatabase(dataDir, INSTANCE_DATABASE);
      try {
        return handle
          .query<{ state: string }, [string]>("SELECT state FROM inbox_intake WHERE ses_id=?")
          .get(sesId)?.state;
      } finally {
        handle.close();
      }
    },
    async close() {
      watch.stop();
      s3.close();
      await live.close();
      expect(live.failures).toEqual([]);
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

const alphaAddress = "team@alpha.test";
const betaAddress = "team@beta.test";
const both = [alphaAddress, betaAddress];

test("shared inbox: instance, project and mailbox blocks drop per copy on SNS and sweep", async () => {
  const f = await sharedBlocksFixture();
  try {
    // Instance scope by envelope: both copies dropped (two journal rows), nothing pushed or filtered.
    const instanceBlock = await f.createBlock({
      kind: "address",
      value: "bounce@evil.example",
    });
    f.s3.put("s1", sharedRaw("s1", alphaAddress));
    expect(await f.notify("s1", both, "bounce@evil.example")).toBe(200);
    await f.wait(() => f.blockHits() === 2);
    await f.wait(() => !f.s3.has("s1"));
    expect(await f.unread("alpha")).toBe(0);
    expect(await f.unread("beta")).toBe(0);
    expect(f.pushCount()).toBe(0);
    expect(f.filterHits()).toBe(0);
    expect((await f.live.call("DELETE", blocksPath + "/" + instanceBlock.id)).status).toBe(204);

    // Project scope: only alpha's copy drops; beta's arrives and the row closes (keep 0).
    const projectBlock = await f.createBlock({
      kind: "address",
      value: "sender@example.net",
      scope_kind: "project",
      scope_id: "alpha",
    });
    f.s3.put("s2", sharedRaw("s2", alphaAddress));
    expect(await f.notify("s2", both, "other@elsewhere.example")).toBe(200);
    await f.wait(() => !f.s3.has("s2"));
    await f.wait(() => f.blockHits() === 3);
    expect(await f.unread("beta")).toBe(1);
    expect(await f.unread("alpha")).toBe(0);
    await f.wait(() => f.intakeState("s2") === "done");
    expect((await f.live.call("DELETE", blocksPath + "/" + projectBlock.id)).status).toBe(204);

    // Mailbox scope: only beta's mailbox drops now.
    const mailboxBlock = await f.createBlock({
      kind: "address",
      value: "sender@example.net",
      scope_kind: "mailbox",
      scope_id: f.betaMailbox,
    });
    f.s3.put("s3", sharedRaw("s3", alphaAddress));
    expect(await f.notify("s3", both, "other@elsewhere.example")).toBe(200);
    await f.wait(() => !f.s3.has("s3"));
    await f.wait(() => f.blockHits() === 4);
    expect(await f.unread("alpha")).toBe(1);
    expect(await f.unread("beta")).toBe(1);
    expect((await f.live.call("DELETE", blocksPath + "/" + mailboxBlock.id)).status).toBe(204);

    // Sweep has no envelope: a domain block drops by From alone.
    await f.createBlock({ kind: "domain", value: "example.net" });
    // The sweep ages by S3 time; put the object after the mappings so its receipt
    // is not before them (that would be an ownership review, not a delivery).
    await f.settled();
    const swept = sweeps(f.s3);
    f.clock.advance(90 * minute);
    // The next sweep is due from the end of this one.
    await f.wait(() => sweeps(f.s3) > swept);
    await f.settled();
    f.s3.put("s4", sharedRaw("s4", alphaAddress), 80);
    f.clock.advance(6 * minute);
    await f.wait(() => f.blockHits() === 5);
    await f.wait(() => !f.s3.has("s4"));
    expect(await f.unread("alpha")).toBe(1);
    await f.wait(() => f.intakeState("s4") === "done");
    expect((await f.sharedBlocks()).at(-1)).toMatchObject({ kind: "domain", hits: 1 });
  } finally {
    await f.close();
  }
});

test("shared inbox: an instance mute archives both copies without push, a project mute only its own", async () => {
  const f = await sharedBlocksFixture();
  try {
    const subscribed = await f.live.call(
      "POST",
      "/api/instance/push/subscriptions",
      device("phone").subscription,
    );
    expect(subscribed.status).toBe(200);
    // Instance scope: both copies are delivered to archive (two journal rows), nothing is unread
    // or pushed, and the row closes.
    const mute = await f.createBlock({
      kind: "address",
      value: "sender@example.net",
      action: "mute",
    });
    expect(mute).toMatchObject({ action: "mute", hits: 0 });
    f.s3.put("m1", sharedRaw("m1", alphaAddress));
    expect(await f.notify("m1", both, "sender@example.net")).toBe(200);
    await f.wait(() => f.blockHits() === 2);
    await f.wait(() => f.intakeState("m1") === "done");
    expect(await f.unread("alpha")).toBe(0);
    expect(await f.unread("beta")).toBe(0);
    expect(f.pushCount()).toBe(0);
    expect(f.archiveThreads()).toBe(2);
    expect(f.inboxThreads()).toBe(0);
    expect((await f.sharedBlocks()).find((rule) => rule.id === mute.id)).toMatchObject({
      action: "mute",
      hits: 2,
    });
    expect((await f.live.call("DELETE", blocksPath + "/" + mute.id)).status).toBe(204);

    // Project scope: only alpha's copy is muted; beta's arrives in inbox with its push.
    await f.createBlock({
      kind: "address",
      value: "sender@example.net",
      action: "mute",
      scope_kind: "project",
      scope_id: "alpha",
    });
    f.s3.put("m2", sharedRaw("m2", alphaAddress));
    expect(await f.notify("m2", both, "sender@example.net")).toBe(200);
    await f.wait(() => f.intakeState("m2") === "done");
    await f.wait(() => f.blockHits() === 3);
    expect(await f.unread("alpha")).toBe(0);
    expect(await f.unread("beta")).toBe(1);
    expect(f.pushCount()).toBe(1);
    expect(f.claimPushes()).toHaveLength(1);
    expect(f.archiveThreads()).toBe(3);
    expect(f.inboxThreads()).toBe(1);
  } finally {
    await f.close();
  }
});

// Retroaction in shared mode (#398): the same pass over the owner's or a project's visible
// messages, per mailbox copy. Views are read back through the owner API.

test("shared inbox: retroactive spam moves both copies at instance scope, then one scope at a time", async () => {
  const f = await sharedBlocksFixture();
  try {
    const view = async (name: string) =>
      (
        await readJson<{ data: { threads: Array<{ uuid: string; folder: string }> } }>(
          await f.live.call("GET", `/api/instance/inbox/threads?view=${name}`),
        )
      ).data.threads;
    const createRetro = async (body: Record<string, unknown>) => {
      const response = await f.live.call("POST", blocksPath, body);
      expect(response.status, await response.clone().text()).toBe(201);
      return (await readJson<{ data: SenderBlockCreated }>(response)).data;
    };

    f.s3.put("r1", sharedRaw("r1", alphaAddress));
    expect(await f.notify("r1", both, "sender@example.net")).toBe(200);
    await f.wait(() => f.inboxThreads() === 2);
    const instance = await createRetro({
      kind: "address",
      value: "sender@example.net",
      retroactive: "spam",
    });
    expect(instance.retroactive_result).toEqual({ moved: 2, deleted: 0, skipped: 0 });
    expect(await f.unread("alpha")).toBe(0);
    expect(await f.unread("beta")).toBe(0);
    expect(await view("spam")).toHaveLength(2);
    expect(await view("inbox")).toHaveLength(0);
    expect((await f.live.call("DELETE", blocksPath + "/" + instance.id)).status).toBe(204);

    // Project scope: only alpha's new copy moves; beta's stays in its inbox.
    f.s3.put("r2", sharedRaw("r2", alphaAddress));
    expect(await f.notify("r2", both, "sender@example.net")).toBe(200);
    await f.wait(async () => (await view("inbox")).length === 2);
    const project = await createRetro({
      kind: "address",
      value: "sender@example.net",
      scope_kind: "project",
      scope_id: "alpha",
      retroactive: "spam",
    });
    expect(project.retroactive_result).toEqual({ moved: 1, deleted: 0, skipped: 0 });
    expect(await f.unread("alpha")).toBe(0);
    expect(await f.unread("beta")).toBe(1);
    expect(await view("spam")).toHaveLength(3);
    expect(await view("inbox")).toHaveLength(1);
    expect((await f.live.call("DELETE", blocksPath + "/" + project.id)).status).toBe(204);

    // Mailbox scope: beta's mailbox loses both of its sender conversations (r2's stayed, r3's
    // is new); alpha's r3 copy is untouched because it is another mailbox's message.
    f.s3.put("r3", sharedRaw("r3", alphaAddress));
    expect(await f.notify("r3", both, "sender@example.net")).toBe(200);
    await f.wait(async () => (await view("inbox")).length === 3);
    const mailbox = await createRetro({
      kind: "address",
      value: "sender@example.net",
      scope_kind: "mailbox",
      scope_id: f.betaMailbox,
      retroactive: "spam",
    });
    expect(mailbox.retroactive_result).toEqual({ moved: 2, deleted: 0, skipped: 0 });
    expect(await f.unread("beta")).toBe(0);
    expect(await f.unread("alpha")).toBe(1);
    expect(await view("inbox")).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("shared inbox: retroactive delete leaves the copy with a draft and reports it skipped", async () => {
  const f = await sharedBlocksFixture();
  try {
    const view = async (name: string) =>
      (
        await readJson<{ data: { threads: Array<{ uuid: string; folder: string }> } }>(
          await f.live.call("GET", `/api/instance/inbox/threads?view=${name}`),
        )
      ).data.threads;
    const detail = async (uuid: string) =>
      (
        await readJson<{
          data: {
            uuid: string;
            messages: Array<{ uuid: string; mailbox_uuid: string; status: string }>;
          };
        }>(await f.live.call("GET", `/api/instance/inbox/threads/${uuid}`))
      ).data;

    f.s3.put("r1", sharedRaw("r1", alphaAddress));
    expect(await f.notify("r1", both, "sender@example.net")).toBe(200);
    await f.wait(() => f.inboxThreads() === 2);
    const inbox = await view("inbox");
    const betaThread = (await Promise.all(inbox.map((thread) => detail(thread.uuid)))).find(
      (thread) => thread.messages.some((message) => message.mailbox_uuid === f.betaMailbox),
    );
    expect(betaThread).toBeTruthy();

    const scope = (
      await readJson<{ data: { revision: string } }>(
        await f.live.call("GET", "/api/instance/inbox/scope"),
      )
    ).data;
    const draft = await f.live.call(
      "POST",
      `/api/instance/inbox/drafts?revision=${scope.revision}`,
      {
        mailbox: f.betaMailbox,
        from: betaAddress,
        to: [{ name: "Sender", address: "sender@example.net" }],
        cc: [],
        bcc: [],
        subject: "Re: Shared r1",
        html: "<p>Draft</p>",
        reply_to_message: betaThread!.messages[0]!.uuid,
      },
    );
    expect(draft.status, await draft.clone().text()).toBe(200);

    const response = await f.live.call("POST", blocksPath, {
      kind: "address",
      value: "sender@example.net",
      retroactive: "delete",
    });
    expect(response.status, await response.clone().text()).toBe(201);
    const created = (await readJson<{ data: SenderBlockCreated }>(response)).data;
    expect(created.retroactive_result).toEqual({ moved: 0, deleted: 1, skipped: 1 });
    expect(await f.unread("alpha")).toBe(0);
    expect(await f.unread("beta")).toBe(1);
    expect(await view("inbox")).toHaveLength(1);
    const kept = await detail(betaThread!.uuid);
    expect(kept.messages.some((message) => message.status === "draft")).toBe(true);
  } finally {
    await f.close();
  }
});

test("shared inbox: in a conversation somebody else wrote in, only the blocked sender's mail is deleted", async () => {
  const f = await sharedBlocksFixture();
  try {
    const send = async (id: string, from: string, subject: string, headers = "") => {
      f.s3.put(
        id,
        `From: ${from}\r\nTo: ${alphaAddress}\r\nSubject: ${subject}\r\nMessage-ID: <${id}@example.net>\r\n${headers}\r\nBody of ${id}`,
      );
      expect(await f.notify(id, [alphaAddress], from)).toBe(200);
      await f.wait(() => f.intakeState(id) === "done");
    };
    await send("m1", "friend@example.org", "Plans");
    await send(
      "m2",
      "sender@example.net",
      "Re: Plans",
      "In-Reply-To: <m1@example.net>\r\nReferences: <m1@example.net>\r\n",
    );
    await send("m3", "sender@example.net", "Alone");
    expect(f.inboxThreads()).toBe(2);

    const response = await f.live.call("POST", blocksPath, {
      kind: "address",
      value: "sender@example.net",
      retroactive: "delete",
    });
    expect(response.status, await response.clone().text()).toBe(201);
    const created = (await readJson<{ data: SenderBlockCreated }>(response)).data;
    expect(created.retroactive_result).toEqual({ moved: 0, deleted: 2, skipped: 0 });

    const { data } = await readJson<{ data: { threads: Array<{ uuid: string }> } }>(
      await f.live.call("GET", "/api/instance/inbox/threads?view=inbox"),
    );
    expect(data.threads).toHaveLength(1);
    const left = await readJson<{ data: { messages: Array<{ from: { address: string } }> } }>(
      await f.live.call("GET", `/api/instance/inbox/threads/${data.threads[0]!.uuid}`),
    );
    expect(left.data.messages.map((message) => message.from.address)).toEqual([
      "friend@example.org",
    ]);
  } finally {
    await f.close();
  }
});

// "Report spam from this sender" (#404) in shared mode: the mount is the scope — a project's
// mount moves only that project's visible copies, the owner mount moves every copy, neither
// creates a rule, and future mail still arrives (nothing was blocked).

test("shared inbox: report spam from a sender stays in the mount's scope", async () => {
  const f = await sharedBlocksFixture();
  try {
    const view = async (name: string) =>
      (
        await readJson<{ data: { threads: Array<{ uuid: string; folder: string }> } }>(
          await f.live.call("GET", `/api/instance/inbox/threads?view=${name}`),
        )
      ).data.threads;
    const revisionOf = async (base: string) =>
      (await readJson<{ data: { revision: string } }>(await f.live.call("GET", `${base}/scope`)))
        .data.revision;
    const report = async (base: string, body: Record<string, unknown>) => {
      const response = await f.live.call(
        "POST",
        `${base}/threads/report-spam-sender?revision=${await revisionOf(base)}`,
        body,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return (await readJson<{ data: Record<string, number> }>(response)).data;
    };

    f.s3.put("q1", sharedRaw("q1", alphaAddress));
    expect(await f.notify("q1", both, "sender@example.net")).toBe(200);
    await f.wait(() => f.inboxThreads() === 2);

    // The alpha project mount previews and moves only alpha's copy; beta's stays unread.
    expect(
      await report("/api/instance/inbox/projects/alpha", {
        kind: "address",
        value: "sender@example.net",
        preview: true,
      }),
    ).toEqual({ threads: 1 });
    expect(
      await report("/api/instance/inbox/projects/alpha", {
        kind: "address",
        value: "sender@example.net",
      }),
    ).toEqual({ moved: 1, skipped: 0 });
    expect(await f.unread("alpha")).toBe(0);
    expect(await f.unread("beta")).toBe(1);
    expect(await view("spam")).toHaveLength(1);
    expect(await view("inbox")).toHaveLength(1);

    // The owner mount then moves what is left: beta's copy, and nothing else is left to count.
    expect(
      await report("/api/instance/inbox", {
        kind: "domain",
        value: "example.net",
        preview: true,
      }),
    ).toEqual({ threads: 1 });
    expect(await report("/api/instance/inbox", { kind: "domain", value: "example.net" })).toEqual({
      moved: 1,
      skipped: 0,
    });
    expect(await f.unread("alpha")).toBe(0);
    expect(await f.unread("beta")).toBe(0);
    expect(await view("spam")).toHaveLength(2);
    expect(await view("inbox")).toHaveLength(0);

    // No rule was created: the next mail from the sender still arrives in both inboxes.
    expect(await f.sharedBlocks()).toEqual([]);
    f.s3.put("q2", sharedRaw("q2", alphaAddress));
    expect(await f.notify("q2", both, "sender@example.net")).toBe(200);
    await f.wait(() => f.inboxThreads() === 2);
  } finally {
    await f.close();
  }
});
