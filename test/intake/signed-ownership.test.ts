import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { ADDRESS_MOVED } from "@/inbox/types";
import type { WaitingMessage } from "@/inbox/types";
import { placeRestoreHold } from "@/settings/hold";
import { fixture, message, minute, other, team, unknown, unrouted } from "@/test/intake/fixture";
import { LAST_RESORT_MS } from "@/test/progress";
import { api, request, sessionHeaders } from "@/test/projects/fixture";
import { deleteProject, projectSession } from "@/test/projects/lifecycle-fixture";
import { readJson } from "@/test/read-body";

// What hangs or spins is ended, by name, by the fixture's wait.
setDefaultTimeout(LAST_RESORT_MS);

let f: Awaited<ReturnType<typeof fixture>>;
const alias = "alias@example.com";
const get = "GET inbound/notice";
const boxes = (slug: string) => "/api/instance/inbox/projects/" + slug + "/mailboxes";
const copies = (slug: string) =>
  f.live.instance
    .inboxes()
    .find((p) => p.slug === slug)
    ?.unread(0).unread;
const late = async () =>
  (
    await readJson<{ data: Array<WaitingMessage> }>(
      await f.call("GET", "/api/instance/inbox/waiting"),
    )
  ).data;

beforeEach(async () => {
  f = await fixture();
  f.s3.put("notice");
});
afterEach(() => f.close());

async function box(slug = "alpha") {
  const { data } = await readJson<{ data: Array<{ uuid: string }> }>(
    await f.call("GET", boxes(slug)),
  );
  return boxes(slug) + "/" + data[0]!.uuid;
}
async function assign(address: string, slug = "main") {
  expect((await f.call("POST", boxes(slug), { address })).status).toBe(200);
}
async function drop() {
  const host = "alpha.example.com";
  const headers = sessionHeaders(await projectSession(f.live, host));
  const create = (path: string, body: unknown) =>
    request(f.live.port, host, path, { method: "POST", headers, body: JSON.stringify(body) });
  const name = "mail-manager";
  const role = await readJson<{ data: { id: number } }>(
    await create("/api/roles/users", { name, permissions: ["inbox:manage"] }),
  );
  const { data } = await readJson<{ data: { username: string; password: string } }>(
    await create("/api/users", {
      username: name,
      type: "api",
      status: "enabled",
      user_role_id: role.data.id,
    }),
  );
  const auth = "Basic " + btoa(data.username + ":" + data.password);
  const path = "/api/inbox/mailboxes/" + (await box()).split("/").at(-1) + "?delete_mail=true";
  expect((await api(f.live.port, host, auth, "DELETE", path)).status).toBe(204);
}
async function releaseAlias() {
  expect((await f.call("PUT", await box(), { aliases: [] })).status).toBe(200);
}
async function fail(address: string) {
  f.s3.errors.set(get, "AccessDenied");
  expect(await f.notify("notice", [address])).toBe(200);
  await f.wait(async () => (await late()).length === 1);
  f.clock.advance(1000);
}
async function review(address: string) {
  await f.wait(async () => (await f.list()).length === 1 || !f.s3.has("notice"));
  const [row] = await f.list();
  expect(row).toMatchObject({ reason: ADDRESS_MOVED, recipients: [address] });
  expect(f.s3.has("notice")).toBe(true);
  return row!.id;
}
async function approve(id: number) {
  expect(await (await f.call("POST", unrouted + "/" + id)).json()).toEqual({
    data: { delivered: true },
  });
  await f.wait(() => !f.s3.has("notice"));
}

