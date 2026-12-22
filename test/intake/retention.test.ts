import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectDirectory, INSTANCE_DATABASE, PROJECT_DATABASE } from "@/projects/layout";
import { placeRestoreHold } from "@/settings/hold";
import { fixture, minute, message, other, team, unknown, unrouted } from "@/test/intake/fixture";
import { PRIMARY } from "@/test/projects/lifecycle-fixture";
import { request } from "@/test/projects/fixture";
import { instanceCall, instanceLogin } from "@/test/projects/admin-fixture";
import { readJson } from "@/test/read-body";
import { device } from "@/test/push/fixture";
import { createPushStore } from "@/push/store";
import { writeTransaction } from "@/db/transaction";

let f: Awaited<ReturnType<typeof fixture>>;
const kept = "/api/instance/inbox/kept";
const all = kept + "/reingest";
const day = 1440 * minute;
async function list() {
  return (
    await readJson<{
      data: Array<{ id: number; ses_id: string; ingested_at: string; received_at: string }>;
    }>(await f.call("GET", kept))
  ).data;
}
const count = (n: number) => f.wait(async () => (await list()).length === n);
async function repair(path = all) {
  const response = await f.call("POST", path);
  expect(response.status).toBe(200);
  return (await readJson<{ data: object }>(response)).data;
}
beforeEach(async () => {
  f = await fixture();
  await f.set("s3_keep_days", 30);
});
afterEach(() => f.close());

test("expiry follows the last delivery and current setting across restarts, listings and failed deletes", async () => {
  f.s3.put("old", message("old"), 2 * 1440);
  f.clock.advance(6 * minute);
  await count(1);
  const [row] = await list();
  expect(row?.ingested_at).toBe(f.clock.now().toISOString());
  expect(row?.received_at).not.toBe(row?.ingested_at);
  expect(await (await f.call("GET", "/api/instance/inbox/summary")).json()).toMatchObject({
    data: { kept: 1, waiting: 0, unrouted: 0 },
  });
  expect(await (await f.call("GET", "/admin/instance/projects")).text()).toContain(
    "1 delivered original kept in S3",
  );
  expect(await f.notify("old")).toBe(200);
  await f.set("s3_keep_days", 1);
  f.clock.advance(day - minute);
  await f.restart();
  await count(1);
  expect(f.s3.has("old")).toBe(true);
  f.s3.errors.set("DELETE inbound/old", "AccessDenied");
  f.clock.advance(minute);
  await f.wait(async () => (await f.live.logs()).includes("s3:DeleteObject"));
  expect((await list())[0]).toEqual(row);
  f.s3.errors.clear();
  f.clock.advance(2 * minute);
  await f.wait(() => !f.s3.has("old"));
  await count(0);
  expect(f.s3.calls.filter((c) => c === "GET inbound/old")).toHaveLength(1);
  expect((await f.call("POST", kept + "/" + row!.id + "/reingest")).status).toBe(409);
});

test("incomplete mail stays unrouted, explicit discard bypasses retention and zero releases all originals", async () => {
  for (const id of ["partial", "one", "two"]) {
    f.s3.put(id);
    expect(await f.notify(id, id === "partial" ? [team, unknown] : [team])).toBe(200);
  }
  await count(2);
  expect((await f.list())[0]?.recipients).toEqual([unknown]);
  expect((await f.call("DELETE", unrouted + "/" + (await f.list())[0]!.id)).status).toBe(204);
  await f.wait(() => !f.s3.has("partial"));
  await f.set("s3_keep_days", 0);
  await f.wait(() => !f.s3.has("one") && !f.s3.has("two"));
  await count(0);
});

