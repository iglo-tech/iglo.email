import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INSTANCE_DATABASE, projectDirectory } from "@/projects/layout";
import { holdRecord, placeRestoreHold, releaseRestoreHold } from "@/settings/hold";
import { fixture, minute, message, team, unknown, unrouted } from "@/test/intake/fixture";
import { LAST_RESORT_MS } from "@/test/progress";
import { readJson } from "@/test/read-body";

// What hangs or spins is ended, by name, by the fixture's wait.
setDefaultTimeout(LAST_RESORT_MS);

let f: Awaited<ReturnType<typeof fixture>>;
const kept = "/api/instance/inbox/kept";
const expiry = 31 * 1440 * minute;
const raw = message("notice", "Cc: " + unknown + "\r\n");
const remove = "DELETE inbound/notice";

beforeEach(async () => {
  f = await fixture(false);
  await f.set("s3_keep_days", 30);
});
afterEach(() => f.close());

function files(slug: string) {
  return join(projectDirectory(f.live.dataDir, slug), "inbox");
}

function copyCount(slug: string) {
  return f.live.instance
    .inboxes()
    .find((p) => p.slug === slug)!
    .unread(0).unread;
}

async function records() {
  return (
    await readJson<{ data: Array<{ repair: { status: string } | null }> }>(
      await f.call("GET", kept),
    )
  ).data;
}

async function start(signed = false, original = raw) {
  f.s3.put("notice", original, signed ? 0 : 80);
  await f.set("enabled", true);
  if (signed) {
    expect(await f.notify("notice")).toBe(200);
  }
  await f.wait(async () => (await records()).length === 1);
  expect(copyCount("main")).toBe(1);
  f.clock.advance(minute);
}

async function expectRepairFailure() {
  expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
  await f.wait(async () => (await records())[0]?.repair?.status === "failed");
  expect(await f.live.logs()).toContain("SES notice repair failed");
  expect(await f.list()).toEqual([]);
}

async function hold(slug: string) {
  await f.restart(() => {
    const store = f.project(slug);
    placeRestoreHold(store.db, f.clock.now().toISOString());
    store.db.close();
  });
}

async function release(slug: string) {
  await f.restart(() => {
    const store = f.project(slug);
    releaseRestoreHold(store.db, holdRecord(store.db)!, f.clock.now().toISOString());
    store.db.close();
  });
}

async function failRepair(slug: string) {
  await hold(slug);
  await expectRepairFailure();
  await release(slug);
  f.s3.calls.length = 0;
}

async function removeRaw() {
  const store = f.project();
  await store.files.discard(readdirSync(files("main")));
  store.db.close();
  expect(readdirSync(files("main"))).toEqual([]);
}

function watchDelete(slug: string) {
  let atDelete: { copies: number; files: number } | undefined;
  f.s3.onDelete = () => {
    const store = f.project(slug);
    atDelete = { copies: store.unread(0).unread, files: readdirSync(files(slug)).length };
    store.db.close();
  };
  return async () => {
    await f.wait(() => !f.s3.has("notice"));
    expect(atDelete).toEqual({ copies: 1, files: 1 });
    const store = f.project(slug);
    try {
      const thread = store.unread(1).threads[0]!;
      const copy = store.thread(thread.uuid)!.messages[0]!;
      expect(await new Response(store.raw(copy.uuid)).text()).toBe(raw);
    } finally {
      store.db.close();
    }
  };
}

for (const path of ["expiry", "zero retention", "discard", "startup sweep"]) {
  test(path + " cannot delete a failed repair with a replay key but no raw file", async () => {
    await start(path === "expiry" || path === "zero retention");
    await removeRaw();
    await failRepair("main");
    const check = watchDelete("main");
    if (path === "expiry") {
      f.clock.advance(expiry);
    } else if (path === "zero retention") {
      await f.set("s3_keep_days", 0);
    } else if (path === "discard") {
      expect(await f.notify("notice", [team, unknown])).toBe(200);
      await f.wait(async () => (await f.list()).length === 1);
      expect((await f.call("DELETE", unrouted + "/" + (await f.list())[0]!.id)).status).toBe(204);
    } else {
      await f.restart(() => f.clock.advance(expiry));
      await f.wait(() => f.s3.calls.includes("list"));
    }
    await check();
  });
}

