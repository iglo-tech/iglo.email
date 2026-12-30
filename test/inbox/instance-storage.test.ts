import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { writeTransaction } from "@/db/transaction";
import { createDelivery } from "@/inbox/deliver";
import { evidenceRevision, readEvidence, recordEvidence } from "@/inbox/evidence";
import type { Evidence } from "@/inbox/evidence";
import { RawChecks } from "@/inbox/files";
import { visibleMessage, visibleMessages, messageProjectId } from "@/inbox/scope";
import { InboxStore } from "@/inbox/store";
import { domainRevision, domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { TestClock } from "@/test/server/fixture";

const clock = new TestClock();
let db: ReturnType<typeof openDatabase>,
  store: InboxStore,
  dir: string,
  mailbox: string,
  deliver: ReturnType<typeof createDelivery>;
const raw = (id: string, extra = "", body = "Hello") =>
  Buffer.from(
    `From: Ana <ana@away.test>\r\nTo: hidden@other.test\r\nSubject: Greetings\r\nMessage-ID: <${id}@away.test>\r\n${extra}\r\n${body}`,
  );
const proof = (bytes: Uint8Array, ...addresses: Array<string>): Evidence => ({
  state: "complete",
  origin: "ses",
  reason: "signed",
  source: "receipt",
  digest: Bun.SHA256.hash(bytes, "hex"),
  matches: addresses.map((recipient) => ({ recipient })),
});
const failure = (work: Promise<unknown>) => work.catch((error: unknown) => error);
const owner = { kind: "owner" } as const;
const project = (id: string) => ({ kind: "project" as const, id });
function register(slug: string) {
  createRegistry(db, clock).add({ slug, name: slug, hostname: slug + ".test" });
  return domainSnapshot(db).projects.find((p) => p.slug === slug)!.id;
}
function map(...entries: Array<[string, string | null]>) {
  updateDomains(
    db,
    domainRevision(db),
    entries.map(([domain, project_id]) => ({ domain, project_id })),
  );
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "instance-inbox-"));
  db = openDatabase(dir, "instance.db");
  runMigrations(db, dir, clock, instanceMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  mailbox = store.saveMailbox({ address: "team@other.test" }).uuid;
  deliver = createDelivery(store);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("one copy can serve several domains, with no inherited rights from mailbox, headers or thread", async () => {
  const bytes = raw("one");
  const evidence = proof(bytes, "Alias+Tag@BÜCHER.example", '"any @ here"@catch.test');
  evidence.matches[0]!.identity = "alias@xn--bcher-kva.example";
  const first = await deliver(bytes, { mailbox, evidence, starred: true });
  expect(domainSnapshot(db).projects).toEqual([]);
  expect(visibleMessage(db, owner, first.message)).toBe(true);
  expect(messageProjectId(db, first.message)).toBeNull();
  const a = register("alpha"),
    b = register("beta");
  const revision = evidenceRevision(db);
  map(["bücher.example", a], ["other.test", b]);
  expect(visibleMessage(db, project(a), first.message)).toBe(false);
  map(["catch.test", a]);
  expect(messageProjectId(db, first.message)).toBe(a);
  expect(evidenceRevision(db)).toBe(revision);
  const next = raw("two", "References: <one@away.test>\r\n");
  const second = await deliver(next, {
    mailbox,
    evidence: proof(next, "team@other.test"),
    folder: "archive",
  });
  expect(second.thread).toBe(first.thread);
  expect(messageProjectId(db, second.message)).toBe(b);
  db.transaction(() => {
    const { sql, params } = visibleMessages(db, project(b));
    expect(
      db.query(`SELECT uuid,project_slug,is_starred,folder FROM (${sql})`).all(...params),
    ).toEqual([{ uuid: second.message, project_slug: "beta", is_starred: 0n, folder: "archive" }]);
  })();
  map(["catch.test", b]);
  expect(messageProjectId(db, first.message)).toBeNull();
  expect(visibleMessage(db, project(b), first.message)).toBe(false);
  map(["bücher.example", b]);
  expect(visibleMessage(db, project(b), first.message)).toBe(true);
  map(["catch.test", null]);
  expect(messageProjectId(db, first.message)).toBeNull();
  // Schema 8 has no envelope_from (migration 11 adds it; rerunning it would fail on its column).
  db.run("ALTER TABLE inbox_intake DROP COLUMN envelope_from");
  db.run("PRAGMA user_version=8");
  runMigrations(db, dir, clock, instanceMigrations);
  expect(readEvidence(db, first.message)).toEqual({ state: "complete", sources: [evidence] });
});

test("exact replay keeps provenance, conflicts withdraw access, rejected leases change nothing", async () => {
  const a = register("alpha");
  map(["first.test", a], ["second.test", a]);
  const bytes = raw("same");
  const evidence = proof(bytes, "a@first.test");
  const { message } = await deliver(bytes, { mailbox, evidence });
  const revision = evidenceRevision(db),
    domains = domainRevision(db);
  await deliver(bytes, { mailbox, evidence });
  expect(evidenceRevision(db)).toBe(revision);
  const corroboration = { ...evidence, source: "second receipt" };
  await deliver(bytes, { mailbox, evidence: corroboration });
  const conflict = proof(bytes, "a@second.test");
  expect(
    await failure(
      deliver(bytes, {
        mailbox,
        evidence: conflict,
        beforeCommit() {
          throw new Error("lost lease");
        },
      }),
    ),
  ).toEqual(new Error("lost lease"));
  expect(readEvidence(db, message)).toEqual({
    state: "complete",
    sources: [evidence, corroboration],
  });
  expect(messageProjectId(db, message)).toBe(a);
  await deliver(bytes, { mailbox, evidence: conflict });
  expect(readEvidence(db, message)).toEqual({
    state: "conflicting",
    sources: [evidence, corroboration, conflict],
  });
  expect(messageProjectId(db, message)).toBeNull();
  expect(domainRevision(db)).toBe(domains);
  expect(evidenceRevision(db)).toBeGreaterThan(revision);
});

test("semantic duplicates keep their own replay key and cannot supply proof or repair the original", async () => {
  const bytes = raw("original"),
    other = raw("original", "Received: different\r\n");
  const evidence = proof(bytes, "first@one.test"),
    alternate = proof(other, "second@two.test");
  const { message } = await deliver(bytes, { mailbox, evidence });
  for (const _ of [1, 2]) {
    expect(await deliver(other, { mailbox, evidence: alternate })).toMatchObject({
      duplicate: true,
      message,
    });
  }
  db.run("VACUUM");
  expect(store.copyState(new RawChecks(), mailbox, evidence.digest!).kind).toBe("present");
  expect(store.copyState(new RawChecks(), mailbox, alternate.digest!).kind).toBe("duplicate");
  expect(
    await failure(deliver(other, { mailbox, evidence: alternate, repair: message })),
  ).toBeInstanceOf(Error);
  expect(
    await failure(deliver(other, { mailbox, evidence, sourceDigest: evidence.digest! })),
  ).toBeInstanceOf(Error);
  await deliver(bytes, { mailbox, repair: message, evidence: { ...evidence, state: "unknown" } });
  expect(readEvidence(db, message)).toEqual({ state: "complete", sources: [evidence] });
  const collision = raw("original", "", "Changed");
  expect(
    (await deliver(collision, { mailbox, evidence: proof(collision, "other@two.test") })).message,
  ).not.toBe(message);
});

test("unknown copies stay withheld on replay and repair, aborted offline writes roll back with scope", async () => {
  const a = register("alpha");
  map(["first.test", a]);
  const bytes = raw("unverified"),
    evidence = proof(bytes, "a@first.test");
  const unknown: Evidence = { ...evidence, state: "unknown", reason: "swept" };
  const { message } = await deliver(bytes, { mailbox, swept: true, evidence: unknown });
  await deliver(bytes, { mailbox, evidence });
  await deliver(bytes, { mailbox, repair: message, evidence });
  expect(readEvidence(db, message).state).toBe("unknown");
  expect(messageProjectId(db, message)).toBeNull();
  const offline = await deliver(raw("offline"), { mailbox });
  const facts = proof(raw("offline"), "new@first.test");
  const revision = evidenceRevision(db);
  expect(() =>
    writeTransaction(db, () => {
      recordEvidence(db, offline.message, facts);
      expect(messageProjectId(db, offline.message)).toBe(a);
      throw new Error("interrupt");
    }),
  ).toThrow("interrupt");
  expect(evidenceRevision(db)).toBe(revision);
  expect(messageProjectId(db, offline.message)).toBeNull();
  expect(
    await failure(deliver(raw("empty"), { mailbox, evidence: proof(raw("empty")) })),
  ).toBeInstanceOf(Error);
  expect(
    (await deliver(raw("empty"), { mailbox, evidence: proof(raw("empty"), "a@first.test") }))
      .duplicate,
  ).toBe(false);
});

test("mapping removal and slug reuse never transfer stored mail or reuse another connection's scope", async () => {
  const a = register("alpha");
  map(["one.test", a]);
  const bytes = raw("history");
  const { message } = await deliver(bytes, { mailbox, evidence: proof(bytes, "a@one.test") });
  const viewer = openDatabase(dir, "instance.db");
  try {
    expect(messageProjectId(viewer, message)).toBe(a);
    expect(createRegistry(db, clock).remove("alpha")).toBe(true);
    expect(visibleMessage(viewer, project(a), message)).toBe(false);
    const replacement = register("alpha");
    expect(replacement).not.toBe(a);
    expect(messageProjectId(viewer, message)).toBeNull();
    map(["one.test", replacement]);
    expect(messageProjectId(viewer, message)).toBe(replacement);
    expect(visibleMessage(viewer, project(a), message)).toBe(false);
    expect(await new Response(store.raw(message)).text()).toBe(bytes.toString());
  } finally {
    viewer.close();
  }
});

test("incomplete matches remain auditable and owner-only even if the known part maps", async () => {
  const a = register("alpha");
  map(["one.test", a]);
  const bytes = raw("partial");
  const evidence: Evidence = {
    ...proof(bytes, "known@one.test", "unparseable"),
    state: "unknown",
    reason: "partial route",
  };
  const { message } = await deliver(bytes, { mailbox, evidence });
  expect(readEvidence(db, message)).toEqual({ state: "unknown", sources: [evidence] });
  expect(visibleMessage(db, project(a), message)).toBe(false);
  expect(visibleMessage(db, owner, message)).toBe(true);
  expect(visibleMessage(db, owner, "missing")).toBe(false);
});