test("instance-only repair replaces corrupt files and search data in place, keeping replies, Bcc, verdicts and permanent deletions", async () => {
  const raw = message("report", "Content-Type: multipart/mixed; boundary=b\r\n").replace(
    "Body",
    "--b\r\nContent-Type: text/html\r\n\r\n<b>violet</b>\r\n--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=proof.txt\r\n\r\nproof\r\n--b--",
  );
  f.s3.put("report", raw);
  expect(await f.notify("report", [other, team])).toBe(200);
  await count(1);
  const path = kept + "/" + (await list())[0]!.id + "/reingest";
  expect((await request(f.live.port, PRIMARY, kept)).status).toBe(401);
  expect(
    (
      await request(f.live.port, PRIMARY, path, {
        method: "POST",
        headers: { cookie: f.live.operator.cookie },
      })
    ).status,
  ).toBe(403);
  const main = f.project();
  const removed = main.unread(1).threads[0]!.uuid;
  main.patch({ uuids: [removed], folder: "trash" });
  await main.deleteThreads([removed]);
  main.db.close();
  const store = f.project("alpha");
  try {
    const thread = store.unread(1).threads[0]!.uuid;
    const uuid = store.thread(thread)!.messages[0]!.uuid;
    const dir = join(projectDirectory(f.live.dataDir, "alpha"), "inbox");
    const old = readdirSync(dir);
    expect(old).toHaveLength(2);
    for (const name of old) {
      writeFileSync(join(dir, name), "broken");
    }
    store.db.run(
      "UPDATE inbox_messages SET text_body='broken', html_body='',subject='broken',from_address='',auth_json='{}'",
    );
    f.s3.put("reply", message("reply", "In-Reply-To: <report@example.net>\r\n"));
    expect(await f.notify("reply", [other])).toBe(200);
    await count(2);
    const reply = store.thread(thread)!.messages[1]!.uuid;
    store.patch({ uuids: [thread], folder: "archive", read: true, starred: true });
    expect(store.threads({ q: "violet" }).threads).toHaveLength(0);
    expect(
      (await f.call("POST", "/api/instance/push/subscriptions", device("repair").subscription))
        .status,
    ).toBe(200);
    store.db.run(
      "CREATE TRIGGER full BEFORE INSERT ON inbox_attachments BEGIN SELECT RAISE(ABORT,'disk full'); END",
    );
    expect(await repair(path)).toMatchObject({ failed: 1, repaired: 0, skipped: 1 });
    expect(store.body(uuid).text_body).toBe("broken");
    expect(readdirSync(dir)).toHaveLength(3);
    store.db.run("DROP TRIGGER full");
    expect(await repair(path)).toMatchObject({ failed: 0, repaired: 1, skipped: 1 });
    for (const name of old) {
      expect(readdirSync(dir)).not.toContain(name);
    }
    expect(store.thread(thread)).toMatchObject({
      folder: "archive",
      is_starred: true,
      subject: "Private report",
      messages: [
        {
          uuid,
          is_read: true,
          delivered_to: other,
          sender_check: "verified",
          from: { address: "sender@example.net" },
        },
        { uuid: reply, is_read: true },
      ],
    });
    expect(store.body(uuid).html_body).toContain("violet");
    expect(store.threads({ q: "violet", view: "archive" }).threads[0]?.uuid).toBe(thread);
    expect(await new Response(store.raw(uuid)).text()).toBe(raw);
    expect(
      await new Response(store.attachment(store.attachments(uuid)[0]!.uuid).stream).text(),
    ).toBe("proof");
    expect(await repair()).toMatchObject({
      repaired: 2,
      skipped: 1,
      failed: 0,
      note: expect.stringContaining("not restored"),
    });
    expect(store.thread(thread)!.messages.map((m) => m.uuid)).toEqual([uuid, reply]);
    expect(
      f.live.instance
        .inboxes()
        .find((p) => p.slug === "main")!
        .unread(0).unread,
    ).toBe(0);
    const db = f.instanceDb();
    const now = f.clock.now();
    expect(
      writeTransaction(db, () =>
        createPushStore(db, f.clock).claim(now, new Date(now.getTime() + minute), () => 2),
      ),
    ).toHaveLength(0);
    db.close();
  } finally {
    store.db.close();
  }
});

