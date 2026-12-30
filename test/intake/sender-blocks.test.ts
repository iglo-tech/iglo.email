import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { openDatabase } from "@/db/connection";
import { writeTransaction } from "@/db/transaction";
import { createPushStore } from "@/push/store";
import { InboxStore } from "@/inbox/store";
import type { SenderBlock } from "@/inbox/types";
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
  minute,
  other,
  prefix,
  secret,
  team,
} from "@/test/intake/fixture";
import { request } from "@/test/projects/fixture";
import { device } from "@/test/push/fixture";
import { createProject, openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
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
  f.clock.advance(31 * day);
  await f.wait(() => !f.s3.has("split"));
  const instance = f.instanceDb();
  try {
    expect(
      instance
        .query<{ state: string }, [string]>("SELECT state FROM inbox_intake WHERE ses_id=?")
        .get("split")?.state,
    ).toBe("done");
  } finally {
    instance.close();
  }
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
  const instance = f.instanceDb();
  try {
    expect(
      instance
        .query<{ state: string; attempts: bigint }, [string]>(
          "SELECT state,attempts FROM inbox_intake WHERE ses_id=?",
        )
        .get("split"),
    ).toMatchObject({ state: "done" });
  } finally {
    instance.close();
  }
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

// Shared instance Inbox (#399): the same blocks, evaluated per copy against the domain
// mappings. Pattern follows test/intake/dmarc.test.ts's shared fixture: a generation is
// staged directly, mailboxes live in the instance database, projects own domains.

async function sharedBlocksFixture() {
  const clock = new TestClock();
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
    expect(f.intakeState("s2")).toBe("done");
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
    f.clock.advance(90 * minute);
    f.s3.put("s4", sharedRaw("s4", alphaAddress), 80);
    f.clock.advance(6 * minute);
    await f.wait(() => f.blockHits() === 5);
    await f.wait(() => !f.s3.has("s4"));
    expect(await f.unread("alpha")).toBe(1);
    expect(f.intakeState("s4")).toBe("done");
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