const boxes = (slug: string) => "/api/instance/inbox/projects/" + slug + "/mailboxes";

async function failNewCc() {
  await start();
  const response = await f.call("POST", boxes("alpha"), { address: unknown });
  expect(response.status).toBe(200);
  const { data } = await readJson<{ data: { uuid: string } }>(response);
  await failRepair("alpha");
  expect(copyCount("alpha")).toBe(0);
  return boxes("alpha") + "/" + data.uuid;
}

test("expiry retries a failed new Cc without another repair or a copy record", async () => {
  await failNewCc();
  expect(await progress()).toMatchObject({
    failed: 1,
    repaired: 0,
    waiting: 0,
    reasons: [expect.stringContaining("project restore hold")],
  });
  const check = watchDelete("alpha");
  f.clock.advance(expiry);
  await check();
  expect(copyCount("main")).toBe(1);
});

test("expiry holds a failed new Cc if it now belongs to another project", async () => {
  const path = await failNewCc();
  f.clock.advance(minute);
  expect((await f.call("DELETE", path + "?delete_mail=true")).status).toBe(204);
  expect((await f.call("POST", boxes("main"), { address: unknown })).status).toBe(200);
  await f.set("s3_keep_days", 0);
  await f.wait(async () => !f.s3.has("notice") || (await f.list()).length === 1);
  expect(f.s3.calls).not.toContain(remove);
  expect((await f.list())[0]).toMatchObject({
    recipients: [unknown],
    reason: expect.stringContaining("ownership may have changed"),
  });
  expect(copyCount("main")).toBe(1);
});

async function deleteMain() {
  const thread = f.live.instance
    .inboxes()
    .find((p) => p.slug === "main")!
    .unread(1).threads[0]!.uuid;
  const threads = "/api/instance/inbox/projects/main/threads";
  expect((await f.call("PATCH", threads, { uuids: [thread], folder: "trash" })).status).toBe(200);
  expect((await f.call("DELETE", threads, { uuids: [thread] })).status).toBe(200);
}

test("a permanent deletion after a failed repair settles it without reading S3 again", async () => {
  await start(true);
  await failRepair("main");
  await deleteMain();
  f.clock.advance(expiry);
  await f.wait(() => !f.s3.has("notice"));
  expect(f.s3.calls).not.toContain("GET inbound/notice");
  expect(copyCount("main")).toBe(0);
});

test("a failed S3 read during repair still protects a damaged file at expiry", async () => {
  await start(true);
  const dir = files("main");
  writeFileSync(join(dir, readdirSync(dir)[0]!), "broken");
  f.s3.errors.set("GET inbound/notice", "AccessDenied");
  await expectRepairFailure();
  f.s3.errors.clear();
  const check = watchDelete("main");
  f.clock.advance(expiry);
  await check();
});

test("the first successful read after a failed sweep repair still checks a newly local Cc", async () => {
  await start();
  expect((await f.call("POST", boxes("alpha"), { address: unknown })).status).toBe(200);
  f.s3.errors.set("GET inbound/notice", "AccessDenied");
  await expectRepairFailure();
  f.s3.errors.clear();
  const check = watchDelete("alpha");
  await f.set("s3_keep_days", 0);
  await check();
});

test("expiry backs off while a failed Cc is still held and never drops the recipient", async () => {
  await start();
  expect((await f.call("POST", boxes("alpha"), { address: unknown })).status).toBe(200);
  await hold("alpha");
  await expectRepairFailure();
  await f.set("s3_keep_days", 0);
  await f.wait(async () => !f.s3.has("notice") || (await f.live.logs()).includes("stays in S3"));
  expect(f.s3.calls).not.toContain(remove);
  const check = watchDelete("alpha");
  await release("alpha");
  f.clock.advance(2 * minute);
  await check();
});

async function movedCcWithFailedCopy() {
  await start();
  await removeRaw();
  const response = await f.call("POST", boxes("alpha"), { address: unknown });
  const { data } = await readJson<{ data: { uuid: string } }>(response);
  expect(
    (await f.call("DELETE", boxes("alpha") + "/" + data.uuid + "?delete_mail=true")).status,
  ).toBe(204);
  expect((await f.call("POST", boxes("alpha"), { address: unknown })).status).toBe(200);
  await hold("main");
  expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
  await f.wait(async () => !!(await f.list())[0]?.reason);
  const [held] = await f.list();
  expect(held?.reason).toContain("repair failed");
  return unrouted + "/" + held!.id;
}