test("repair adds a missed sweep recipient once, preserves spam checks and refuses to expand a signed envelope", async () => {
  const headers =
    "Received: from sender.example.net by inbound-smtp.eu-west-1.amazonaws.com with SMTP id abc for <team@example.com>; Fri, 2 Jan 2026 01:00:00 +0000\r\nX-SES-Spam-Verdict: FAIL\r\nX-SES-Virus-Verdict: FAIL\r\nCc: new@example.org\r\n";
  f.s3.put("signed", message("signed", headers));
  expect(await f.notify("signed", [team], { virusVerdict: { status: "FAIL" } })).toBe(200);
  await count(1);
  f.s3.put("swept", message("swept", headers), 80);
  f.clock.advance(6 * minute);
  await count(2);
  const alpha = f.project("alpha");
  const main = f.project();
  try {
    alpha.saveMailbox({ address: unknown });
    main.db.run("UPDATE inbox_messages SET auth_json='{}'");
    expect(await repair()).toMatchObject({ repaired: 2, delivered: 1, failed: 0 });
    expect(await repair()).toMatchObject({ repaired: 3, delivered: 0, failed: 0 });
    const spam = alpha.threads({ view: "spam" }).threads;
    expect(spam).toHaveLength(1);
    expect(spam[0]?.subject).toBe("Private swept");
    for (const t of main.threads({ view: "spam" }).threads) {
      expect(main.thread(t.uuid)?.messages[0]?.has_virus).toBe(true);
    }
    expect(alpha.thread(spam[0]!.uuid)?.messages[0]?.has_virus).toBe(true);
    expect(alpha.unread(0).unread).toBe(0);
    f.s3.put("signed", message("changed"));
    expect(await repair()).toMatchObject({ failed: 1, repaired: 2 });
    expect(main.threads({ view: "spam", q: "changed" }).threads).toHaveLength(0);
  } finally {
    alpha.db.close();
    main.db.close();
  }
});

test("restoring older instance and project snapshots recovers newer mail without duplicating a surviving copy", async () => {
  const root = f.live.dataDir;
  const dir = projectDirectory(root, "alpha");
  const instance = f.instanceDb();
  const alpha = f.project("alpha");
  instance.run("VACUUM INTO ?", [join(root, "instance-before")]);
  alpha.db.run("VACUUM INTO ?", [join(root, "alpha-before")]);
  instance.close();
  alpha.db.close();
  f.s3.put("newer", message("newer", "Cc: help@example.com\r\n"));
  expect(await f.notify("newer", [team, other])).toBe(200);
  await count(1);
  const original = f.live.instance
    .inboxes()
    .find((p) => p.slug === "main")!
    .unread(1).threads[0]!;
  await f.restart(() => {
    copyFileSync(join(root, "instance-before"), join(root, INSTANCE_DATABASE));
    copyFileSync(join(root, "alpha-before"), join(dir, PROJECT_DATABASE));
    f.clock.advance(75 * minute);
  });
  await count(1);
  for (const slug of ["alpha", "main"]) {
    const store = f.project(slug);
    const threads = store.unread(10).threads;
    expect(threads).toHaveLength(1);
    if (slug === "main") {
      expect(threads[0]?.uuid).toBe(original.uuid);
    }
    expect(store.thread(threads[0]!.uuid)?.messages).toHaveLength(1);
    store.db.close();
  }
  expect(f.s3.calls.filter((c) => c === "GET inbound/newer")).toHaveLength(2);
});

test("restore hold and disabled receiving prevent repair, sweeping and expiry", async () => {
  f.s3.put("hold");
  expect(await f.notify("hold")).toBe(200);
  await count(1);
  await f.set("enabled", false);
  expect((await f.call("POST", all)).status).toBe(404);
  await f.restart(() => {
    const db = f.instanceDb();
    placeRestoreHold(db, f.clock.now().toISOString());
    db.close();
  });
  await f.set("enabled", true);
  await f.set("s3_keep_days", 0);
  f.s3.calls.length = 0;
  f.clock.advance(10 * minute);
  expect((await f.call("POST", all)).status).toBe(503);
  expect(f.s3.calls).toEqual([]);
  expect(f.s3.has("hold")).toBe(true);
});

