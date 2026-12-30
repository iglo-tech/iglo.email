// #401: the antispam rule engine in delivery — shadow records a hit without moving mail or
// holding its push, enforce applies the rule's action, and the per-rule mode is read at delivery
// time, so switching modes needs no restart. The rules here are stand-ins injected through
// createDelivery's filter source; production registers none yet (src/inbox/filter.ts).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { runMigrations, productionMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import type { DeliveryMeta } from "@/inbox/deliver";
import { evaluateFilter, validateFilterRules } from "@/inbox/filter";
import type { FilterMode, FilterRule } from "@/inbox/filter";
import { parseMime } from "@/inbox/mime";
import { InboxStore } from "@/inbox/store";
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

test("imports are not judged, and ordinary mail records nothing", async () => {
  modes = { "test-prize": "enforce" };
  const imported = await send("a", "You won a Prize", { imported: true });
  expect(store.thread(imported.thread)?.folder).toBe("inbox");
  expect(store.message(imported.message)?.filter_hits).toEqual([]);

  const ordinary = await send("b", "Invoice");
  expect(store.thread(ordinary.thread)?.folder).toBe("inbox");
  expect(store.message(ordinary.message)?.filter_hits).toEqual([]);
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