async function waitingList() {
  const { data } = await readJson<{ data: Array<{ id: number; ses_id: string; reason: string }> }>(
    await f.call("GET", "/api/instance/inbox/waiting"),
  );
  return data;
}

async function waiting() {
  const data = await waitingList();
  expect(await (await f.call("GET", "/api/instance/inbox/summary")).json()).toMatchObject({
    data: { waiting: data.length, unrouted: 0 },
  });
  return data;
}

test("a failed repair for a new Cc stays in Late mail until an operator retries it", async () => {
  await start();
  expect((await f.call("POST", boxes("alpha"), { address: unknown })).status).toBe(200);
  await hold("alpha");
  await expectRepairFailure();
  const [issue] = await waiting();
  expect(issue).toMatchObject({
    recipients: [unknown],
    retry_repair: true,
    reason: expect.stringContaining("project restore hold"),
  });
  const check = () => f.call("POST", "/api/instance/inbox/check").then((r) => r.text());
  expect(await check()).toContain("0 outstanding in addition");
  const retry = async () => readJson<unknown>(await f.call("POST", unrouted + "/" + issue!.id));
  expect(await retry()).toEqual({ data: { delivered: false } });
  await f.restart(() => {
    // Older versions saved the failed report without setting the waiting flag.
    const db = f.instanceDb();
    db.run("UPDATE inbox_intake SET error='' WHERE state='kept'");
    db.close();
  });
  expect(await waiting()).toEqual([issue!]);
  await release("alpha");
  expect(await waiting()).toEqual([issue!]);
  expect(await retry()).toEqual({ data: { delivered: true } });
  expect(copyCount("alpha")).toBe(1);
  expect(copyCount("main")).toBe(1);
  expect(await waiting()).toEqual([]);
  expect(await check()).toContain("0 outstanding in addition");
  expect((await records())[0]?.repair?.status).toBe("complete");
  expect(f.s3.has("notice")).toBe(true);
});

test("a failed repair of a served copy can be retried from Late mail", async () => {
  await start(true);
  await removeRaw();
  await failRepair("main");
  const [issue] = await waiting();
  expect(issue).toMatchObject({ recipients: [team], retry_repair: true });
  expect(await (await f.call("POST", unrouted + "/" + issue!.id)).json()).toEqual({
    data: { delivered: true },
  });
  expect(await waiting()).toEqual([]);
  expect(readdirSync(files("main"))).toHaveLength(1);
  expect(copyCount("main")).toBe(1);
});

for (const action of ["discard", "retry at zero"]) {
  test(action + " shows the failed copy in waiting until recovery commits", async () => {
    const path = await movedCcWithFailedCopy();
    if (action === "discard") {
      expect((await f.call("DELETE", path)).status).toBe(204);
    } else {
      await f.set("s3_keep_days", 0);
      await f.wait(async () => (await f.list()).length === 1);
      expect((await f.call("POST", path)).status).toBe(200);
    }
    await f.wait(async () => (await f.live.logs()).includes("stays in S3"));
    const issues = await waiting();
    expect(issues).toMatchObject([
      { ses_id: "notice", reason: expect.stringContaining("repair failed") },
    ]);
    expect(issues[0]?.reason).toContain("retry automatically");
    expect(issues[0]?.reason).not.toContain("Repair mail from S3");
    expect(f.s3.calls).not.toContain(remove);
    const check = watchDelete("main");
    await release("main");
    await check();
    await f.wait(async () => (await waitingList()).length === 0);
    expect(await waiting()).toEqual([]);
    expect(copyCount("alpha")).toBe(action === "discard" ? 0 : 1);
  });
}

test("releasing a held recipient with retention refreshes the failed repair result", async () => {
  const path = await movedCcWithFailedCopy();
  await release("main");
  await f.wait(async () => (await f.list()).length === 1);
  expect((await f.call("POST", path)).status).toBe(200);
  await f.wait(async () => (await records())[0]?.repair?.status !== "queued");
  expect((await records())[0]?.repair).toMatchObject({ status: "complete", failed: 0 });
  expect(f.s3.has("notice")).toBe(true);
  expect(copyCount("alpha")).toBe(1);
  expect(readdirSync(files("main"))).toHaveLength(1);
});