test("seven-day warnings repeat for pending, unrouted, failed and unseen mail across a listing outage, excluding kept mail", async () => {
  f.s3.put("safe");
  expect(await f.notify("safe")).toBe(200);
  await count(1);
  f.s3.put("pending");
  f.s3.errors.set("GET inbound/pending", "AccessDenied");
  expect(await f.notify("pending")).toBe(200);
  f.s3.put("unrouted");
  expect(await f.notify("unrouted", [unknown])).toBe(200);
  expect(await f.notify("missing")).toBe(200);
  await f.wait(async () => (await f.live.logs()).includes("missing disappeared"));
  f.s3.errors.set("list", "AccessDenied");
  f.s3.put("unseen", message("unseen"), 80);
  f.clock.advance(6 * minute);
  await f.wait(async () => (await f.live.logs()).includes("Could not sweep"));
  f.clock.advance(3 * day);
  await f.restart();
  f.clock.advance(4 * day);
  for (const n of [1, 2]) {
    const session = (await instanceLogin(f.live.port, PRIMARY, f.live.admin)).session!;
    const logs = async () =>
      (await instanceCall(f.live.port, PRIMARY, session, "GET", "/admin/instance/logs")).text();
    await f.wait(async () => (await logs()).split("Unseen mail may expire").length > n);
    expect(
      (await logs()).split(
        "3 messages have waited over seven days. SES IDs: pending, unrouted, missing",
      ),
    ).toHaveLength(n + 1);
    expect(f.s3.calls).not.toContain("GET inbound/unseen");
    if (n === 1) {
      f.clock.advance(day);
    }
  }
  f.s3.errors.clear();
  f.clock.advance(2 * day);
  await f.wait(() => f.s3.calls.includes("GET inbound/unseen"));
});

test("a second object with the same identity cannot replace the first copy or change its verdict", async () => {
  f.s3.put("first", message("first"));
  expect(await f.notify("first")).toBe(200);
  await count(1);
  f.s3.put("different", message("first").replace("Body", "Changed"));
  expect(await f.notify("different", [team], { virusVerdict: { status: "FAIL" } })).toBe(200);
  await count(2);
  expect(await repair()).toMatchObject({ repaired: 1, failed: 1 });
  const store = f.project();
  try {
    const thread = store.unread(1).threads[0]!;
    const original = store.thread(thread.uuid)!.messages[0]!;
    expect(original.has_virus).toBe(false);
    expect(await new Response(store.raw(original.uuid)).text()).toBe(message("first"));
  } finally {
    store.db.close();
  }
});

test("a late signed Bcc after a sweep adds only the unserved address and never revives a deleted copy", async () => {
  f.s3.put("late", message("late"), 80);
  f.clock.advance(6 * minute);
  await count(1);
  const store = f.project();
  const thread = store.unread(1).threads[0]!.uuid;
  store.patch({ uuids: [thread], folder: "trash" });
  await store.deleteThreads([thread]);
  store.db.close();
  expect(await f.notify("late", [team, other])).toBe(200);
  await count(1);
  expect(await repair()).toMatchObject({ repaired: 1, skipped: 1, failed: 0 });
  expect(
    f.live.instance
      .inboxes()
      .map((p) => p.unread(0).unread)
      .sort((a, b) => a - b),
  ).toEqual([0, 1]);
});

test("repair is exclusive and changing the connection during a read stops it before any replacement", async () => {
  f.s3.put("busy");
  expect(await f.notify("busy")).toBe(200);
  await count(1);
  const op = "GET inbound/busy";
  f.s3.errors.set(op, "stall");
  const pending = f.call("POST", all);
  await f.wait(() => f.s3.calls.filter((c) => c === op).length === 2);
  expect((await f.call("POST", all)).status).toBe(409);
  await f.set("s3_prefix", "other/");
  f.s3.release(op);
  expect((await pending).status).toBe(503);
  expect(f.s3.has("busy")).toBe(true);
  await f.set("s3_prefix", "inbound/");
  expect(await repair()).toMatchObject({ repaired: 1, failed: 0 });
});
