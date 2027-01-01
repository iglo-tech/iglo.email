// The owner's list of antispam hits (#401): counts per rule, newest first, paged, and never on a
// project mount.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import type { FilterMode } from "@/inbox/filter";
import { ownerFilterHitRoutes } from "@/inbox/owner-filter-hits";
import type { InboxScope } from "@/inbox/scope";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import { InboxStore } from "@/inbox/store";
import type { FilterHitPage } from "@/inbox/types";
import { must } from "@/invariant";
import { HttpError } from "@/server/response";
import { mail } from "@/test/inbox/mail";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";

const box = "me@example.org";
let dir: string,
  db: ReturnType<typeof openDatabase>,
  store: InboxStore,
  clock: TestClock,
  mailbox: string,
  modes: Record<string, FilterMode>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "filter-hits-"));
  db = openDatabase(dir, "instance.db");
  clock = new TestClock();
  runMigrations(db, dir, clock, instanceMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  mailbox = store.saveMailbox({ address: box }).uuid;
  modes = { "volume-address": "off", "volume-domain": "off", "spam-memory": "off" };
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

let sequence = 0;
function receive(from: string, subject: string, headers: Array<string> = []) {
  sequence += 1;
  clock.advance(1000);
  const raw = mail({
    id: `hit-${sequence}@example.org`,
    from: `Sender <${from}>`,
    to: box,
    subject,
    text: `Body ${sequence}`,
    headers,
  });
  return createDelivery(store, undefined, undefined, { modes: () => modes })(Buffer.from(raw), {
    mailbox,
    verdicts: { spf: "PASS", dkim: "PASS" },
  });
}

const bulk = (subject: string) =>
  receive("news@shop.test", subject, ["List-Unsubscribe: <https://shop.test/u>"]);

async function hits(query = "", scope: InboxScope = { kind: "owner" }) {
  const route = must(ownerFilterHitRoutes(db)[0], "the route");
  const response = route.handler({
    query: new URLSearchParams(query),
    scope,
    revision: "7",
    revalidate() {},
  });
  expect(response.headers.get("X-Inbox-Revision")).toBe("7");
  return (await readJson<{ data: FilterHitPage }>(response)).data;
}

test("each rule's hits are counted by mode and by what is still in the inbox or archive", async () => {
  expect(await hits()).toEqual({ rules: [], hits: [], next: null });

  const seen = await bulk("Watched");
  modes["bulk-archive"] = "enforce";
  await bulk("Filed");
  await receive("odd@example.net", "Nоticе about billing");
  const reads = new ScopedInboxReads(db, { kind: "owner" });
  new ScopedInboxWrites(
    store,
    { kind: "owner" },
    () => {},
    () => true,
  ).patch(
    { uuids: [seen.thread], folder: "trash" },
    { revision: reads.revision(), version: reads.version() },
    { view: "inbox" },
  );

  const all = await hits();
  expect(all.rules.map(({ rule, shadow, enforce }) => ({ rule, shadow, enforce }))).toEqual([
    { rule: "bulk-archive", shadow: 1, enforce: 1 },
    { rule: "homoglyph-subject", shadow: 1, enforce: 0 },
  ]);
  expect(
    all.hits.map(({ rule, mode, folder, from }) => [rule, mode, folder, from.address]),
  ).toEqual([
    ["homoglyph-subject", "shadow", "inbox", "odd@example.net"],
    ["bulk-archive", "enforce", "archive", "news@shop.test"],
    ["bulk-archive", "shadow", "trash", "news@shop.test"],
  ]);
  expect(all.rules.map(({ kept }) => kept)).toEqual([1, 1]);
  expect(must(all.hits[2], "the oldest hit")).toMatchObject({
    subject: "Watched",
    thread_uuid: seen.thread,
    message_uuid: seen.message,
  });

  expect((await hits("rule=homoglyph-subject")).hits.map(({ rule }) => rule)).toEqual([
    "homoglyph-subject",
  ]);
});

test("the hits page backwards without a gap or a repeat", async () => {
  const subjects: Array<string> = [];
  while (subjects.length < 53) {
    subjects.unshift(`Issue ${subjects.length}`);
    await bulk(must(subjects[0], "the subject"));
  }
  const first = await hits();
  const second = await hits(`before=${first.next}`);
  expect(first.hits).toHaveLength(50);
  expect(second.next).toBeNull();
  expect([...first.hits, ...second.hits].map(({ subject }) => subject)).toEqual(subjects);
  expect(second.rules).toEqual(first.rules);
});

test("a malformed page and a project are refused", async () => {
  const refused = async (query: string, scope?: InboxScope) =>
    hits(query, scope).then(
      () => null,
      (error: unknown) => (error instanceof HttpError ? error.status : error),
    );
  for (const before of ["", "0", "-1", "1.5", "x", "9".repeat(16)]) {
    expect(await refused(`before=${before}`), before).toBe(400);
  }
  expect(await refused("", { kind: "project", id: "any" })).toBe(403);
});
