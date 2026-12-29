import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createErrorLogger } from "@/app";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { writeTransaction } from "@/db/transaction";
import { createDelivery } from "@/inbox/deliver";
import { InboxStore } from "@/inbox/store";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { createPushClient } from "@/push/client";
import { createPushLoop } from "@/push/loop";
import { createOwnerPush, createPushStore, enqueuePush } from "@/push/store";
import { createOwnerOverview } from "@/push/summary";
import { createVapid } from "@/push/vapid";
import { device, payload, pushService } from "@/test/push/fixture";
import { TestClock } from "@/test/server/fixture";
import { untilState } from "@/test/wait";

let db: ReturnType<typeof openDatabase>,
  clock: TestClock,
  root: string,
  inbox: InboxStore,
  mailbox: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "owner-push-"));
  clock = new TestClock();
  db = openDatabase(root, "instance.db");
  runMigrations(db, root, clock, instanceMigrations);
  inbox = new InboxStore(db, root, clock);
  await inbox.prepare();
  mailbox = inbox.saveMailbox({ address: "team@unassigned.test" }).uuid;
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function receive(id: string, ...addresses: Array<string>) {
  const raw = Buffer.from(
    `From: Ana <ana@away.test>\r\nMessage-ID: <${id}@away.test>\r\nSubject: ${id}\r\n\r\nHello`,
  );
  return createDelivery(inbox)(raw, {
    mailbox,
    evidence: {
      state: addresses.length ? "complete" : "unknown",
      origin: "ses",
      source: id,
      reason: "test",
      digest: Bun.SHA256.hash(raw, "hex"),
      matches: addresses.map((recipient) => ({ recipient })),
    },
  });
}

test("owner overview counts unassigned and mixed mail once across project mapping changes", async () => {
  const registry = createRegistry(db, clock);
  const overview = createOwnerOverview(
    db,
    () => registry.list(),
    () => ({ waiting: 3, unrouted: 4, kept: 5 }),
  );
  await receive("unknown");
  const one = await receive("one", "a@one.test");
  await receive("both", "a@one.test", "b@two.test");
  expect(overview.summary(false)).toMatchObject({
    projects: [],
    unread: 3,
    waiting: 3,
    unrouted: 4,
    kept: 5,
    receiving: false,
  });
  for (const slug of ["alpha", "beta"]) {
    registry.add({ slug, name: slug, hostname: slug + ".test" });
  }
  const { projects, revision } = domainSnapshot(db);
  const alpha = projects[0]!.id,
    beta = projects[1]!.id;
  const mixed = updateDomains(db, revision, [
    { domain: "one.test", project_id: alpha },
    { domain: "two.test", project_id: beta },
  ]);
  const first = overview.summary(true);
  expect(first.revision).toBe(new ScopedInboxReads(db, { kind: "owner" }).revision());
  expect(first).toMatchObject({
    unread: 3,
    version: new ScopedInboxReads(db, { kind: "owner" }).version(),
    projects: [
      { slug: "alpha", unread: 1 },
      { slug: "beta", unread: 0 },
    ],
  });
  updateDomains(db, mixed.revision, [{ domain: "two.test", project_id: alpha }]);
  const next = overview.counts();
  expect(next.unread).toBe(3);
  expect(next.revision).not.toBe(first.revision);
  expect(next.projects[0]!.revision).not.toBe(first.projects[0]!.revision);
  expect(next.projects[0]!.unread).toBe(2);
  inbox.patch({ uuids: [one.thread], read: true });
  const read = overview.summary(true);
  expect(read.unread).toBe(2);
  expect(read.projects[0]!.unread).toBe(1);
  expect(read.revision).toBe(next.revision);
  expect(read.projects[0]!.revision).toBe(next.projects[0]!.revision);
  expect(read.version).not.toBe(next.version);
  expect(read.projects[0]!.version).not.toBe(next.projects[0]!.version);
});

test("owner delivery retains historical dedupe, rewrites links and defers a hold during lookup", async () => {
  const service = pushService();
  const phone = device("phone");
  const store = createPushStore(db, clock);
  const vapid = createVapid({ store, clock, subject: "https://mail.example.test" });
  const client = createPushClient({ vapid, clock, transport: service.transport });
  let held = false;
  const loop = createPushLoop({
    db,
    clock,
    store,
    client,
    logger: createErrorLogger(),
    announces: () => true,
    owner: { held: () => held },
  });
  const release = service.holdLookups();
  try {
    store.save(phone.subscription, await vapid.publicKey(), () => {});
    const enqueue = createOwnerPush(db);
    const first = await receive("old");
    const second = await receive("new");
    const draft = crypto.randomUUID();
    writeTransaction(db, () => {
      const historical = payload({
        id: first.message,
        tag: first.message,
        url: `/_/inbox/deleted/t/${first.thread}?compose=deleted%2F${draft}`,
      });
      expect(enqueuePush(db, "deleted", historical, clock.now())).toBe(1);
      expect(enqueue({ ...first, push: first.push! }, clock.now())).toBe(0);
      expect(enqueue({ ...second, push: second.push! }, clock.now())).toBe(1);
    });
    loop.start();
    await untilState(() => service.lookups.waiting === 2, { label: "two push lookups" });
    held = true;
    release();
    await untilState(() => service.lookups.waiting === 0, { label: "hold applied" });
    clock.advance(2000);
    expect(service.received).toHaveLength(0);
    inbox.patch({ uuids: [first.thread], read: true });
    held = false;
    await untilState(
      () => {
        clock.advance(1000);
        return service.received.length === 2;
      },
      { label: "owner pushes after release" },
    );
    await service.still();
    const messages = service.received.map((r) => phone.payload(r));
    expect(messages).toContainEqual(
      expect.objectContaining({
        id: first.message,
        url: `/_/inbox/_/t/${first.thread}?compose=${draft}`,
        badge: 1,
      }),
    );
    expect(messages).toContainEqual(
      expect.objectContaining({
        id: second.message,
        url: `/_/inbox/_/t/${second.thread}`,
        badge: 1,
        title: "Ana",
      }),
    );
  } finally {
    release();
    await loop.stop();
    await service.close();
  }
});
