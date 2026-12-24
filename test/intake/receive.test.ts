import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  fixture,
  team,
  other,
  unknown,
  prefix,
  minute,
  unrouted,
  message,
  secret,
} from "@/test/intake/fixture";
import { LAST_RESORT_MS } from "@/test/progress";
import { intakeStore } from "@/intake/store";
import { TOPIC } from "@/test/bounces/ses-fixture";
import { request } from "@/test/projects/fixture";
import { PRIMARY, deleteProject } from "@/test/projects/lifecycle-fixture";
import { placeRestoreHold, holdRecord, releaseRestoreHold } from "@/settings/hold";

// What hangs or spins is ended, by name, by the fixture's wait.
setDefaultTimeout(LAST_RESORT_MS);

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture(false);
});
afterEach(() => f.close());

test("off and restore hold consume nothing, an unclaimed host accepts only signed notices for the saved topic, bucket and prefix", async () => {
  f.s3.put("one");
  expect(await f.notify("one")).toBe(404);
  f.clock.advance(6 * minute);
  expect(f.s3.calls).toEqual([]);
  await f.set("enabled", true);
  expect(await f.notify("one", [team], {}, TOPIC, true)).toBe(400);
  expect(await f.notify("one", [team], {}, TOPIC + "-other")).toBe(400);
  expect(await f.notify("one", [team], {}, TOPIC, false, "alpha.example.com")).toBe(404);
  for (const [bucketName, objectKey] of [
    ["other-mail", "inbound/one"],
    ["example-mail", "outside/one"],
    ["example-mail", "inbound/../one"],
    ["example-mail", "inbound/two"],
  ]) {
    expect(await f.notify("one", [team], { action: { type: "S3", bucketName, objectKey } })).toBe(
      400,
    );
  }
  const SubscribeURL =
    "https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&Token=example";
  expect(
    await f.post({
      Type: "SubscriptionConfirmation",
      Message: "Confirm",
      Token: "example",
      SubscribeURL,
    }),
  ).toBe(200);
  expect(f.sns.requests).toContain(SubscribeURL);
  expect(f.s3.calls).toEqual(["list"]);
  expect(await f.notify("one", [team], {}, TOPIC, false, "unknown.example.org")).toBe(200);
  await f.wait(() => !f.s3.has("one"));
  await f.restart(() => {
    const db = f.instanceDb();
    placeRestoreHold(db, f.clock.now().toISOString());
    db.close();
  });
  f.s3.put("held", message("held"), 80);
  f.s3.calls.length = 0;
  expect(await f.notify("held")).toBe(503);
  f.clock.advance(6 * minute);
  expect((await f.call("POST", "/api/instance/inbox/check")).status).toBe(503);
  expect(f.s3.calls).toEqual([]);
});