const noTime = { mailTimestamp: null, timestamp: null };
const future = "2099-01-01T00:00:00.000Z";
for (const [description, times] of [
  ["both timestamps missing", noTime],
  ["both timestamps unreadable", { mailTimestamp: "invalid", timestamp: "invalid" }],
  ["both timestamps in the future", { mailTimestamp: future, timestamp: future }],
  ["only an action time", { mailTimestamp: null }],
  ["a future mail time and a current action time", { mailTimestamp: future }],
] as const) {
  test("a signed Bcc needs review after a move with " + description, async () => {
    f.clock.advance(1000);
    await releaseAlias();
    await assign(alias);
    f.clock.advance(1000);
    const received = f.clock.now().toISOString();
    expect(await f.notify("notice", [alias], times)).toBe(200);
    const id = await review(alias);
    expect((await f.list())[0]?.received_at).toBe(received);
    expect(copies("main")).toBe(0);
    await approve(id);
    expect(copies("main")).toBe(1);
    expect(
      f.live.instance
        .inboxes()
        .find((p) => p.slug === "main")
        ?.unread(1).threads[0]?.last_message_at,
    ).toBe(received);
  });
}

for (const [description, micros] of [
  ["equal to SNS publication delivers automatically", 123],
  ["one microsecond after SNS publication needs review", 124],
] as const) {
  test("a signed receipt " + description, async () => {
    f.clock.advance(1000);
    await releaseAlias();
    await assign(alias);
    f.clock.advance(1000);
    const time = f.clock.now().toISOString().slice(0, -1);
    const times = { snsTimestamp: time + "123Z", mailTimestamp: time + micros + "Z" };
    expect(await f.notify("notice", [alias], times)).toBe(200);
    if (micros === 124) {
      await review(alias);
      expect(copies("main")).toBe(0);
    } else {
      await f.wait(async () => !f.s3.has("notice") || (await f.list()).length > 0);
      expect(copies("main")).toBe(1);
      expect(await f.list()).toEqual([]);
    }
  });
}

test("the signed SNS time bounds the receipt time even if handling is delayed", async () => {
  f.clock.advance(1000);
  await releaseAlias();
  await assign(alias);
  f.clock.advance(1000);
  const snsTimestamp = f.clock.now().toISOString();
  f.clock.advance(minute);
  expect(await f.notify("notice", [alias], { snsTimestamp })).toBe(200);
  await review(alias);
  expect((await f.list())[0]?.received_at).toBe(snsTimestamp);
});

test("an unknown receipt time still delivers to continuous owners and a first assignment", async () => {
  const exact = "orders@example.com";
  await assign(exact);
  f.clock.advance(minute);
  expect(await f.notify("notice", [team, exact, unknown], noTime)).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  expect((await f.list())[0]?.recipients).toEqual([unknown]);
  expect(copies("main")).toBe(2);
  await assign(unknown, "alpha");
  await f.wait(() => !f.s3.has("notice"));
  expect(copies("alpha")).toBe(1);
});

test("a project's own catch-all stays in control when it drops an alias and receipt time is unknown", async () => {
  const address = "parts@example.com";
  const main = await box("main");
  f.clock.advance(1000);
  const aliases = [{ address, display_name: "Parts" }];
  expect((await f.call("PUT", main, { aliases })).status).toBe(200);
  f.clock.advance(1000);
  expect((await f.call("PUT", main, { aliases: [] })).status).toBe(200);
  expect(await f.notify("notice", [address], noTime)).toBe(200);
  await f.wait(async () => !f.s3.has("notice") || (await f.list()).length > 0);
  expect(copies("main")).toBe(1);
  expect(await f.list()).toEqual([]);
});

test("unknown receipt time survives a restart and a later sweep after a failed read", async () => {
  f.clock.advance(1000);
  await releaseAlias();
  await assign(alias);
  f.clock.advance(1000);
  f.s3.put("notice");
  f.s3.errors.set(get, "AccessDenied");
  expect(await f.notify("notice", [alias], noTime)).toBe(200);
  await f.wait(async () => (await late()).length === 1);
  expect((await late())[0]).toMatchObject({
    received_at: f.clock.now().toISOString(),
    reason: expect.stringContaining(ADDRESS_MOVED),
  });
  await f.restart(() => {
    f.s3.errors.clear();
    f.clock.advance(76 * minute);
  });
  await review(alias);
  expect(copies("main")).toBe(0);
});

