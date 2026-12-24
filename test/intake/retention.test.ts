import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { copyFileSync, readdirSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { projectDirectory, INSTANCE_DATABASE, PROJECT_DATABASE } from "@/projects/layout";
import type { WaitingMessage } from "@/inbox/types";
import { placeRestoreHold } from "@/settings/hold";
import { fixture, minute, message, other, team, unknown, unrouted } from "@/test/intake/fixture";
import { LAST_RESORT_MS } from "@/test/progress";
import { PRIMARY, deleteProject } from "@/test/projects/lifecycle-fixture";
import { request } from "@/test/projects/fixture";
import { instanceCall, instanceLogin } from "@/test/projects/admin-fixture";
import { asBody, readJson } from "@/test/read-body";
import { device } from "@/test/push/fixture";
import { createPushStore } from "@/push/store";
import { writeTransaction } from "@/db/transaction";

// What hangs or spins is ended, by name, by the fixture's wait.
setDefaultTimeout(LAST_RESORT_MS);

let f: Awaited<ReturnType<typeof fixture>>;
const kept = "/api/instance/inbox/kept";
const all = kept + "/reingest";
const day = 1440 * minute;
interface RepairResult {
  status: "queued" | "complete" | "failed";
  repaired: number;
  delivered: number;
  skipped: number;
  failed: number;
  reasons: Array<string>;
}
async function list() {
  return (
    await readJson<{
      data: Array<{
        id: number;
        ses_id: string;
        ingested_at: string;
        received_at: string;
        repair: RepairResult | null;
      }>;
    }>(await f.call("GET", kept))
  ).data;
}
const count = (n: number) => f.wait(async () => (await list()).length === n);
async function queue(path = all) {
  const response = await f.call("POST", path);
  expect(response.status).toBe(202);
  return (await readJson<{ data: { queued: number; note: string } }>(response)).data;
}
async function results(queued: number, path = all) {
  let rows: Awaited<ReturnType<typeof list>> = [];
  await f.wait(async () => {
    rows = (await list()).filter(
      (row) => path === all || path === kept + "/" + row.id + "/reingest",
    );
    return (
      rows.length === queued && rows.every((row) => row.repair && row.repair.status !== "queued")
    );
  });
  const result = { repaired: 0, delivered: 0, skipped: 0, failed: 0 };
  for (const row of rows) {
    for (const key of ["repaired", "delivered", "skipped", "failed"] as const) {
      result[key] += row.repair![key];
    }
  }
  return result;
}
async function repair(path = all) {
  const { queued, note } = await queue(path);
  return { ...(await results(queued, path)), note };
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

test("discarding an unknown signed recipient first restores the other mailbox after rollback", async () => {
  const root = f.live.dataDir;
  const before = join(root, "main-before");
  const main = f.project();
  main.db.run("VACUUM INTO ?", [before]);
  main.db.close();
  f.s3.put("partial");
  expect(await f.notify("partial", [team, unknown])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  await f.restart(() =>
    copyFileSync(before, join(projectDirectory(root, "main"), PROJECT_DATABASE)),
  );
  const unread = () =>
    f.live.instance
      .inboxes()
      .find((p) => p.slug === "main")!
      .unread(0).unread;
  expect(unread()).toBe(0);
  let copiesAtDelete = -1;
  f.s3.onDelete = () => {
    copiesAtDelete = unread();
  };
  expect((await f.call("DELETE", unrouted + "/" + (await f.list())[0]!.id)).status).toBe(204);
  await f.wait(() => !f.s3.has("partial"));
  expect(copiesAtDelete).toBe(1);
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
  expect((await request(f.live.port, PRIMARY, kept + "/progress")).status).toBe(401);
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
  const refused = await f.call("POST", all);
  expect(refused.status).toBe(503);
  expect(await refused.text()).toContain("Release the instance restore hold");
  expect(await (await f.call("GET", kept + "/progress")).json()).toMatchObject({
    data: { held: true },
  });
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
  f.s3.put("different", message("first", "X-Transport: second\r\n"));
  expect(await f.notify("different", [team], { virusVerdict: { status: "FAIL" } })).toBe(200);
  await count(2);
  expect(await repair()).toMatchObject({ repaired: 1, skipped: 1, failed: 0 });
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

test("repair keeps both bodies when a sender reuses a message id", async () => {
  const sources = [message("first"), message("first").replace("Body", "Changed")];
  for (const [index, raw] of sources.entries()) {
    const id = "copy" + index;
    f.s3.put(id, raw);
    expect(await f.notify(id)).toBe(200);
  }
  await count(2);
  expect(await repair()).toMatchObject({ repaired: 2, skipped: 0, failed: 0 });
  const store = f.project();
  try {
    const messages = store.unread(10).threads.flatMap((t) => store.thread(t.uuid)!.messages);
    const originals = await Promise.all(
      messages.map((copy) => new Response(store.raw(copy.uuid)).text()),
    );
    expect(originals.sort()).toEqual(sources.sort());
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

test("repair survives a restart and gives newly arrived mail priority", async () => {
  for (const id of ["busy", "second"]) {
    f.s3.put(id);
    expect(await f.notify(id)).toBe(200);
  }
  await count(2);
  const op = "GET inbound/busy";
  f.s3.errors.set(op, "stall");
  expect((await queue()).queued).toBe(2);
  await f.wait(() => f.s3.calls.filter((c) => c === op).length === 2);
  expect((await f.call("POST", kept + "/" + (await list())[1]!.id + "/reingest")).status).toBe(409);
  f.s3.put("live");
  expect(await f.notify("live")).toBe(200);
  f.s3.calls.length = 0;
  await f.restart(() => f.s3.errors.clear());
  await count(3);
  await f.wait(() => f.s3.calls.includes("GET inbound/second"));
  expect(f.s3.calls.indexOf("GET inbound/live")).toBeLessThan(
    f.s3.calls.indexOf("GET inbound/second"),
  );
  await f.wait(async () => (await list()).some((row) => row.repair?.status === "complete"));
  f.clock.advance(5 * minute);
  await f.wait(
    async () => (await list()).filter((row) => row.repair?.status === "complete").length === 2,
  );
  expect(f.s3.has("busy")).toBe(true);
  f.s3.errors.set("DELETE inbound/busy", "AccessDenied");
  await f.set("s3_keep_days", 0);
  await f.wait(async () => (await f.live.logs()).includes("SES busy could not be deleted"));
});

/** Holds every flush to disk that starts once `dir` has a file, until `release` is called. */
async function holdWrites(dir: string) {
  const file = await open(import.meta.path);
  const handle = asBody<typeof file>(Object.getPrototypeOf(file));
  await file.close();
  const { sync } = handle;
  const released = Promise.withResolvers<void>();
  let held = 0;
  const spy = spyOn(handle, "sync").mockImplementation(async function (this: typeof file) {
    if (readdirSync(dir).length > 0) {
      held++;
      await released.promise;
    }
    return sync.call(this);
  });
  return {
    held: () => held,
    release() {
      spy.mockRestore();
      released.resolve();
    },
  };
}

for (const during of ["before repair", "during fetch", "during file writes"]) {
  test(
    "a signed envelope arriving " + during + " prevents a swept Cc copy outside the envelope",
    async () => {
      const raw = message(
        "private",
        "Cc: new@example.org\r\nContent-Type: multipart/mixed; boundary=part\r\n",
      ).replace(
        "Body",
        "--part\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=sample.txt\r\n\r\nexample\r\n--part--",
      );
      f.s3.put("private", raw, 80);
      f.clock.advance(6 * minute);
      await count(1);
      const original = (await list())[0]!;
      const alpha = f.project("alpha");
      const main = f.project();
      const dir = join(projectDirectory(f.live.dataDir, "alpha"), "inbox");
      const writes = during === "during file writes" ? await holdWrites(dir) : undefined;
      try {
        alpha.saveMailbox({ address: unknown });
        const op = "GET inbound/private";
        const notice = async () => {
          expect(
            await f.notify(
              "private",
              during === "during fetch" ? [team, "hidden@example.net"] : [team],
              { virusVerdict: { status: "FAIL" } },
            ),
          ).toBe(200);
        };
        if (during === "before repair") {
          f.clock.advance(15 * minute);
          await notice();
          await f.restart();
        }
        if (during === "during fetch") {
          f.s3.errors.set(op, "stall");
        }
        const result = await queue();
        if (during === "during fetch") {
          await f.wait(() => f.s3.calls.filter((c) => c === op).length === 2);
          await notice();
          f.s3.release(op);
        }
        if (writes) {
          await f.wait(() => writes.held() > 0);
          await notice();
          writes.release();
        }
        if (during === "during fetch") {
          await f.wait(async () => (await f.list()).length === 1);
          expect((await f.list())[0]?.recipients).toEqual(["hidden@example.net"]);
          main.saveMailbox({ address: "hidden@example.net" });
          await f.restart();
        }
        expect(await results(result.queued)).toMatchObject({
          repaired: during === "during fetch" ? 2 : 1,
          delivered: 0,
          failed: 0,
          skipped: 0,
        });
        if (during === "during fetch") {
          expect(
            f.live.instance
              .inboxes()
              .find((p) => p.slug === "alpha")!
              .unread(0).unread,
          ).toBe(0);
          return;
        }
        expect(alpha.mailboxes().every((m) => !m.thread_count)).toBe(true);
        expect(readdirSync(dir)).toHaveLength(0);
        const thread = main.unread(1).threads[0]!;
        expect(main.thread(thread.uuid)?.messages[0]?.has_virus).toBe(true);
        expect((await list())[0]?.ingested_at).toBe(original.ingested_at);
      } finally {
        writes?.release();
        main.db.close();
        alpha.db.close();
      }
    },
  );
}

test("repair leaves an earlier visible-only copy alone once SES supplies the envelope", async () => {
  f.s3.put("visible", message("visible", "Cc: help@example.com\r\n"), 80);
  f.clock.advance(6 * minute);
  await count(1);
  const alpha = f.project("alpha");
  try {
    const id = alpha.unread(1).threads[0]!.uuid;
    const dir = join(projectDirectory(f.live.dataDir, "alpha"), "inbox");
    const files = readdirSync(dir);
    expect(await f.notify("visible", [team])).toBe(200);
    expect(await repair()).toMatchObject({ repaired: 1, skipped: 1, delivered: 0, failed: 0 });
    expect(readdirSync(dir)).toEqual(files);
    expect(alpha.thread(id)?.messages).toHaveLength(1);
  } finally {
    alpha.db.close();
  }
});

test("a signed envelope survives a timed-out delete of a kept original", async () => {
  f.s3.put("timeout", message("timeout", "Cc: new@example.org\r\n"), 80);
  f.clock.advance(6 * minute);
  await count(1);
  const op = "DELETE inbound/timeout";
  f.s3.errors.set(op, "stall");
  await f.set("s3_keep_days", 0);
  await f.wait(() => f.s3.calls.includes(op));
  expect(await f.notify("timeout")).toBe(200);
  f.clock.advance(minute);
  await f.wait(async () => (await f.live.logs()).includes("s3:DeleteObject"));
  await f.set("s3_keep_days", 30);
  const alpha = f.project("alpha");
  try {
    alpha.saveMailbox({ address: unknown });
    expect(await repair()).toMatchObject({ repaired: 1, delivered: 0, failed: 0 });
    expect(alpha.unread(0).unread).toBe(0);
  } finally {
    alpha.db.close();
  }
});

test("a delete already sent to S3 cannot silently clear a new signed Bcc", async () => {
  f.s3.put("deleting", message("deleting"), 80);
  f.clock.advance(6 * minute);
  await count(1);
  const op = "DELETE inbound/deleting";
  f.s3.errors.set(op, "stall");
  await f.set("s3_keep_days", 0);
  await f.wait(() => f.s3.calls.includes(op));
  expect(await f.notify("deleting", [team, other])).toBe(200);
  f.s3.release(op);
  await f.wait(async () => (await f.live.logs()).includes("SES deleting disappeared"));
  expect(await (await f.call("GET", "/api/instance/inbox/summary")).json()).toMatchObject({
    data: { kept: 0, waiting: 1 },
  });
});

test("late signed Bcc cannot deliver a substituted object", async () => {
  f.s3.put("replaced", message("replaced"), 80);
  f.clock.advance(6 * minute);
  await count(1);
  f.s3.put("replaced", message("different"));
  const alpha = f.live.instance.inboxes().find((p) => p.slug === "alpha")!;
  expect(await f.notify("replaced", [team, other])).toBe(200);
  // The swept message is already old enough for Late mail before the second read.
  await f.wait(async () => {
    const { data } = await readJson<{ data: Array<WaitingMessage> }>(
      await f.call("GET", "/api/instance/inbox/waiting"),
    );
    return (
      alpha.unread(0).unread > 0 ||
      data.some((m) => m.ses_id === "replaced" && m.reason === "Retrying")
    );
  });
  expect(alpha.unread(0).unread).toBe(0);
  expect(f.s3.has("replaced")).toBe(true);
  f.s3.put("replaced", message("replaced"));
  f.clock.advance(2 * minute);
  await count(1);
  expect(alpha.unread(0).unread).toBe(1);
});

for (const manual of [true, false]) {
  test(
    (manual ? "repair" : "expiry") + " restores a missing copy from a project-only rollback",
    async () => {
      const root = f.live.dataDir;
      const before = join(root, "main-before");
      const main = f.project();
      main.db.run("VACUUM INTO ?", [before]);
      main.db.close();
      f.s3.put("rollback");
      expect(await f.notify("rollback", [team, other])).toBe(200);
      await count(1);
      const alpha = f.live.instance
        .inboxes()
        .find((p) => p.slug === "alpha")!
        .unread(1).threads[0]!.uuid;
      await f.restart(() =>
        copyFileSync(before, join(projectDirectory(root, "main"), PROJECT_DATABASE)),
      );
      expect(
        f.live.instance
          .inboxes()
          .find((p) => p.slug === "main")!
          .unread(0).unread,
      ).toBe(0);
      if (manual) {
        expect(await repair()).toMatchObject({ repaired: 1, delivered: 1, skipped: 0, failed: 0 });
        expect(await repair()).toMatchObject({ repaired: 2, delivered: 0, failed: 0 });
      } else {
        f.s3.errors.set("GET inbound/rollback", "AccessDenied");
        await f.set("s3_keep_days", 0);
        await f.wait(async () =>
          (await f.live.logs()).includes("Could not restore a missing copy"),
        );
        expect(f.s3.has("rollback")).toBe(true);
        f.s3.errors.clear();
        f.clock.advance(2 * minute);
        await f.wait(() => !f.s3.has("rollback"));
      }
      const restored = f.project();
      try {
        const t = restored.unread(1).threads[0]!;
        const copy = restored.thread(t.uuid)!.messages[0]!;
        expect(await new Response(restored.raw(copy.uuid)).text()).toBe(message("rollback"));
        expect(
          f.live.instance
            .inboxes()
            .find((p) => p.slug === "alpha")!
            .unread(1).threads[0]?.uuid,
        ).toBe(alpha);
      } finally {
        restored.db.close();
      }
    },
  );
}

test("permanent deletion survives restoring an earlier instance database and a new sweep", async () => {
  const root = f.live.dataDir;
  const before = join(root, "instance-before");
  const db = f.instanceDb();
  db.run("VACUUM INTO ?", [before]);
  db.close();
  f.s3.put("deleted");
  expect(await f.notify("deleted")).toBe(200);
  await count(1);
  const main = f.project();
  const thread = main.unread(1).threads[0]!.uuid;
  main.db.close();
  const threads = "/api/instance/inbox/projects/main/threads";
  expect((await f.call("PATCH", threads, { uuids: [thread], folder: "trash" })).status).toBe(200);
  expect((await f.call("DELETE", threads, { uuids: [thread] })).status).toBe(200);
  await f.restart(() => {
    copyFileSync(before, join(root, INSTANCE_DATABASE));
    f.clock.advance(80 * minute);
  });
  await count(1);
  expect(await repair()).toMatchObject({ repaired: 0, delivered: 0, skipped: 1, failed: 0 });
  expect((await list())[0]?.repair?.reasons).toContain("Permanently deleted copy.");
  expect(await (await f.call("GET", kept + "/progress")).json()).toMatchObject({
    data: { skipped: 1, repaired: 0, waiting: 0, failed: 0, reasons: [] },
  });
  await f.set("s3_keep_days", 0);
  await f.wait(() => !f.s3.has("deleted"));
  expect(f.live.instance.inboxes().every((p) => !p.unread(0).unread)).toBe(true);
});

test("a removed mailbox is reported and an address transfer cannot redirect a retained copy", async () => {
  f.s3.put("moved");
  expect(await f.notify("moved", [other])).toBe(200);
  await count(1);
  const alpha = f.project("alpha");
  await alpha.deleteMailbox(alpha.mailboxes()[0]!.uuid, true);
  alpha.db.close();
  expect(await repair()).toMatchObject({ repaired: 0, delivered: 0, skipped: 1, failed: 0 });
  expect((await list())[0]?.repair?.reasons).toContain("Mailbox deleted.");
  await f.set("s3_keep_days", 0);
  await f.wait(() => !f.s3.has("moved"));
  expect(f.live.instance.inboxes().every((p) => !p.unread(0).unread)).toBe(true);
});

test("a parser failure can still recover its missing raw original and report later S3 failures by id", async () => {
  const raw = message("long", "X-Example: test\r\nX-Large: " + "a".repeat(300 * 1024) + "\r\n");
  f.s3.put("long", raw);
  expect(await f.notify("long")).toBe(200);
  await count(1);
  const main = f.project();
  try {
    const t = main.unread(1).threads[0]!;
    const copy = main.thread(t.uuid)!.messages[0]!;
    expect(copy.status_detail).toContain("Unable to parse");
    const dir = join(projectDirectory(f.live.dataDir, "main"), "inbox");
    await main.files.discard(readdirSync(dir));
    expect(await repair()).toMatchObject({ repaired: 1, failed: 0 });
    expect(await new Response(main.raw(copy.uuid)).text()).toBe(raw);
    f.s3.errors.set("GET inbound/long", "AccessDenied");
    expect(await repair()).toMatchObject({ failed: 1 });
    expect((await list())[0]).toMatchObject({
      ses_id: "long",
      repair: { status: "failed", reasons: [expect.stringContaining("read the original from S3")] },
    });
    expect(await f.live.logs()).toContain("SES long repair failed");
  } finally {
    main.db.close();
  }
});

test("a delayed adverse verdict changes the checks on repair without moving the conversation", async () => {
  f.s3.put("verdict", message("verdict"), 80);
  f.clock.advance(6 * minute);
  await count(1);
  const main = f.project();
  try {
    const t = main.unread(1).threads[0]!;
    expect(
      await f.notify("verdict", [team, other], {
        dmarcVerdict: { status: "FAIL" },
        dmarcPolicy: "reject",
      }),
    ).toBe(200);
    await count(1);
    expect(await repair()).toMatchObject({ repaired: 2, failed: 0 });
    expect(main.thread(t.uuid)?.folder).toBe("inbox");
    expect(main.body(main.thread(t.uuid)!.messages[0]!.uuid).auth_json).toContain("reject");
  } finally {
    main.db.close();
  }
});

test("denied removal of an expired original gets daily attention without counting as waiting", async () => {
  f.s3.put("overdue");
  expect(await f.notify("overdue")).toBe(200);
  await count(1);
  f.s3.errors.set("DELETE inbound/overdue", "AccessDenied");
  await f.set("s3_keep_days", 0);
  await f.wait(async () => (await f.live.logs()).includes("s3:DeleteObject"));
  for (const n of [1, 2]) {
    f.clock.advance(day);
    const session = (await instanceLogin(f.live.port, PRIMARY, f.live.admin)).session!;
    await f.wait(
      async () =>
        (
          await (
            await instanceCall(f.live.port, PRIMARY, session, "GET", "/admin/instance/logs")
          ).text()
        ).split("SES overdue is overdue for removal").length ===
        n + 1,
    );
    expect(
      await (
        await instanceCall(f.live.port, PRIMARY, session, "GET", "/api/instance/inbox/summary")
      ).json(),
    ).toMatchObject({ data: { kept: 1, waiting: 0 } });
  }
});

test("deleted projects need no recovery read and do not hold other projects' originals", async () => {
  for (const id of ["gone", "shared"]) {
    f.s3.put(id);
    expect(await f.notify(id, id === "gone" ? [other] : [other, team])).toBe(200);
  }
  await count(2);
  expect((await deleteProject(f.live, "alpha")).status).toBe(200);
  await f.restart();
  f.s3.calls.length = 0;
  expect(await repair()).toMatchObject({ skipped: 2, failed: 0, repaired: 1, delivered: 0 });
  expect((await list()).every((row) => row.repair?.reasons.includes("Project deleted."))).toBe(
    true,
  );
  expect(f.s3.calls.filter((c) => c.startsWith("GET "))).toEqual(["GET inbound/shared"]);
  f.s3.calls.length = 0;
  f.clock.advance(31 * day);
  await f.wait(() => !f.s3.has("gone") && !f.s3.has("shared"));
  expect(f.s3.calls.filter((c) => c.startsWith("GET "))).toEqual([]);
  expect(f.live.instance.inboxes()[0]?.unread(0).unread).toBe(1);
});