test("successful recovery clears the failure even if deleting the original fails", async () => {
  await start(true);
  await removeRaw();
  await failRepair("main");
  f.s3.errors.set(remove, "AccessDenied");
  await f.set("s3_keep_days", 0);
  await f.wait(async () => (await f.live.logs()).includes("s3:DeleteObject"));
  expect((await records())[0]?.repair).toMatchObject({
    status: "complete",
    failed: 0,
    repaired: 1,
  });
  expect(await waiting()).toEqual([]);
  expect(f.s3.has("notice")).toBe(true);
});

function watchRaw(slug: string) {
  const dir = files(slug);
  let atDelete: Array<Buffer> = [];
  f.s3.onDelete = () => {
    atDelete = readdirSync(dir).map((name) => readFileSync(join(dir, name)));
  };
  return async () => {
    await f.wait(() => !f.s3.has("notice"));
    expect(atDelete).toHaveLength(1);
    expect(new TextDecoder().decode(Bun.zstdDecompressSync(atDelete[0]!))).toBe(raw);
    expect(copyCount(slug)).toBe(1);
  };
}

test("a stalled read past the lease and a repeated notice store one copy before one delete", async () => {
  await f.set("s3_keep_days", 0);
  await f.set("enabled", true);
  const get = "GET inbound/notice";
  f.s3.put("notice", raw);
  f.s3.errors.set(get, "stall");
  const check = watchRaw("main");
  expect(await f.notify("notice")).toBe(200);
  await f.wait(() => f.s3.calls.includes(get));
  expect(await f.notify("notice")).toBe(200);
  f.clock.advance(3 * minute);
  await f.wait(async () => (await waitingList()).length === 1);
  expect(await waiting()).toHaveLength(1);
  expect(copyCount("main")).toBe(0);
  expect(f.s3.has("notice")).toBe(true);
  expect(f.s3.calls).not.toContain(remove);
  f.s3.errors.delete(get);
  f.clock.advance(minute);
  await check();
  expect(f.s3.calls.filter((call) => call === remove)).toHaveLength(1);
});

for (const days of [30, 0]) {
  test(
    "a restored instance with no Cc record checks the newer project's bytes at " + days + " days",
    async () => {
      await start();
      expect((await f.call("POST", boxes("alpha"), { address: unknown })).status).toBe(200);
      const snapshot = join(f.live.dataDir, "before-repair");
      const db = f.instanceDb();
      db.run("VACUUM INTO ?", [snapshot]);
      db.close();
      expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
      await f.wait(async () => (await records())[0]?.repair?.status === "complete");
      expect(copyCount("alpha")).toBe(1);
      const dir = files("alpha");
      const store = f.project("alpha");
      await store.files.discard(readdirSync(dir));
      store.db.close();
      const root = f.live.dataDir;
      await f.restart(() => copyFileSync(snapshot, join(root, INSTANCE_DATABASE)));
      expect((await records())[0]?.repair).toBeNull();
      if (!days) {
        await deleteMain();
      }
      await failRepair("alpha");
      expect(copyCount("alpha")).toBe(1);
      expect(readdirSync(dir)).toEqual([]);
      const check = watchRaw("alpha");
      if (days) {
        f.clock.advance(expiry);
      } else {
        await f.set("s3_keep_days", 0);
      }
      await check();
      expect(copyCount("main")).toBe(days ? 1 : 0);
    },
  );
}

function damageRaw(slug: string) {
  const dir = files(slug);
  const path = join(dir, readdirSync(dir)[0]!);
  const bytes = readFileSync(path);
  bytes[0] = bytes[0]! ^ 1;
  writeFileSync(path, bytes);
}

const withAttachment = message(
  "notice",
  "Cc: " + unknown + "\r\nContent-Type: multipart/mixed; boundary=b\r\n",
).replace(
  "Body",
  "--b\r\nContent-Type: text/plain\r\n\r\nHello\r\n--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=proof.txt\r\n\r\nproof\r\n--b--",
);
async function loseAttachment(slug: string) {
  const dir = files(slug);
  const attachment = readdirSync(dir).filter(
    (name) => readFileSync(join(dir, name), "utf-8") === "proof",
  );
  expect(attachment).toHaveLength(1);
  const project = f.project(slug);
  await project.files.discard(attachment);
  project.db.close();
}