test("an unknown late signed Bcc checks releases from before the S3 write", async () => {
  await f.set("s3_keep_days", 30);
  f.clock.advance(1000);
  await releaseAlias();
  await assign(alias);
  f.clock.advance(1000);
  const written = f.clock.now().toISOString();
  f.s3.put("notice");
  f.clock.advance(76 * minute);
  await f.wait(async () =>
    (await (await f.call("GET", "/api/instance/inbox/kept")).text()).includes("notice"),
  );
  expect(copies("main")).toBe(1);
  expect(await f.notify("notice", [team, alias], noTime)).toBe(200);
  await f.wait(async () => (await f.list()).length > 0 || copies("main") !== 1);
  expect((await f.list())[0]).toMatchObject({
    reason: ADDRESS_MOVED,
    recipients: [alias],
    received_at: written,
  });
  expect(copies("main")).toBe(1);
});

test("a late notice with unknown arrival keeps an approved sweep delivery and adds the Bcc", async () => {
  await f.set("s3_keep_days", 30);
  f.s3.put("notice", message("notice").replace(team, alias));
  f.clock.advance(1000);
  await releaseAlias();
  await assign(alias);
  f.clock.advance(76 * minute);
  const id = await review(alias);
  expect(await (await f.call("POST", unrouted + "/" + id)).json()).toEqual({
    data: { delivered: true },
  });
  expect(copies("main")).toBe(1);
  expect(await f.notify("notice", [alias, other], noTime)).toBe(200);
  await f.wait(() => copies("alpha") === 1);
  expect(await f.list()).toEqual([]);
  expect(copies("main")).toBe(1);
});

for (const recipient of [other, "help+orders@example.com", "alias+tag@example.com"]) {
  test(
    "a failed signed delivery cannot fall through to another project's catch-all after deleting " +
      recipient,
    async () => {
      await fail(recipient);
      await drop();
      f.s3.errors.clear();
      f.clock.advance(2 * minute);
      const id = await review(recipient);
      expect(copies("main")).toBe(0);
      await approve(id);
      expect(copies("main")).toBe(1);
    },
  );
}

for (const slug of ["alpha", "main"]) {
  test(
    "a signed notice held for a deleted mailbox cannot follow a recreation in " + slug,
    async () => {
      await fail(other);
      await drop();
      await assign(other, slug);
      f.s3.errors.clear();
      await f.restart();
      await review(other);
      expect(copies(slug)).toBe(0);
    },
  );
}