test("one copy per mailbox across projects, partial requeue after deletion, discard and CSRF", async () => {
  await f.set("enabled", true);
  f.s3.put("shared");
  const to = ["ALIAS+tag@example.com", other, "catch@example.com", unknown];
  expect(await f.notify("shared", to)).toBe(200);
  expect(await f.notify("shared", to)).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  const row = (await f.list())[0]!;
  expect(row).toMatchObject({
    subject: "Private shared",
    from: { address: "sender@example.net", name: "Sender" },
    recipients: [unknown],
  });
  expect(f.s3.has("shared")).toBe(true);
  for (const slug of ["main", "alpha"]) {
    const store = f.project(slug);
    const threads = store.unread(10).threads;
    expect(threads).toHaveLength(1);
    expect(store.thread(threads[0]!.uuid)?.messages[0]?.delivered_to).toBe(
      slug === "main" ? "catch@example.com" : "alias@example.com",
    );
    store.patch({ uuids: [threads[0]!.uuid], folder: "trash" });
    await store.deleteThreads([threads[0]!.uuid]);
    store.db.close();
  }
  await f.restart();
  const route = unrouted + "/" + row.id;
  expect((await request(f.live.port, PRIMARY, unrouted)).status).toBe(401);
  expect(
    (
      await request(f.live.port, PRIMARY, route, {
        method: "DELETE",
        headers: { cookie: f.live.operator.cookie },
      })
    ).status,
  ).toBe(403);
  expect(await (await f.call("POST", route)).json()).toEqual({ data: { delivered: false } });
  const main = f.project();
  main.saveMailbox({ address: unknown });
  main.db.close();
  expect(await (await f.call("POST", route)).json()).toEqual({ data: { delivered: true } });
  expect(f.s3.has("shared")).toBe(false);
  expect(
    Object.fromEntries(f.live.instance.inboxes().map((p) => [p.slug, p.unread(0).unread])),
  ).toEqual({ main: 1, alpha: 0 });
  f.s3.put("discard");
  expect(await f.notify("discard", ["nobody@example.org"])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  expect((await f.call("DELETE", unrouted + "/" + (await f.list())[0]!.id)).status).toBe(204);
  await f.wait(() => !f.s3.has("discard"));
  expect(await f.list()).toEqual([]);
});

test("connection check uses saved credentials and reports only fixed diagnostics", async () => {
  const check = async () => (await f.call("POST", "/api/instance/inbox/check")).text();
  expect(await (await f.call("GET", "/api/instance/settings")).text()).not.toContain(secret);
  for (const [code, expected] of Object.entries({
    AccessDenied: "ListBucket",
    NoSuchBucket: "bucket name",
    InvalidAccessKeyId: "credentials",
    PermanentRedirect: "region",
  })) {
    f.s3.errors.set("list", code);
    const response = await check();
    expect(response).toContain(expected);
    expect(response).not.toContain(secret);
  }
  f.s3.errors.clear();
  expect(await check()).toContain("empty");
  f.s3.put("one");
  f.s3.errors.set("GET " + prefix + "one", "AccessDenied");
  expect(await check()).toContain("GetObject");
  f.s3.errors.clear();
  expect(await check()).toContain("successfully");
  expect(f.s3.has("one")).toBe(true);
});

test("a project removed during the read leaves its unmatched recipient waiting", async () => {
  await f.set("enabled", true);
  const alpha = f.project("alpha");
  alpha.saveMailbox({ address: "me@example.org" });
  alpha.db.close();
  f.s3.put("late");
  f.s3.errors.set("GET inbound/late", "stall");
  expect(await f.notify("late", ["me@example.org"])).toBe(200);
  await f.wait(() => f.s3.calls.includes("GET inbound/late"));
  expect((await deleteProject(f.live, "alpha")).status).toBe(200);
  f.clock.advance(31_000);
  f.s3.errors.clear();
  await f.restart();
  f.clock.advance(3 * minute);
  await f.wait(async () => (await f.list()).length === 1);
  expect(f.s3.has("late")).toBe(true);
});

test("one restored project waits while its peer receives the same message", async () => {
  await f.restart(() => {
    const alpha = f.project("alpha");
    placeRestoreHold(alpha.db, f.clock.now().toISOString());
    alpha.db.close();
  });
  await f.set("enabled", true);
  f.s3.put("held-project");
  expect(await f.notify("held-project", [other, team])).toBe(200);
  const unread = (slug: string) =>
    f.live.instance
      .inboxes()
      .find((p) => p.slug === slug)
      ?.unread(0).unread;
  await f.wait(() => unread("main") === 1);
  expect(unread("alpha")).toBe(0);
  await f.wait(() => counts().waiting === 1);
  expect(await (await f.call("GET", "/api/instance/inbox/waiting")).json()).toMatchObject({
    data: [{ ses_id: "held-project", recipients: [other] }],
  });
  expect(f.s3.has("held-project")).toBe(true);
  await f.restart(() => {
    const alpha = f.project("alpha");
    const hold = holdRecord(alpha.db)!;
    releaseRestoreHold(alpha.db, hold, f.clock.now().toISOString());
    alpha.db.close();
  });
  await f.wait(() => !f.s3.has("held-project"));
  expect(unread("alpha")).toBe(1);
  expect(unread("main")).toBe(1);
});

function counts() {
  const db = f.instanceDb();
  try {
    return intakeStore({ db, clock: f.clock }, () => {}).counts();
  } finally {
    db.close();
  }
}

test("summary ignores fresh work, alerts on age and failed attempts, and lists unrouted separately", async () => {
  await f.set("enabled", true);
  f.s3.put("first");
  f.s3.errors.set("GET inbound/first", "stall");
  expect(await f.notify("first")).toBe(200);
  await f.wait(() => f.s3.calls.includes("GET inbound/first"));
  f.s3.put("queued");
  expect(await f.notify("queued")).toBe(200);
  await f.set("enabled", false);
  expect(counts()).toEqual({ kept: 0, waiting: 0, unrouted: 0 });
  f.clock.advance(minute);
  await f.wait(() => counts().waiting === 1);
  f.clock.advance(9 * minute);
  expect(counts()).toEqual({ kept: 0, waiting: 2, unrouted: 0 });
  f.s3.errors.clear();
  await f.set("enabled", true);
  await f.wait(() => !f.s3.has("first") && !f.s3.has("queued"));
  expect(counts().waiting).toBe(0);
  expect(await f.notify("missing")).toBe(200);
  f.s3.put("unclaimed");
  expect(await f.notify("unclaimed", [unknown])).toBe(200);
  await f.wait(() => counts().unrouted === 1);
  expect(counts()).toEqual({ kept: 0, waiting: 1, unrouted: 1 });
  const main = f.project();
  main.saveMailbox({ address: unknown });
  main.db.close();
  const db = f.instanceDb();
  intakeStore({ db, clock: f.clock }, () => {}).addressesChanged();
  db.close();
  f.clock.advance(minute);
  await f.wait(() => !f.s3.has("unclaimed"));
  expect(counts()).toEqual({ kept: 0, waiting: 1, unrouted: 0 });
});

test("a newly matched address on hold waits and cannot be discarded as unrouted", async () => {
  await f.set("enabled", true);
  f.s3.put("held");
  expect(await f.notify("held", [unknown])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  const id = (await f.list())[0]!.id;
  await f.restart(() => {
    const alpha = f.project("alpha");
    alpha.saveMailbox({ address: unknown });
    placeRestoreHold(alpha.db, f.clock.now().toISOString());
    alpha.db.close();
  });
  await f.wait(() => f.s3.calls.filter((call) => call === "GET inbound/held").length === 2);
  f.s3.put("next");
  expect(await f.notify("next")).toBe(200);
  await f.wait(() => !f.s3.has("next"));
  expect(counts()).toEqual({ kept: 0, waiting: 1, unrouted: 0 });
  expect(await f.list()).toEqual([]);
  expect((await f.call("DELETE", unrouted + "/" + id)).status).toBe(409);
  expect(f.s3.has("held")).toBe(true);
  await f.restart(() => {
    const alpha = f.project("alpha");
    releaseRestoreHold(alpha.db, holdRecord(alpha.db)!, f.clock.now().toISOString());
    alpha.db.close();
  });
  await f.wait(() => !f.s3.has("held"));
  expect(
    f.live.instance
      .inboxes()
      .find((p) => p.slug === "alpha")
      ?.unread(0).unread,
  ).toBe(1);
});

test("discard rechecks ownership even while a live delivery delays the address recheck", async () => {
  await f.set("enabled", true);
  f.s3.put("claimed");
  expect(await f.notify("claimed", [unknown])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  const id = (await f.list())[0]!.id;
  f.s3.put("busy");
  const get = "GET inbound/busy";
  f.s3.errors.set(get, "stall");
  expect(await f.notify("busy")).toBe(200);
  await f.wait(() => f.s3.calls.includes(get));
  const main = f.project();
  main.saveMailbox({ address: unknown });
  main.db.close();
  expect((await f.call("DELETE", unrouted + "/" + id)).status).toBe(409);
  expect(await f.list()).toEqual([]);
  f.s3.release(get);
  await f.wait(() => !f.s3.objects.size);
  expect(
    f.live.instance
      .inboxes()
      .find((p) => p.slug === "main")
      ?.unread(0).unread,
  ).toBe(2);
});