test("a failed reparse of an unrecorded Cc rebuilds its attachment before expiry", async () => {
  const original = withAttachment;
  await start(false, original);
  expect((await f.call("POST", boxes("alpha"), { address: unknown })).status).toBe(200);
  const root = f.live.dataDir;
  const snapshot = join(root, "before-repair");
  const db = f.instanceDb();
  db.run("VACUUM INTO ?", [snapshot]);
  db.close();
  expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
  await f.wait(async () => (await records())[0]?.repair?.status === "complete");
  const dir = files("alpha");
  await loseAttachment("alpha");
  await f.restart(() => copyFileSync(snapshot, join(root, INSTANCE_DATABASE)));
  await failRepair("alpha");
  let atDelete = false;
  f.s3.onDelete = () => {
    atDelete = readdirSync(dir).some((name) => readFileSync(join(dir, name), "utf-8") === "proof");
  };
  await f.set("s3_keep_days", 0);
  await f.wait(() => !f.s3.has("notice"));
  expect(atDelete).toBe(true);
  const store = f.project("alpha");
  try {
    const thread = store.unread(1).threads[0]!;
    const uuid = store.thread(thread.uuid)!.messages[0]!.uuid;
    expect(
      await new Response(store.attachment(store.attachments(uuid)[0]!.uuid).stream).text(),
    ).toBe("proof");
    expect(await new Response(store.raw(uuid)).text()).toBe(original);
  } finally {
    store.db.close();
  }
});

async function progress() {
  const response = await f.call("GET", kept + "/progress");
  expect(response.status).toBe(200);
  return (await readJson<{ data: { waiting: number; reasons: Array<string> } }>(response)).data;
}

test("bulk progress distinguishes outstanding work, failure and success even after cleanup", async () => {
  await start(true);
  expect(await progress()).toMatchObject({ started_at: null });
  f.s3.put("blocked");
  expect(await f.notify("blocked")).toBe(200);
  await f.wait(async () => (await records()).length === 2);
  const get = "GET inbound/notice";
  f.s3.errors.set(get, "stall");
  f.s3.errors.set("GET inbound/blocked", "AccessDenied");
  f.s3.calls.length = 0;
  const queue = async () =>
    (
      await readJson<{ data: { queued: number; already_queued: number } }>(
        await f.call("POST", kept + "/reingest"),
      )
    ).data;
  const first = await queue();
  await f.wait(() => f.s3.calls.includes(get));
  const started = f.clock.now().toISOString();
  const second = await queue();
  f.s3.errors.delete(get);
  f.s3.release(get);
  expect(first).toMatchObject({ queued: 2, already_queued: 0 });
  expect(second).toMatchObject({ queued: 0, already_queued: 2 });
  await f.wait(async () => (await progress()).waiting === 0);
  expect(await progress()).toMatchObject({
    repaired: 1,
    failed: 1,
    skipped: 0,
    reasons: [expect.stringContaining("S3")],
  });
  f.s3.errors.clear();
  f.clock.advance(minute);
  await f.restart();
  expect(await progress()).toMatchObject({ started_at: started, repaired: 1, failed: 1 });
  const next = f.clock.now().toISOString();
  expect(await queue()).toMatchObject({ queued: 2, already_queued: 0 });
  await f.wait(async () => (await progress()).waiting === 0);
  await f.set("s3_keep_days", 0);
  await f.wait(async () => (await records()).length === 0);
  expect(await progress()).toMatchObject({
    started_at: next,
    repaired: 2,
    failed: 0,
    waiting: 0,
    reasons: [],
  });
});

test("a missing attachment with a missing original can be repaired after the original returns", async () => {
  await start(true, withAttachment);
  await loseAttachment("main");
  f.s3.objects.delete("inbound/notice");
  expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
  await f.wait(async () => (await records()).length === 0);
  expect((await waiting())[0]?.reason).toContain("Repair mail from S3");
  expect(await progress()).toMatchObject({
    failed: 1,
    waiting: 0,
    reasons: [expect.stringContaining("missing from S3")],
  });
  f.s3.put("notice", withAttachment);
  expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
  await f.wait(async () => (await progress()).waiting === 0);
  expect(await progress()).toMatchObject({ repaired: 1, failed: 0 });
  const store = f.project();
  try {
    const uuid = store.thread(store.unread(1).threads[0]!.uuid)!.messages[0]!.uuid;
    expect(
      await new Response(store.attachment(store.attachments(uuid)[0]!.uuid).stream).text(),
    ).toBe("proof");
  } finally {
    store.db.close();
  }
});

