// #401: the antispam rule engine in delivery — shadow records a hit without moving mail or
// holding its push, enforce applies the rule's action, and the per-rule mode is read at delivery
// time, so switching modes needs no restart. The rules here are stand-ins injected through
// createDelivery's filter source; the production rule is covered in unknown-unverified.test.ts.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { runMigrations, instanceMigrations, productionMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import type { DeliveryMeta } from "@/inbox/deliver";
import { evaluateFilter, filterModesOf, validateFilterRules } from "@/inbox/filter";
import type { FilterMode, FilterRule } from "@/inbox/filter";
import { parseMime } from "@/inbox/mime";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { InboxStore } from "@/inbox/store";
import { createInstanceSettings } from "@/settings/instance";
import { TestClock } from "@/test/server/fixture";

const address = "team@example.com";
const prize: FilterRule = {
  id: "test-prize",
  action: "spam",
  match: ({ mail }) => (mail.subject.includes("Prize") ? "prize in subject" : null),
};
const bulk: FilterRule = {
  id: "test-bulk",
  action: "archive-no-push",
  match: ({ mail }) => (mail.subject.startsWith("Newsletter:") ? "bulk mail" : null),
};

let store: InboxStore,
  deliver: ReturnType<typeof createDelivery>,
  clock: TestClock,
  dir: string,
  db: ReturnType<typeof openDatabase>,
  mailbox: string,
  modes: Record<string, FilterMode>;
const raw = (id: string, subject: string) =>
  Buffer.from(
    `From: Ana <ana@example.org>\r\nTo: ${address}\r\nSubject: ${subject}\r\nMessage-ID: <${id}>\r\n\r\nHello`,
  );
