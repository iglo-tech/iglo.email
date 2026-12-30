import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SenderBlock } from "@/inbox/types";
import { fixture, minute, other, team } from "@/test/intake/fixture";
import { PRIMARY } from "@/test/projects/lifecycle-fixture";
import { request } from "@/test/projects/fixture";
import { readJson } from "@/test/read-body";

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
  f.s3.put("split", raw("split"));
  expect(await f.notify("split", [team, other])).toBe(200);
  await f.wait(() => copies("alpha").length === 1);
  await f.wait(async () => (await hits()) === 1);
  expect(copies("main")).toHaveLength(0);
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
  await create({ kind: "address", value: "sender@example.net", expires_at: past });
  f.s3.put("third", raw("third"));
  expect(await f.notify("third", [team])).toBe(200);
  await f.wait(() => copies("main").length === 2);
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
});