test("an unreadable mailbox file at expiry reports a read failure until verification succeeds", async () => {
  await start(true);
  const path = join(files("main"), readdirSync(files("main"))[0]!);
  chmodSync(path, 0);
  try {
    await f.set("s3_keep_days", 0);
    await f.wait(async () => (await waitingList()).length > 0);
    expect((await waiting())[0]?.reason).toContain("mailbox file");
    expect((await records())[0]?.repair).toMatchObject({ status: "failed", failed: 1 });
    f.clock.advance(1440 * minute);
    await f.wait(async () =>
      (await f.live.logs()).includes("Mailbox repair failed. Could not read the mailbox file"),
    );
    expect(await f.live.logs()).not.toContain("s3:DeleteObject");
    expect(f.s3.calls).not.toContain(remove);
  } finally {
    chmodSync(path, 0o600);
  }
  f.s3.errors.set(remove, "AccessDenied");
  f.clock.advance(65 * minute);
  await f.wait(async () => (await f.live.logs()).includes("s3:DeleteObject"));
  expect((await records())[0]?.repair).toMatchObject({ status: "complete", failed: 0 });
  expect(await waiting()).toEqual([]);
  f.s3.errors.delete(remove);
  const check = watchRaw("main");
  f.clock.advance(65 * minute);
  await check();
});

test("rechecking a missing original refuses changed bytes and respects dismissal", async () => {
  await start(true);
  await removeRaw();
  f.s3.objects.delete("inbound/notice");
  const queue = async () =>
    (await readJson<{ data: { queued: number } }>(await f.call("POST", kept + "/reingest"))).data
      .queued;
  expect(await queue()).toBe(1);
  await f.wait(async () => (await records()).length === 0);
  f.s3.put("notice", message("replacement"));
  expect(await queue()).toBe(1);
  await f.wait(async () => (await records())[0]?.repair?.status === "failed");
  const [issue] = await waiting();
  expect(issue?.reason).toContain("changed");
  expect(issue?.reason).not.toContain("Retrying");
  expect(issue?.reason).toContain("Repair mail from S3");
  expect(readdirSync(files("main"))).toEqual([]);
  expect((await f.call("DELETE", "/api/instance/inbox/waiting/" + issue!.id)).status).toBe(204);
  f.s3.put("notice", raw);
  expect(await queue()).toBe(0);
  expect(await waiting()).toEqual([]);
  expect(f.s3.calls).not.toContain(remove);
});

for (const mode of ["all", "one"]) {
  test("explicit repair picks up a restored original for " + mode, async () => {
    await start(true);
    await removeRaw();
    f.s3.objects.delete("inbound/notice");
    expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
    await f.wait(async () => (await records()).length === 0);
    const [issue] = await waiting();
    expect(issue?.reason).toContain("missing from S3");
    f.s3.put("notice", raw, 80);
    await f.restart();
    const response = await f.call(
      "POST",
      kept + (mode === "all" ? "" : "/" + issue!.id) + "/reingest",
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ data: { queued: 1 } });
    await f.wait(async () => (await records())[0]?.repair?.status === "complete");
    expect(await waiting()).toEqual([]);
    const check = watchRaw("main");
    await f.set("s3_keep_days", 0);
    await check();
  });
}

test("expiry detects same-size damage without a prior repair request", async () => {
  await start(true);
  damageRaw("main");
  const check = watchRaw("main");
  f.clock.advance(expiry);
  await check();
});

test("replay after instance rollback verifies the file before marking a recipient served", async () => {
  await f.set("enabled", true);
  const root = f.live.dataDir;
  const snapshot = join(root, "before-delivery");
  const db = f.instanceDb();
  db.run("VACUUM INTO ?", [snapshot]);
  db.close();
  f.s3.put("notice", raw);
  expect(await f.notify("notice")).toBe(200);
  await f.wait(async () => (await records()).length === 1);
  damageRaw("main");
  await f.restart(() => copyFileSync(snapshot, join(root, INSTANCE_DATABASE)));
  expect(await f.notify("notice")).toBe(200);
  await f.wait(async () => (await records()).length === 1);
  const store = f.project();
  try {
    const thread = store.unread(1).threads[0]!;
    const copy = store.thread(thread.uuid)!.messages[0]!;
    expect(await new Response(store.raw(copy.uuid)).text()).toBe(raw);
  } finally {
    store.db.close();
  }
  expect(copyCount("main")).toBe(1);
});