const send = (id: string, subject: string, meta: Partial<DeliveryMeta> = {}) =>
  deliver(raw(id, subject), { mailbox, ...meta });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "inbox-filter-"));
  db = openDatabase(dir);
  clock = new TestClock();
  runMigrations(db, dir, clock, productionMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  modes = {};
  deliver = createDelivery(store, undefined, undefined, {
    rules: [prize, bulk],
    modes: () => modes,
  });
  mailbox = store.saveMailbox({ address }).uuid;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("shadow records the would-be decision and changes neither folder nor push", async () => {
  const delivery = await send("a", "You won a Prize");
  expect(delivery.push).not.toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("inbox");
  expect(store.unread(0).unread).toBe(1);
  expect(store.message(delivery.message)?.filter_hits).toEqual([
    {
      rule: "test-prize",
      mode: "shadow",
      action: "spam",
      reason: "prize in subject",
      at: clock.now().toISOString(),
    },
  ]);

  // A replay records nothing twice.
  const again = await send("a", "You won a Prize");
  expect(again.duplicate).toBe(true);
  expect(store.message(delivery.message)?.filter_hits).toHaveLength(1);
});

test("enforce applies the action, and the mode switches at delivery time", async () => {
  modes = { "test-prize": "enforce" };
  const spammed = await send("a", "You won a Prize");
  expect(spammed.push).toBeNull();
  expect(store.thread(spammed.thread)?.folder).toBe("spam");
  expect(store.unread(0).unread).toBe(0);
  expect(store.message(spammed.message)?.filter_hits).toEqual([
    {
      rule: "test-prize",
      mode: "enforce",
      action: "spam",
      reason: "prize in subject",
      at: clock.now().toISOString(),
    },
  ]);

  // Off again, with no restart and no rebuild: the next copy is ordinary mail.
  modes = { "test-prize": "off" };
  const ordinary = await send("b", "You won a Prize");
  expect(ordinary.push).not.toBeNull();
  expect(store.thread(ordinary.thread)?.folder).toBe("inbox");
  expect(store.message(ordinary.message)?.filter_hits).toEqual([]);
});

test("archive-no-push files away without push in enforce, and only records in shadow", async () => {
  const shadowed = await send("a", "Newsletter: Weekly");
  expect(shadowed.push).not.toBeNull();
  expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
  expect(store.message(shadowed.message)?.filter_hits).toEqual([
    {
      rule: "test-bulk",
      mode: "shadow",
      action: "archive-no-push",
      reason: "bulk mail",
      at: clock.now().toISOString(),
    },
  ]);

  modes = { "test-bulk": "enforce" };
  const filed = await send("b", "Newsletter: Weekly");
  expect(filed.push).toBeNull();
  expect(store.thread(filed.thread)?.folder).toBe("archive");
  expect(store.message(filed.message)?.filter_hits).toEqual([
    {
      rule: "test-bulk",
      mode: "enforce",
      action: "archive-no-push",
      reason: "bulk mail",
      at: clock.now().toISOString(),
    },
  ]);
});

test("SES verdicts still decide first, and their spam keeps shadow hits as metadata", async () => {
  const delivery = await send("a", "You won a Prize", { verdicts: { spam: "FAIL" } });
  expect(delivery.push).toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("spam");
  expect(store.message(delivery.message)?.filter_hits).toMatchObject([
    { rule: "test-prize", mode: "shadow", action: "spam" },
  ]);
});

test("a muted sender (#402) files archive over verdict spam and an enforced rule, but a virus stays spam", async () => {
  modes = { "test-prize": "enforce" };
  const mutedSpam = await send("m1", "You won a Prize", {
    muted: true,
    verdicts: { spam: "FAIL" },
  });
  expect(mutedSpam.push).toBeNull();
  expect(store.thread(mutedSpam.thread)?.folder).toBe("archive");
  expect(store.unread(0).unread).toBe(0);
  // The enforced hit is still recorded as metadata; the mute decided the folder.
  expect(store.message(mutedSpam.message)?.filter_hits).toMatchObject([
    { rule: "test-prize", mode: "enforce", action: "spam" },
  ]);

  const mutedClean = await send("m2", "Invoice", { muted: true });
  expect(mutedClean.push).toBeNull();
  expect(store.thread(mutedClean.thread)?.folder).toBe("archive");

  const infected = await send("m3", "Invoice", { muted: true, verdicts: { virus: "FAIL" } });
  expect(infected.push).toBeNull();
  expect(store.thread(infected.thread)?.folder).toBe("spam");
  expect(store.message(infected.message)).toMatchObject({ has_virus: true });
});

test("imports are not judged, and ordinary mail records nothing", async () => {
  modes = { "test-prize": "enforce" };
  const imported = await send("a", "You won a Prize", { imported: true });
  expect(store.thread(imported.thread)?.folder).toBe("inbox");
  expect(store.message(imported.message)).toMatchObject({ status: "received", filter_hits: [] });

  const ordinary = await send("b", "Invoice");
  expect(store.thread(ordinary.thread)?.folder).toBe("inbox");
  expect(store.message(ordinary.message)?.filter_hits).toEqual([]);
});

test("a replayed enforce-spam delivery is a duplicate, not a replay-key clash", async () => {
  modes = { "test-prize": "enforce" };
  const first = await send("dup", "You won a Prize");
  const second = await send("dup", "You won a Prize");
  expect(second).toMatchObject({ message: first.message, thread: first.thread, duplicate: true });
  expect(second.push).toBeNull();
  expect(store.thread(first.thread)?.folder).toBe("spam");
  expect(store.message(first.message)?.filter_hits).toEqual([
    {
      rule: "test-prize",
      mode: "enforce",
      action: "spam",
      reason: "prize in subject",
      at: clock.now().toISOString(),
    },
  ]);
});

test("a mode change does not resurrect filter-spam as a second copy", async () => {
  modes = { "test-prize": "enforce" };
  const first = await send("flip", "You won a Prize");
  expect(store.thread(first.thread)?.folder).toBe("spam");

  // Shadow (the default) and off judge the same bytes again — the spam copy stays the only copy:
  // no new message, no new hit, and no push appears.
  for (const next of [{}, { "test-prize": "off" }] as Array<Record<string, FilterMode>>) {
    modes = next;
    const again = await send("flip", "You won a Prize");
    expect(again).toMatchObject({
      message: first.message,
      thread: first.thread,
      duplicate: true,
    });
    expect(again.push).toBeNull();
    expect(store.thread(first.thread)?.folder).toBe("spam");
    expect(store.message(first.message)?.filter_hits).toHaveLength(1);
    expect(store.message(first.message)?.filter_hits[0]?.mode).toBe("enforce");
  }
});

test("an SES verdict copy and a later clean copy keep separate identities", async () => {
  const spammed = await send("ses", "Invoice", { verdicts: { spam: "FAIL" } });
  expect(store.thread(spammed.thread)?.folder).toBe("spam");

  const good = await send("ses", "Invoice");
  expect(good.duplicate).toBe(false);
  expect(good.message).not.toBe(spammed.message);
  expect(good.push).not.toBeNull();
  expect(store.thread(good.thread)?.folder).toBe("inbox");
  expect(store.thread(spammed.thread)?.folder).toBe("spam");

  // And the other way round: a spam verdict on an already-good copy is a duplicate, with no push.
  const goodFirst = await send("ses2", "Invoice");
  const failing = await send("ses2", "Invoice", { verdicts: { spam: "FAIL" } });
  expect(failing).toMatchObject({ message: goodFirst.message, duplicate: true });
  expect(failing.push).toBeNull();
});

test("shadow first, then enforce: the clean copy stays the only copy", async () => {
  const first = await send("up", "You won a Prize");
  expect(store.thread(first.thread)?.folder).toBe("inbox");

  modes = { "test-prize": "enforce" };
  const again = await send("up", "You won a Prize");
  expect(again).toMatchObject({ message: first.message, thread: first.thread, duplicate: true });
  expect(store.thread(first.thread)?.folder).toBe("inbox");
  expect(store.message(first.message)?.filter_hits).toMatchObject([{ mode: "shadow" }]);
  expect(store.message(first.message)?.filter_hits).toHaveLength(1);
});

test("filter-spam and SES-spam copies duplicate each other, swept included", async () => {
  modes = { "test-prize": "enforce" };
  const filtered = await send("x1", "You won a Prize");
  const sesAgain = await send("x1", "You won a Prize", { verdicts: { spam: "FAIL" } });
  expect(sesAgain).toMatchObject({ message: filtered.message, duplicate: true });
  expect(sesAgain.push).toBeNull();
  expect(store.message(filtered.message)?.filter_hits).toHaveLength(1);

  modes = {};
  const ses = await send("x2", "You won a Prize", { verdicts: { spam: "FAIL" } });
  expect(store.thread(ses.thread)?.folder).toBe("spam");
  modes = { "test-prize": "enforce" };
  const filteredAgain = await send("x2", "You won a Prize");
  expect(filteredAgain).toMatchObject({
    message: ses.message,
    thread: ses.thread,
    duplicate: true,
  });
  expect(filteredAgain.push).toBeNull();
  expect(store.message(ses.message)?.filter_hits).toMatchObject([{ mode: "shadow" }]);
  expect(store.message(ses.message)?.filter_hits).toHaveLength(1);

  const sweptFiltered = await send("x1", "You won a Prize", { swept: true });
  expect(sweptFiltered).toMatchObject({ message: filtered.message, duplicate: true });
  expect(sweptFiltered.push).toBeNull();
  const sweptSes = await send("x2", "You won a Prize", { swept: true });
  expect(sweptSes).toMatchObject({ message: ses.message, duplicate: true });
  expect(sweptSes.push).toBeNull();
});

test("outbound copies and repairs are not judged", async () => {
  modes = { "test-prize": "enforce" };
  const outbound = await send("out", "You won a Prize", { direction: "outbound" });
  expect(store.message(outbound.message)).toMatchObject({ status: "sent", filter_hits: [] });
  expect(store.thread(outbound.thread)?.folder).toBe("archive");

  // A repair re-ingests the same bytes; the folder and the recorded shadow hit stay as first seen.
  modes = {};
  const shadowed = await send("rep", "You won a Prize");
  expect(store.message(shadowed.message)?.filter_hits).toMatchObject([{ mode: "shadow" }]);
  modes = { "test-prize": "enforce" };
  await deliver(raw("rep", "You won a Prize"), { mailbox, repair: shadowed.message });
  expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
  expect(store.message(shadowed.message)?.filter_hits).toHaveLength(1);
});

test("modes come from the instance settings store, read at delivery", async () => {
  const settingsDir = mkdtempSync(join(dir, "settings-"));
  const settingsDb = openDatabase(settingsDir);
  // A full instance schema: a settings save clears the push queue (push_outbox, migration 9),
  // which a version-3 database does not have.
  runMigrations(settingsDb, settingsDir, clock, instanceMigrations);
  const settings = createInstanceSettings(settingsDb, clock);
  try {
    const wired = createDelivery(store, undefined, undefined, {
      rules: [prize],
      modes: () => filterModesOf(settings.read()["inbox.filter.rules"]),
    });
    const shadowed = await wired(raw("w1", "You won a Prize"), { mailbox });
    expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
    expect(store.message(shadowed.message)?.filter_hits).toMatchObject([{ mode: "shadow" }]);

    settings.update((current) => ({
      ...current,
      "inbox.filter.rules": { "test-prize": "enforce" },
    }));
    const enforced = await wired(raw("w2", "You won a Prize"), { mailbox });
    expect(enforced.push).toBeNull();
    expect(store.thread(enforced.thread)?.folder).toBe("spam");
    expect(store.message(enforced.message)?.filter_hits).toMatchObject([{ mode: "enforce" }]);
  } finally {
    settings.close();
    settingsDb.close();
  }
});

test("scoped reads serve hits only inside the visible scope", async () => {
  const sharedDir = mkdtempSync(join(dir, "shared-"));
  const sharedDb = openDatabase(sharedDir);
  runMigrations(sharedDb, sharedDir, clock, instanceMigrations);
  const shared = new InboxStore(sharedDb, sharedDir, clock);
  await shared.prepare();
  try {
    const sharedMailbox = shared.saveMailbox({ address }).uuid;
    const sharedDeliver = createDelivery(shared, undefined, undefined, {
      rules: [prize],
      modes: () => ({}),
    });
    const delivery = await sharedDeliver(raw("scoped", "You won a Prize"), {
      mailbox: sharedMailbox,
    });
    const owner = new ScopedInboxReads(sharedDb, { kind: "owner" });
    expect(owner.message(delivery.message)?.filter_hits).toEqual([
      {
        rule: "test-prize",
        mode: "shadow",
        action: "spam",
        reason: "prize in subject",
        at: clock.now().toISOString(),
      },
    ]);
    const foreign = new ScopedInboxReads(sharedDb, { kind: "project", id: "no-such-project" });
    expect(foreign.message(delivery.message)).toBeNull();
  } finally {
    shared.stop();
    sharedDb.close();
  }
});

test("the first enforced hit decides, and every hit is kept in registry order", async () => {
  const mail = await parseMime(raw("a", "Newsletter: Prize Weekly"));
  const decision = evaluateFilter(
    [prize, bulk],
    () => ({ "test-prize": "enforce", "test-bulk": "enforce" }),
    { mail, verdicts: {} },
    clock.now().toISOString(),
  );
  expect(decision).toMatchObject({
    action: "spam",
    rule: "test-prize",
    reason: "prize in subject",
  });
  expect(decision.hits.map((hit) => hit.rule)).toEqual(["test-prize", "test-bulk"]);
});

test("a rule that throws is reported and skipped; the mail is judged by the others and arrives", async () => {
  const broken: FilterRule = {
    id: "test-broken",
    action: "spam",
    match() {
      throw new Error("no such thing");
    },
  };
  const told: Array<string> = [];
  const guarded = createDelivery(store, undefined, undefined, {
    rules: [broken, prize],
    modes: () => ({ "test-broken": "enforce" }),
    attention: (message) => told.push(message),
  });
  const { message, push } = await guarded(raw("broken", "Prize inside"), { mailbox });
  expect(push).not.toBeNull();
  expect(store.message(message)?.filter_hits.map(({ rule }) => rule)).toEqual(["test-prize"]);
  expect(told).toEqual([expect.stringContaining("test-broken")]);
});

test("the settings value names each rule once with a known mode", () => {
  expect(validateFilterRules(null)).toEqual({});
  expect(validateFilterRules(undefined)).toEqual({});
  expect(validateFilterRules({ "test-prize": "enforce" })).toEqual({ "test-prize": "enforce" });
  expect(validateFilterRules({ "test-prize": "loud" })).toBeNull();
  expect(validateFilterRules({ "Bad Rule": "shadow" })).toBeNull();
  expect(validateFilterRules([["test-prize", "shadow"]])).toBeNull();
  expect(
    validateFilterRules(
      Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`r${i}`, "off"])),
    ),
  ).toBeNull();
});
