import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import { scopedWriteRoutes } from "@/inbox/scoped-write-api";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import { domainRevision, domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { readJson } from "@/test/read-body";
import { mail } from "@/test/inbox/mail";
import { TestClock } from "@/test/server/fixture";

// Sender trust tiers in shared mode (#400): the same answers as the legacy store, through
// the scoped reads, with a project's reach deciding which mailboxes it may see or mark.

let dir: string,
  db: ReturnType<typeof openDatabase>,
  store: InboxStore,
  clock: TestClock,
  mailbox: string,
  solo: string,
  owner: ScopedInboxReads;
const sales = "sales@alpha.test";

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "contact-trust-scoped-"));
  db = openDatabase(dir, "instance.db");
  clock = new TestClock();
  runMigrations(db, dir, clock, instanceMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  mailbox = store.saveMailbox({
    address: "private@unmapped.test",
    aliases: [{ address: sales, display_name: "Sales" }],
  }).uuid;
  solo = store.saveMailbox({ address: "only@beta.test", display_name: "Solo" }).uuid;
  const registry = createRegistry(db, clock);
  for (const slug of ["alpha", "beta"]) {
    registry.add({ slug, name: slug, hostname: slug + ".test" });
  }
  registry.close();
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
  const [a, b] = domainSnapshot(db).projects;
  const first = must(a, "alpha"),
    second = must(b, "beta");
  assign("alpha.test", first.id);
  assign("beta.test", second.id);
  return {
    first,
    second,
    read: new ScopedInboxReads(db, { kind: "project", id: first.id }),
    other: new ScopedInboxReads(db, { kind: "project", id: second.id }),
  };
}

let seq = 0;
async function receive(box: string, from: string, recipient: string) {
  seq += 1;
  clock.advance(1000);
  const raw = Buffer.from(
    mail({
      id: `shared-${seq}@example.org`,
      from: `S <${from}>`,
      to: "list@example.org",
      subject: `shared ${seq}`,
    }),
  );
  return createDelivery(store)(raw, {
    mailbox: box,
    imported: true,
    evidence: {
      state: "complete",
      origin: "fixture",
      reason: "synthetic",
      source: `shared-${seq}`,
      digest: Bun.SHA256.hash(raw, "hex"),
      matches: [{ recipient }],
    },
  });
}

test("inbound mail is seen in its mailbox, unknown in a mailbox outside the project's reach", async () => {
  const { read, other } = projects();
  await receive(mailbox, "writer@sender.test", sales);
  await receive(solo, "writer@sender.test", "only@beta.test");

  expect(read.senderTrust(mailbox, "writer@sender.test")).toEqual({
    address: "writer@sender.test",
    tier: "seen",
    manual: false,
    derived: false,
  });
  expect(read.senderTier(mailbox, "writer@sender.test")).toBe("seen");
  // The beta-only mailbox is outside alpha's reach: no tier leaks across.
  expect(read.senderTrust(solo, "writer@sender.test")).toEqual({
    address: "writer@sender.test",
    tier: "unknown",
    manual: false,
    derived: false,
  });
  expect(other.senderTier(solo, "writer@sender.test")).toBe("seen");
  expect(owner.senderTier(solo, "writer@sender.test")).toBe("seen");
  expect(owner.senderTier(mailbox, "nobody@sender.test")).toBe("unknown");

  // Compose autocomplete still finds the seen sender, in the project and owner views.
  expect(read.contacts("writer", mailbox).map((one) => one.address)).toContain(
    "writer@sender.test",
  );
  expect(owner.contacts("writer", solo).map((one) => one.address)).toContain("writer@sender.test");
});

test("starring through the scoped patch trusts the sender, un-starring keeps it", async () => {
  const { first, read } = projects();
  const delivery = await receive(mailbox, "starry@sender.test", sales);
  const writes = new ScopedInboxWrites(
    store,
    { kind: "project", id: first.id },
    () => {},
    () => true,
  );
  const guard = () => ({ revision: read.revision(), version: read.version() });

  expect(read.senderTier(mailbox, "starry@sender.test")).toBe("seen");
  writes.patch({ uuids: [delivery.thread], starred: true }, guard(), { view: "inbox" });
  expect(read.senderTrust(mailbox, "starry@sender.test")).toMatchObject({
    tier: "trusted",
    manual: false,
    derived: true,
  });
  writes.patch({ uuids: [delivery.thread], starred: false }, guard(), { view: "inbox" });
  expect(read.senderTier(mailbox, "starry@sender.test")).toBe("trusted");
  // And compose still suggests them.
  expect(read.contacts("starry", mailbox).map((one) => one.address)).toContain(
    "starry@sender.test",
  );
});

test("the manual mark route needs inbox:send and the mailbox in scope", async () => {
  const { first, read, other } = projects();
  await receive(mailbox, "marked@sender.test", sales);
  await receive(solo, "marked@sender.test", "only@beta.test");

  const routes = scopedWriteRoutes({
    store,
    assertWritable() {},
    canChange: () => true,
  });
  const route = must(
    routes.find((one) => one.method === "POST" && one.path === "/contacts/trust"),
    "trust route",
  );
  expect(route.permission).toBe("inbox:send");

  function call(
    scope: { kind: "project"; id: string } | { kind: "owner" },
    reads: ScopedInboxReads,
    body: Record<string, unknown>,
  ) {
    return route.handler({
      query: new URLSearchParams("revision=" + reads.revision()),
      scope,
      revision: reads.revision(),
      reads,
      revalidate() {},
      async json() {
        return new Map(Object.entries(body));
      },
    });
  }

  const marked = await call({ kind: "project", id: first.id }, read, {
    mailbox,
    address: "marked@sender.test",
    trusted: true,
  });
  expect(marked.status).toBe(200);
  expect(
    (
      await readJson<{
        data: { address: string; tier: string; manual: boolean; derived: boolean };
      }>(marked)
    ).data,
  ).toEqual({
    address: "marked@sender.test",
    tier: "trusted",
    manual: true,
    derived: false,
  });

  // Alpha cannot mark the beta-only mailbox; the owner can.
  const refused = await call({ kind: "project", id: first.id }, read, {
    mailbox: solo,
    address: "marked@sender.test",
    trusted: true,
  }).catch((error: unknown) => error);
  expect(refused).toMatchObject({ status: 404 });
  const owners = await call({ kind: "owner" }, owner, {
    mailbox: solo,
    address: "marked@sender.test",
    trusted: true,
  });
  expect(owners.status).toBe(200);
  expect(other.senderTier(solo, "marked@sender.test")).toBe("trusted");

  // Clearing the owner's mark returns that sender to seen, in that mailbox only.
  const cleared = await call({ kind: "owner" }, owner, {
    mailbox: solo,
    address: "marked@sender.test",
    trusted: false,
  });
  expect(cleared.status).toBe(200);
  expect(owner.senderTier(solo, "marked@sender.test")).toBe("seen");
  expect(owner.senderTier(mailbox, "marked@sender.test")).toBe("trusted");
});
