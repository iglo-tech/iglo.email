// #403 in shared mode: the spam samples live once in the instance database, and delivery
// matching against them is instance-wide by design — a report scoped to one project files
// spam in another project's mailbox too (section 4.4). But listing and forgetting are the
// owner's alone (#403 review): no project mount serves either route there, like
// sender-blocks. A verdict refusal records nothing.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import type { FilterMode } from "@/inbox/filter";
import { ownerSpamSampleRoutes } from "@/inbox/owner-spam-samples";
import { createRenderer, createRenderSlots } from "@/inbox/renderer";
import { scopedReadRoutes } from "@/inbox/scoped-api";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import { scopedWriteRoutes } from "@/inbox/scoped-write-api";
import type { SpamSample } from "@/inbox/types";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import { domainRevision, domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { mail } from "@/test/inbox/mail";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { createByteGate } from "@/tx/gate";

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
  live: { verdicts?: Record<string, string>; imported?: boolean; recipient?: string } = {},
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
      matches: [{ recipient: live.recipient ?? sales }],
    },
  });
}

const longSubject = "Website design and redesign for your firm";
const betaAddress = "other@beta.test";

function caught(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

/** One owner-mount spam-sample route handler call, from a scope the test chooses. */
function ownerRouteCall(
  reads: ScopedInboxReads,
  scope: { kind: "owner" } | { kind: "project"; id: string },
  params: Record<string, string> = {},
  query = new URLSearchParams(),
) {
  return {
    params,
    query,
    scope,
    revision: reads.revision(),
    reads,
    revalidate() {},
  };
}
function ownerRoutes() {
  return ownerSpamSampleRoutes({ store, assertWritable() {}, canChange: () => true });
}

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

  // The sample exists in the one instance table…
  expect(owner.spamSamples()).toHaveLength(1);
  expect(owner.spamSamples()[0]).toMatchObject({
    address: "spammer@wave.example",
    domain: "wave.example",
    subject: longSubject.toLowerCase(),
    hits: 0,
  });

  // …but no project mount serves it: neither the scoped reads nor the scoped writes carry
  // either route, so project mounts answer 404 for both.
  const renderer = createRenderer({ clock, slots: createRenderSlots(clock) });
  const readRoutes = scopedReadRoutes({
    db,
    store,
    renderer,
    attachments: createByteGate({ clock, maxBytes: 1024, maxHolders: 1, waitMs: 1000 }),
  });
  expect(readRoutes.find((one) => one.path === "/spam-samples")).toBeUndefined();
  const writeRoutes = scopedWriteRoutes({ store, assertWritable() {}, canChange: () => true });
  expect(writeRoutes.find((one) => one.path === "/spam-samples/:id")).toBeUndefined();

  // The owner mount lists it; the same handler from a project scope refuses (403), so even
  // a mis-mounted call could not leak the list.
  const routes = ownerRoutes();
  const list = must(
    routes.find((one) => one.method === "GET" && one.path === "/spam-samples"),
    "list route",
  );
  expect(list.permission).toBe("inbox:get");
  const listed = await readJson<{ data: Array<SpamSample> }>(
    list.handler(ownerRouteCall(owner, { kind: "owner" })),
  );
  expect(listed.data).toHaveLength(1);
  expect(listed.data[0]).toMatchObject({ address: "spammer@wave.example" });
  const betaId = must(domainSnapshot(db).projects[1], "beta").id;
  expect(
    caught(() => list.handler(ownerRouteCall(beta, { kind: "project", id: betaId }))),
  ).toMatchObject({ status: 403 });
});

test("a replay filed by another project's report files in spam; only the owner can forget it", async () => {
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

  // Delivery matching is instance-wide by design: alpha's report files a replay delivered
  // to beta's address in spam, hit visible in beta's own view of the copy.
  const replay = await receive("other@wave.example", longSubject, "Entirely other words.", {
    recipient: betaAddress,
  });
  expect(owner.threads({ view: "spam" }).threads.map((one) => one.uuid)).toContain(replay.thread);
  expect(beta.message(replay.message)?.filter_hits).toEqual([
    {
      rule: "spam-memory",
      mode: "enforce",
      action: "spam",
      reason: "same sender domain and subject as a message reported as spam",
      at: expect.any(String),
    },
  ]);
  expect(owner.spamSamples()[0]).toMatchObject({ hits: 1 });

  // Forgetting is owner-only in shared mode (#403 review): beta's attempt through the owner
  // route handler refuses 403 and the sample (and its hit count) stands.
  const routes = ownerRoutes();
  const route = must(
    routes.find((one) => one.method === "DELETE" && one.path === "/spam-samples/:id"),
    "delete route",
  );
  expect(route.permission).toBe("inbox:send");
  const sample = must(owner.spamSamples()[0], "sample");
  const betaId = must(domainSnapshot(db).projects[1], "beta").id;
  expect(
    caught(() =>
      route.handler(
        ownerRouteCall(
          beta,
          { kind: "project", id: betaId },
          { id: String(sample.id) },
          new URLSearchParams("revision=" + beta.revision()),
        ),
      ),
    ),
  ).toMatchObject({ status: 403 });
  expect(owner.spamSamples()[0]).toMatchObject({ hits: 1 });

  const answer = route.handler(
    ownerRouteCall(
      owner,
      { kind: "owner" },
      { id: String(sample.id) },
      new URLSearchParams("revision=" + owner.revision()),
    ),
  );
  expect(answer.status).toBe(204);
  expect(owner.spamSamples()).toEqual([]);

  const after = await receive("third@wave.example", longSubject, "Entirely other words.");
  expect(owner.threads({ view: "spam" }).threads.map((one) => one.uuid)).not.toContain(
    after.thread,
  );
  expect(owner.message(after.message)?.filter_hits).toEqual([]);
});

const patch = (
  scope: ConstructorParameters<typeof ScopedInboxWrites>[1],
  reads: ScopedInboxReads,
  thread: string,
  folder: "spam" | "inbox",
) =>
  new ScopedInboxWrites(
    store,
    scope,
    () => {},
    () => true,
  ).patch(
    { uuids: [thread], folder },
    { revision: reads.revision(), version: reads.version() },
    { view: folder === "spam" ? "inbox" : "spam" },
  );

test("Not spam in one project leaves another project's report; the owner's takes it back", async () => {
  const [first, second] = domainSnapshot(db).projects;
  const inAlpha = { kind: "project", id: must(first, "alpha").id } as const;
  const inBeta = { kind: "project", id: must(second, "beta").id } as const;
  const text = "The very same newsletter.";
  const seed = await receive("news@wave.example", longSubject, text, { imported: true });
  patch(inAlpha, alpha, seed.thread, "spam");
  const copy = await receive("news@wave.example", longSubject, text, { recipient: betaAddress });
  expect(beta.threads({ view: "spam" }).threads.map(({ uuid }) => uuid)).toContain(copy.thread);

  patch(inBeta, beta, copy.thread, "inbox");
  expect(owner.spamSamples()).toHaveLength(1);
  // Both stand by it now, and one taking it back is not enough.
  patch(inBeta, beta, copy.thread, "spam");
  patch(inAlpha, alpha, seed.thread, "inbox");
  expect(owner.spamSamples()).toHaveLength(1);
  patch({ kind: "owner" }, owner, copy.thread, "inbox");
  expect(owner.spamSamples()).toEqual([]);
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
    BigInt(instanceMigrations.length),
  );
  expect(owner.spamSamples()).toHaveLength(1);
});