test("an unrouted signed address waits across a temporary assignment, but a first assignment still delivers", async () => {
  const first = "first@example.org";
  expect(await f.notify("notice", [unknown, first])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  f.clock.advance(minute);
  const alpha = f.project("alpha");
  const uuid = alpha.mailboxes()[0]!.uuid;
  alpha.saveMailbox({ aliases: [{ address: unknown, display_name: "New" }] }, uuid);
  alpha.saveMailbox({ aliases: [] }, uuid);
  alpha.db.close();
  f.clock.advance(minute);
  await assign(first);
  await f.wait(() => copies("main") === 1);
  const id = await review(unknown);
  await assign(unknown);
  await f.restart();
  expect(await review(unknown)).toBe(id);
  expect(copies("main")).toBe(1);
  await approve(id);
  expect(copies("main")).toBe(2);
});

test("adding an exact address to its own catch-all project keeps delivery automatic", async () => {
  const address = "sales@example.com";
  await fail(address);
  await assign(address);
  f.s3.errors.clear();
  f.clock.advance(2 * minute);
  await f.wait(async () => !f.s3.has("notice") || (await f.list()).length > 0);
  expect(f.s3.has("notice")).toBe(false);
  expect(copies("main")).toBe(1);
});

test("ownership is checked again after grouping even when the destination UUID is unchanged", async () => {
  const second = "orders@example.org";
  await assign(second);
  f.clock.advance(minute);
  const main = f.project();
  try {
    // The first mailbox commit coincides with release and reassignment of the second address.
    main.db.exec(`CREATE TRIGGER reassign AFTER INSERT ON inbox_messages BEGIN
      UPDATE inbox_address_changes SET released_at='${f.clock.now().toISOString()}',assigned_at='${f.clock.now().toISOString()}'
      WHERE digest='${Bun.SHA256.hash(second, "hex")}';
    END`);
    expect(await f.notify("notice", [team, second])).toBe(200);
    await f.wait(async () => !f.s3.has("notice") || (await late()).length > 0);
    expect(copies("main")).toBe(1);
    expect((await late())[0]).toMatchObject({
      recipients: [second],
      reason: expect.stringContaining(ADDRESS_MOVED),
    });
    expect(f.s3.has("notice")).toBe(true);
  } finally {
    main.db.close();
  }
});

test("approval during a stalled read does not follow a second ownership change", async () => {
  await fail(alias);
  await releaseAlias();
  const [issue] = await late();
  expect(issue?.reason).toContain(ADDRESS_MOVED);
  f.s3.errors.set(get, "stall");
  f.s3.calls.length = 0;
  const retry = f.call("POST", unrouted + "/" + issue!.id);
  await f.wait(() => f.s3.calls.includes(get));
  await assign(alias, "alpha");
  f.s3.release(get);
  expect(await (await retry).json()).toEqual({ data: { delivered: false } });
  await review(alias);
  expect(copies("main")).toBe(0);
  expect(copies("alpha")).toBe(0);
});

test("a pending signed delivery shows the move during S3 failure and accepts manual approval", async () => {
  await fail(alias);
  await releaseAlias();
  await assign(alias);
  const [issue] = await late();
  expect(issue?.reason).toContain(ADDRESS_MOVED);
  expect(issue?.recipients).toEqual([alias]);
  f.s3.errors.clear();
  await approve(issue!.id);
  expect(copies("main")).toBe(1);
});

test("a held project cannot redirect a signed alias while its other recipient is safe", async () => {
  await f.restart(() => {
    const alpha = f.project("alpha");
    placeRestoreHold(alpha.db, f.clock.now().toISOString());
    alpha.db.close();
  });
  expect(await f.notify("notice", [team, alias])).toBe(200);
  await f.wait(async () => (await late()).length === 1);
  f.clock.advance(1000);
  await releaseAlias();
  await assign(alias);
  f.clock.advance(2 * minute);
  await review(alias);
  expect(copies("main")).toBe(1);
});

test("a pending signed recipient cannot follow a deleted project", async () => {
  await fail(other);
  expect((await deleteProject(f.live, "alpha")).status).toBe(200);
  await assign(other);
  f.s3.errors.clear();
  await f.restart();
  await review(other);
  expect(copies("main")).toBe(0);
});

test("a late signed notice checks ownership from receipt, including a Bcc and a first assignment before discovery", async () => {
  const timestamp = f.clock.now().toISOString();
  f.clock.advance(minute);
  await releaseAlias();
  await assign(unknown);
  f.clock.advance(75 * minute);
  expect(await f.notify("notice", [team, alias, unknown], { timestamp })).toBe(200);
  await f.wait(async () => (await f.list()).length === 1 || !f.s3.has("notice"));
  expect((await f.list())[0]).toMatchObject({
    reason: ADDRESS_MOVED,
    recipients: [alias, unknown],
  });
  expect(copies("main")).toBe(1);
});

test("replay after the mailbox commit and a failed intake commit cannot deliver to the new alias owner", async () => {
  const db = f.instanceDb();
  db.run(
    "CREATE TRIGGER interrupt BEFORE UPDATE OF recipients_json ON inbox_intake BEGIN SELECT RAISE(ABORT,'disk full'); END",
  );
  db.close();
  expect(await f.notify("notice", [alias])).toBe(200);
  await f.wait(async () => (await late()).length === 1);
  expect(copies("alpha")).toBe(1);
  await f.restart(() => {
    f.clock.advance(minute);
    const original = f.project("alpha");
    original.saveMailbox({ aliases: [] }, original.mailboxes()[0]!.uuid);
    original.db.close();
    const instance = f.instanceDb();
    instance.run("DROP TRIGGER interrupt");
    instance.close();
  });
  await review(alias);
  expect(copies("main")).toBe(0);
  expect(copies("alpha")).toBe(1);
});
