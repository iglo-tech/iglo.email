// #403 in shared mode: the spam samples live once in the instance database, so a manual
// report scoped to one project teaches every mount — owner and each project list and match
// against the same instance-wide memory (the deliberate sharing of section 4.4). A verdict
// refusal records nothing; deleting through one project's mount stops matching for all.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import type { FilterMode } from "@/inbox/filter";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import { scopedWriteRoutes } from "@/inbox/scoped-write-api";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import { domainRevision, domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { mail } from "@/test/inbox/mail";
import { TestClock } from "@/test/server/fixture";

let dir: string,
  db: ReturnType<typeof openDatabase>,
  store: InboxStore,
  clock: TestClock,
  mailbox: string,
  owner: ScopedInboxReads,
  alpha: ScopedInboxReads,
  beta: ScopedInboxReads,
  modes: Record<string, FilterMode>;
const sales = "sales@alpha.test";
const verified = { spf: "PASS", dkim: "PASS" };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "spam-memory-scoped-"));
  db = openDatabase(dir, "instance.db");
  clock = new TestClock();
  runMigrations(db, dir, clock, instanceMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  mailbox = store.saveMailbox({
    address: "private@unmapped.test",
    aliases: [
      { address: sales, display_name: "Sales" },
      { address: "other@beta.test", display_name: "Other" },
    ],
  }).uuid;
  const registry = createRegistry(db, clock);
  for (const slug of ["alpha", "beta"]) {
    registry.add({ slug, name: slug, hostname: slug + ".test" });
  }
  registry.close();
  const [first, second] = domainSnapshot(db).projects;
  updateDomains(db, domainRevision(db), [
    { domain: "alpha.test", project_id: must(first, "alpha").id },
    { domain: "beta.test", project_id: must(second, "beta").id },
  ]);
  owner = new ScopedInboxReads(db, { kind: "owner" });
  alpha = new ScopedInboxReads(db, { kind: "project", id: must(first, "alpha").id });
  beta = new ScopedInboxReads(db, { kind: "project", id: must(second, "beta").id });
  modes = {
    "unknown-unverified": "off",
    "dmarc-fail-unknown": "off",
    "spf-dkim-both-fail": "off",
    "brand-impersonation": "off",
    "homoglyph-subject": "off",
    "dangerous-attachment": "off",
    "volume-address": "off",
    "volume-domain": "off",
    "bulk-archive": "off",
    "spam-memory": "enforce",
  };
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
async function receive(
  from: string,
  subject: string,
  text: string,
  live: { verdicts?: Record<string, string>; imported?: boolean } = {},
) {
  seq += 1;
  clock.advance(1000);
  const raw = Buffer.from(
    mail({
      id: `shared-memory-${seq}@example.org`,
      from: `S <${from}>`,
      to: "list@example.org",
      subject,
      text,
    }),
  );
  const deliver = createDelivery(store, undefined, undefined, { modes: () => modes });
  return deliver(raw, {
    mailbox,
    imported: live.imported ?? false,
    verdicts: live.verdicts ?? verified,
    evidence: {
      state: "complete",
      origin: "fixture",
      reason: "synthetic",
      source: `shared-memory-${seq}`,
      digest: Bun.SHA256.hash(raw, "hex"),
      matches: [{ recipient: sales }],
    },
  });
}

const longSubject = "Website design and redesign for your firm";

test("a verdict refusal teaches nothing; a scoped manual report teaches the instance", async () => {
  const refused = await receive("auto@auto.example", "You won a prize today", "Claim it now", {
    verdicts: { spam: "FAIL", ...verified },
  });
  expect(owner.threads({ view: "spam" }).threads.map((one) => one.uuid)).toContain(refused.thread);
  expect(owner.spamSamples()).toEqual([]);

  const seed = await receive(
    "spammer@wave.example",
    longSubject,
    "We rebuild websites that convert.",
    { imported: true },
  );
  const writes = new ScopedInboxWrites(
    store,
    { kind: "project", id: must(domainSnapshot(db).projects[0], "alpha").id },
    () => {},
    () => true,
  );
  writes.patch(
    { uuids: [seed.thread], folder: "spam" },
    { revision: alpha.revision(), version: alpha.version() },
    { view: "inbox" },
  );

  // One instance-wide memory: owner, alpha (who reported) and beta (who did not) list it alike.
  for (const reads of [owner, alpha, beta]) {
    const listed = reads.spamSamples();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      address: "spammer@wave.example",
      domain: "wave.example",
      subject: longSubject.toLowerCase(),
      hits: 0,
    });
  }
});