for (const state of ["intact", "damaged", "deleted"]) {
  test("a missing S3 original ends re-ingest with a local copy that is " + state, async () => {
    await start(state === "damaged");
    if (state === "damaged") {
      damageRaw("main");
    } else if (state === "deleted") {
      await deleteMain();
    }
    f.s3.objects.delete("inbound/notice");
    expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
    await f.wait(async () => (await records())[0]?.repair?.status !== "queued");
    expect(await records()).toEqual([]);
    const issues = await waiting();
    if (state === "damaged") {
      expect(issues).toMatchObject([
        { ses_id: "notice", reason: expect.stringContaining("missing from S3") },
      ]);
      expect((await f.live.logs()).includes("missing from S3")).toBe(true);
    } else {
      expect(issues).toEqual([]);
    }
    f.s3.calls.length = 0;
    await f.set("s3_keep_days", 0);
    await f.restart();
    f.clock.advance(90 * minute);
    f.s3.put("barrier");
    expect(await f.notify("barrier")).toBe(200);
    await f.wait(() => !f.s3.has("barrier"));
    expect(f.s3.calls).not.toContain("GET inbound/notice");
    expect(f.s3.calls).not.toContain(remove);
    expect(await waiting()).toEqual(issues);
    if (issues.length) {
      expect((await f.call("DELETE", "/api/instance/inbox/waiting/" + issues[0]!.id)).status).toBe(
        204,
      );
      expect(await waiting()).toEqual([]);
    }
  });
}

test("a missing S3 original ends automatic recovery and allows dismissal", async () => {
  await start(true);
  await removeRaw();
  f.s3.objects.delete("inbound/notice");
  await f.set("s3_keep_days", 0);
  await f.wait(
    async () => (await records()).length === 0 || (await f.live.logs()).includes("stays in S3"),
  );
  expect(await records()).toEqual([]);
  const [issue] = await waiting();
  expect(issue?.reason).toContain("missing from S3");
  expect(await f.live.logs()).not.toContain("stays in S3");
  expect((await f.call("DELETE", "/api/instance/inbox/waiting/" + issue!.id)).status).toBe(204);
  expect(f.s3.calls).not.toContain(remove);
});

test("expiry reports a failed recovery in kept and waiting until the copy is safe", async () => {
  await start(true);
  await removeRaw();
  await hold("main");
  await f.set("s3_keep_days", 0);
  await f.wait(async () => (await f.live.logs()).includes("stays in S3"));
  expect((await records())[0]?.repair).toMatchObject({ status: "failed", failed: 1 });
  expect(await waiting()).toMatchObject([
    { ses_id: "notice", reason: expect.stringContaining("repair failed") },
  ]);
  expect(f.s3.calls).not.toContain(remove);
  const check = watchRaw("main");
  await release("main");
  f.clock.advance(2 * minute);
  await check();
  await f.wait(async () => (await waitingList()).length === 0);
  expect(await waiting()).toEqual([]);
});

test("extending retention keeps an outstanding recovery visible", async () => {
  const path = await movedCcWithFailedCopy();
  await f.set("s3_keep_days", 0);
  await f.wait(async () => (await f.list()).length === 1);
  expect((await f.call("POST", path)).status).toBe(200);
  await f.wait(async () => (await f.live.logs()).includes("stays in S3"));
  expect(await waiting()).toHaveLength(1);
  await f.set("s3_keep_days", 30);
  await f.wait(async () => (await records()).length === 1);
  expect(await waiting()).toHaveLength(1);
  expect((await records())[0]?.repair).toMatchObject({ status: "failed", failed: 1 });
  await expectRepairFailure();
  expect(await waiting()).toHaveLength(1);
  await release("main");
  expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
  await f.wait(async () => (await records())[0]?.repair?.status === "complete");
  expect(await waiting()).toEqual([]);
  expect(f.s3.calls).not.toContain(remove);
});
