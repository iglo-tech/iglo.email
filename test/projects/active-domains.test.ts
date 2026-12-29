import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerDomainRoutes } from "@/admin/instance/routes";
import { createApp, createErrorLogger } from "@/app";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createTranslation } from "@/i18n/i18n";
import { createDomainManagement } from "@/inbox/domain-management";
import { InboxStore } from "@/inbox/store";
import { domainChangedSince } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { Router } from "@/server/router";
import { placeRestoreHold } from "@/settings/hold";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { createAdminAccountStore } from "@/users/account";
import { createInstanceAuth } from "@/users/instance-auth";

const rootUrl = "https://owner.test";
const url = rootUrl + "/api/instance/domain-mappings";
const headers = {
  cookie: "instance_session=" + "x".repeat(43),
  "x-csrf-token": "token",
  "content-type": "application/json",
};
const domain = "BÜCHER.test.";
const unmap = { domain, project_id: null };

async function fixture() {
  const clock = new TestClock();
  const dataDir = mkdtempSync(join(tmpdir(), "active-domains-"));
  function migrated() {
    const db = new Database(":memory:", { strict: true, safeIntegers: true });
    db.run("PRAGMA foreign_keys=ON");
    runMigrations(db, dataDir, clock, instanceMigrations);
    return db;
  }
  const db = migrated();
  const held = migrated();
  placeRestoreHold(held, clock.now().toISOString());
  const app = createApp({
    bootstrap: {
      dataDir,
      host: "owner.test",
      port: 0,
      rootUrl,
      initialAdmin: { user: undefined, password: undefined },
    },
    db,
    clock,
    i18n: createTranslation(),
    logger: createErrorLogger(),
  });
  const account = createAdminAccountStore(db, clock);
  account.create("owner", "unused");
  account.createSession("x".repeat(43), "token", 60_000);
  const auth = await createInstanceAuth({ account, clock, rootUrl, change: () => {} });
  const registry = createRegistry(db, clock);
  const served = new Map<string, Database>();
  const management = createDomainManagement(
    db,
    { assertWritable() {}, held: () => false },
    (slug) => served.get(slug),
  );
  const router = new Router();
  registerDomainRoutes(router, auth, management);
  function add(slug: string) {
    registry.add({ slug, name: slug, hostname: slug + ".test" });
    served.set(slug, db);
  }
  const call = (init?: RequestInit) => router.handle(app, new Request(url, { headers, ...init }));
  const put = (revision: number, mappings: unknown) =>
    call({ method: "PUT", body: JSON.stringify({ revision, mappings }) });
  async function get() {
    const response = await call();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return (await readJson<{ data: ReturnType<typeof management.snapshot> }>(response)).data;
  }
  return {
    clock,
    db,
    dataDir,
    held,
    served,
    registry,
    management,
    call,
    put,
    get,
    add,
    close() {
      registry.close();
      account.close();
      held.close();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
afterEach(() => f.close());

test("active owner mapping batches validate the complete change and retain release history independently of routing", async () => {
  expect(await f.get()).toMatchObject({ staged: false, projects: [], mappings: [] });
  f.add("main");
  f.add("news");
  const initial = await f.get();
  expect(initial.mappings).toEqual([]);
  const [a, b] = initial.projects;
  const first = { domain, project_id: a!.id };
  const move = { domain, project_id: b!.id };
  for (const mappings of [
    [],
    [{}],
    [null],
    [{ domain }],
    [{ ...first, slug: "main" }],
    [first, { domain: "xn--bcher-kva.test", project_id: null }],
  ]) {
    expect((await f.put(initial.revision, mappings)).status).toBe(400);
  }
  expect(
    (await f.put(initial.revision, [first, { domain: "other.test", project_id: "news" }])).status,
  ).toBe(409);
  expect(await f.get()).toEqual(initial);
  expect(domainChangedSince(f.db, domain, "")).toBe(false);
  const store = new InboxStore(f.db, f.dataDir, f.clock);
  await store.prepare();
  store.saveMailbox({ address: "team@xn--bcher-kva.test" });
  const history = store.routingHistory("");
  const saved = await f.put(initial.revision, [first]);
  expect(saved.status).toBe(200);
  expect(await readJson(saved)).toMatchObject({
    data: { staged: false, mappings: [{ domain: "xn--bcher-kva.test", project_id: a!.id }] },
  });
  const current = await f.get();
  expect(current.revision).toBe(initial.revision + 1);
  expect((await f.put(initial.revision, [move])).status).toBe(409);
  f.clock.advance(1);
  const since = f.clock.now().toISOString();
  expect((await f.put(current.revision, [first])).status).toBe(200);
  expect(domainChangedSince(f.db, domain, since)).toBe(false);
  expect((await f.put(current.revision, [move])).status).toBe(200);
  expect(domainChangedSince(f.db, domain, since)).toBe(true);
  f.clock.advance(1);
  expect((await f.put((await f.get()).revision, [unmap])).status).toBe(200);
  expect((await f.get()).mappings).toEqual([]);
  expect(domainChangedSince(f.db, domain, f.clock.now().toISOString())).toBe(true);
  expect((await f.put((await f.get()).revision, [move])).status).toBe(200);
  f.clock.advance(1);
  f.registry.remove("news");
  f.add("news");
  expect(domainChangedSince(f.db, domain, f.clock.now().toISOString())).toBe(true);
  expect((await f.get()).mappings).toEqual([]);
  expect((await f.put((await f.get()).revision, [move])).status).toBe(409);
  expect(store.routingHistory("")).toEqual(history);
});

test("both endpoints enforce owner sessions and PUT rechecks after reading the body", async () => {
  for (const method of ["GET", "PUT"]) {
    expect(
      (await f.call({ method, headers: { cookie: "session=" + "x".repeat(43) } })).status,
    ).toBe(401);
    expect(
      (await f.call({ method, headers: { ...headers, authorization: "Bearer test" } })).status,
    ).toBe(401);
  }
  expect((await f.call({ method: "PUT", headers: { cookie: headers.cookie } })).status).toBe(403);
  expect(
    (await f.call({ method: "PUT", headers: { ...headers, origin: "https://another.test" } }))
      .status,
  ).toBe(403);
  f.add("news");
  const { revision, projects } = await f.get();
  const pending = f.put(revision, [{ domain, project_id: projects[0]!.id }]);
  f.clock.advance(60_001);
  expect((await pending).status).toBe(401);
  expect(domainChangedSince(f.db, domain, "")).toBe(false);
});

test("held or retiring projects and an active send prevent publication", async () => {
  f.add("a");
  f.add("b");
  const { revision, projects } = await f.get();
  const first = { domain, project_id: projects[0]!.id };
  const second = { domain, project_id: projects[1]!.id };
  expect((await f.put(revision, [first])).status).toBe(200);
  const saved = await f.get();
  for (const slug of ["a", "b"]) {
    f.served.delete(slug);
    expect((await f.put(saved.revision, [second])).status).toBe(409);
    f.served.set(slug, f.held);
    expect((await f.put(saved.revision, [second])).status).toBe(409);
    expect(() => f.management.assertDeletion(slug)).toThrow("held");
    f.served.set(slug, f.db);
  }
  const store = new InboxStore(f.db, f.dataDir, f.clock);
  await store.prepare();
  const box = store.saveMailbox({ address: "team@xn--bcher-kva.test" });
  const draft = await store.createDraft({
    mailbox: box.uuid,
    from: box.address,
    to: [],
    cc: [],
    bcc: [],
    subject: "test",
    html: "",
  });
  expect(
    await store.beginSend(
      draft.uuid,
      { revision: draft.revision, attachments: [] },
      "id@away.test",
      Buffer.from("Subject: test\r\n\r\n"),
    ),
  ).toBe(true);
  expect((await f.put(saved.revision, [unmap])).status).toBe(409);
  expect(() => f.management.assertDeletion("a")).toThrow("send");
  expect(await f.get()).toEqual(saved);
  store.settle(draft.uuid, { status: "failed" });
  expect((await f.put(saved.revision, [second])).status).toBe(200);
  placeRestoreHold(f.db, f.clock.now().toISOString());
  expect((await f.put((await f.get()).revision, [unmap])).status).toBe(409);
});