test("a same-domain replay files in spam for every mount, and deleting via one mount stops it", async () => {
  const seed = await receive("spammer@wave.example", longSubject, "We rebuild websites.", {
    imported: true,
  });
  const alphaId = must(domainSnapshot(db).projects[0], "alpha").id;
  const writes = new ScopedInboxWrites(
    store,
    { kind: "project", id: alphaId },
    () => {},
    () => true,
  );
  writes.patch(
    { uuids: [seed.thread], folder: "spam" },
    { revision: alpha.revision(), version: alpha.version() },
    { view: "inbox" },
  );

  const replay = await receive("other@wave.example", longSubject, "Entirely other words.");
  expect(owner.threads({ view: "spam" }).threads.map((one) => one.uuid)).toContain(replay.thread);
  expect(owner.message(replay.message)?.filter_hits).toEqual([
    {
      rule: "spam-memory",
      mode: "enforce",
      action: "spam",
      reason: "same sender domain and subject as a message reported as spam",
      at: expect.any(String),
    },
  ]);
  expect(owner.spamSamples()[0]).toMatchObject({ hits: 1 });

  // The delete route is a thread-level sender decision: inbox:send, the mount's revision guard.
  const routes = scopedWriteRoutes({ store, assertWritable() {}, canChange: () => true });
  const route = must(
    routes.find((one) => one.method === "DELETE" && one.path === "/spam-samples/:id"),
    "delete route",
  );
  expect(route.permission).toBe("inbox:send");
  const sample = must(owner.spamSamples()[0], "sample");
  const answer = await route.handler({
    params: { id: String(sample.id) },
    query: new URLSearchParams("revision=" + beta.revision()),
    scope: { kind: "project", id: must(domainSnapshot(db).projects[1], "beta").id },
    revision: beta.revision(),
    reads: beta,
    revalidate() {},
    async json() {
      return new Map();
    },
  });
  expect(answer.status).toBe(204);
  expect(owner.spamSamples()).toEqual([]);

  const after = await receive("third@wave.example", longSubject, "Entirely other words.");
  expect(owner.threads({ view: "spam" }).threads.map((one) => one.uuid)).not.toContain(
    after.thread,
  );
  expect(owner.message(after.message)?.filter_hits).toEqual([]);
});

test("instance migration 0017 reruns cleanly on a rewound database and keeps the samples", async () => {
  const seed = await receive("spammer@wave.example", "Some long template subject", "Body.", {
    imported: true,
  });
  const alphaId = must(domainSnapshot(db).projects[0], "alpha").id;
  const writes = new ScopedInboxWrites(
    store,
    { kind: "project", id: alphaId },
    () => {},
    () => true,
  );
  writes.patch(
    { uuids: [seed.thread], folder: "spam" },
    { revision: alpha.revision(), version: alpha.version() },
    { view: "inbox" },
  );
  expect(owner.spamSamples()).toHaveLength(1);

  db.run("PRAGMA user_version = 16");
  runMigrations(db, dir, clock, instanceMigrations);
  expect(db.query<{ user_version: bigint }, []>("PRAGMA user_version").get()?.user_version).toBe(
    17n,
  );
  expect(owner.spamSamples()).toHaveLength(1);
});
