// #410: the two auth-failure rules — `dmarc-fail-unknown` (DMARC FAIL under any policy but the
// ones SES already rejects on) and `spf-dkim-both-fail` (SPF and DKIM both FAIL) — each with its
// own mode in `inbox.filter.rules`, both shadow on a fresh instance. Deliveries go through
// createDelivery with the production registry, so the defaults are the ones operators get.
// Verdict fixtures isolate one rule where the test is about that rule alone: a PASS on another
// check keeps `unknown-unverified` (#408) out, so its hit does not blur the assertion.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { runMigrations, instanceMigrations, productionMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import type { DeliveryMeta } from "@/inbox/deliver";
import { filterModesOf } from "@/inbox/filter";
import type { FilterMode } from "@/inbox/filter";
import { InboxStore } from "@/inbox/store";
import { createInstanceSettings } from "@/settings/instance";
import { TestClock } from "@/test/server/fixture";

const address = "team@example.com";
const ana = "ana@sender.example";
const bob = "bob@sender.example";
const dmarcReason = "DMARC failed for a sender not trusted in this mailbox";
const spfDkimReason = "SPF and DKIM both failed for a sender not trusted in this mailbox";
const unknownReason = "unverified sender is not trusted in this mailbox";
// DMARC FAIL with an explicit `none` policy, the other checks passing.
const dmarcNone = { spf: "PASS", dkim: "PASS", dmarc: "FAIL", policy: "none" };
// SPF and DKIM both FAIL while DMARC itself passes.
const spfDkim = { spf: "FAIL", dkim: "FAIL", dmarc: "PASS" };
const allFail = { spf: "FAIL", dkim: "FAIL", dmarc: "FAIL" };
const allEnforce: Record<string, FilterMode> = {
  "unknown-unverified": "enforce",
  "dmarc-fail-unknown": "enforce",
  "spf-dkim-both-fail": "enforce",
};

let store: InboxStore,
  deliver: ReturnType<typeof createDelivery>,
  clock: TestClock,
  dir: string,
  db: ReturnType<typeof openDatabase>,
  mailbox: string,
  modes: Record<string, FilterMode>;
const raw = (id: string, from: string, subject: string, headers = "") =>
  Buffer.from(
    `From: ${from} <${from}>\r\nTo: ${address}\r\nSubject: ${subject}\r\nMessage-ID: <${id}>\r\n${headers}\r\nHello`,
  );
const send = (
  id: string,
  meta: Partial<DeliveryMeta> = {},
  from = ana,
  subject = "Hello",
  headers = "",
) => deliver(raw(id, from, subject, headers), { mailbox, ...meta });
const trust = (box: string, who: string) =>
  store.setSenderTrust({ mailbox: box, address: who, trusted: true });
const seen = async (from: string) => {
  // One ordinary letter makes the sender seen in this mailbox, never trusted.
  const seed = await send(`seed-${from}@sender.example`, {}, from, "First letter");
  expect(store.thread(seed.thread)?.folder).toBe("inbox");
  expect(store.senderTier(mailbox, from)).toBe("seen");
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "inbox-auth-matrix-"));
  db = openDatabase(dir);
  clock = new TestClock();
  runMigrations(db, dir, clock, productionMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  modes = {};
  // No rules override: the production registry, with modes read like the wired instances do.
  deliver = createDelivery(store, undefined, undefined, { modes: () => modes });
  mailbox = store.saveMailbox({ address }).uuid;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a fresh instance runs both rules in shadow and moves nothing", async () => {
  const settingsDir = mkdtempSync(join(dir, "settings-"));
  const settingsDb = openDatabase(settingsDir);
  runMigrations(settingsDb, settingsDir, clock, instanceMigrations);
  const settings = createInstanceSettings(settingsDb, clock);
  try {
    expect(settings.read()["inbox.filter.rules"]).toEqual({});
    const wired = createDelivery(store, undefined, undefined, {
      modes: () => filterModesOf(settings.read()["inbox.filter.rules"]),
    });
    const at = clock.now().toISOString();
    const dmarc = await wired(raw("fresh-dmarc@sender.example", ana, "Hello"), {
      mailbox,
      verdicts: dmarcNone,
    });
    expect(dmarc.push).not.toBeNull();
    expect(store.thread(dmarc.thread)?.folder).toBe("inbox");
    expect(store.message(dmarc.message)?.filter_hits).toEqual([
      { rule: "dmarc-fail-unknown", mode: "shadow", action: "spam", reason: dmarcReason, at },
    ]);

    const both = await wired(raw("fresh-spfdkim@sender.example", bob, "Hello again"), {
      mailbox,
      verdicts: spfDkim,
    });
    expect(both.push).not.toBeNull();
    expect(store.thread(both.thread)?.folder).toBe("inbox");
    expect(store.unread(0).unread).toBe(2);
    expect(store.message(both.message)?.filter_hits).toEqual([
      { rule: "spf-dkim-both-fail", mode: "shadow", action: "spam", reason: spfDkimReason, at },
    ]);
  } finally {
    settings.close();
    settingsDb.close();
  }
});

test("DMARC FAIL under policy none: shadow records only, enforce files spam with no push", async () => {
  const shadowed = await send("a@sender.example", { verdicts: dmarcNone });
  expect(shadowed.push).not.toBeNull();
  expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
  expect(store.message(shadowed.message)?.filter_hits).toEqual([
    {
      rule: "dmarc-fail-unknown",
      mode: "shadow",
      action: "spam",
      reason: dmarcReason,
      at: clock.now().toISOString(),
    },
  ]);

  modes = { "dmarc-fail-unknown": "enforce" };
  const enforced = await send("b@sender.example", { verdicts: dmarcNone });
  expect(enforced.push).toBeNull();
  expect(store.thread(enforced.thread)?.folder).toBe("spam");
  expect(store.unread(0).unread).toBe(1);
  expect(store.message(enforced.message)?.filter_hits).toEqual([
    {
      rule: "dmarc-fail-unknown",
      mode: "enforce",
      action: "spam",
      reason: dmarcReason,
      at: clock.now().toISOString(),
    },
  ]);
});

test("DMARC FAIL with no policy at all fires the dmarc rule in enforce", async () => {
  modes = { "dmarc-fail-unknown": "enforce" };
  const delivery = await send("a@sender.example", {
    verdicts: { spf: "PASS", dmarc: "FAIL" },
  });
  expect(delivery.push).toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("spam");
  expect(store.message(delivery.message)?.filter_hits).toMatchObject([
    { rule: "dmarc-fail-unknown", mode: "enforce", action: "spam", reason: dmarcReason },
  ]);
});

test("DMARC FAIL under quarantine or reject stays on the SES path, with no hit from the new rules", async () => {
  modes = allEnforce;
  for (const [id, from, policy] of [
    ["a@sender.example", ana, "quarantine"],
    ["b@sender.example", bob, "reject"],
  ] as const) {
    // SPF PASS keeps `unknown-unverified` out; the folder is the verdicts' (`spam()`), and the
    // dmarc rule abstains instead of recording a second refusal for the same message.
    const delivery = await send(id, { verdicts: { spf: "PASS", dmarc: "FAIL", policy } }, from);
    expect(delivery.push).toBeNull();
    expect(store.thread(delivery.thread)?.folder).toBe("spam");
    expect(store.message(delivery.message)?.filter_hits).toEqual([]);
  }
});

test("an SES spam or virus verdict makes both new rules abstain", async () => {
  modes = allEnforce;
  const spammed = await send("a@sender.example", {
    verdicts: { spam: "FAIL", ...spfDkim },
  });
  expect(spammed.push).toBeNull();
  expect(store.thread(spammed.thread)?.folder).toBe("spam");
  expect(store.message(spammed.message)?.filter_hits).toEqual([]);

  const infected = await send("b@sender.example", { verdicts: { virus: "FAIL", ...spfDkim } }, bob);
  expect(infected.push).toBeNull();
  expect(store.thread(infected.thread)?.folder).toBe("spam");
  expect(store.message(infected.message)).toMatchObject({ has_virus: true, filter_hits: [] });
});

test("under a quarantine verdict the new rules abstain while unknown-unverified keeps its metadata hit", async () => {
  modes = allEnforce;
  // All three checks fail and DMARC's policy rejects: SES files the spam, the two #410 rules
  // record nothing, and #408's hit stays as metadata exactly as it does for any verdict spam.
  const delivery = await send("a@sender.example", {
    verdicts: { ...allFail, policy: "quarantine" },
  });
  expect(delivery.push).toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("spam");
  expect(store.message(delivery.message)?.filter_hits).toEqual([
    {
      rule: "unknown-unverified",
      mode: "enforce",
      action: "spam",
      reason: unknownReason,
      at: clock.now().toISOString(),
    },
  ]);
});

test("SPF and DKIM both FAIL: shadow records only, enforce files spam with no push", async () => {
  const shadowed = await send("a@sender.example", { verdicts: spfDkim });
  expect(shadowed.push).not.toBeNull();
  expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
  expect(store.message(shadowed.message)?.filter_hits).toEqual([
    {
      rule: "spf-dkim-both-fail",
      mode: "shadow",
      action: "spam",
      reason: spfDkimReason,
      at: clock.now().toISOString(),
    },
  ]);

  modes = { "spf-dkim-both-fail": "enforce" };
  const enforced = await send("b@sender.example", { verdicts: spfDkim }, bob);
  expect(enforced.push).toBeNull();
  expect(store.thread(enforced.thread)?.folder).toBe("spam");
  expect(store.message(enforced.message)?.filter_hits).toEqual([
    {
      rule: "spf-dkim-both-fail",
      mode: "enforce",
      action: "spam",
      reason: spfDkimReason,
      at: clock.now().toISOString(),
    },
  ]);
});

test("only one of SPF or DKIM failing never fires the both-fail rule", async () => {
  modes = allEnforce;
  const spfOnly = await send("a@sender.example", {
    verdicts: { spf: "FAIL", dkim: "PASS", dmarc: "PASS" },
  });
  expect(spfOnly.push).not.toBeNull();
  expect(store.thread(spfOnly.thread)?.folder).toBe("inbox");
  expect(store.message(spfOnly.message)?.filter_hits).toEqual([]);

  const dkimOnly = await send(
    "b@sender.example",
    { verdicts: { spf: "PASS", dkim: "FAIL", dmarc: "PASS" } },
    bob,
  );
  expect(dkimOnly.push).not.toBeNull();
  expect(store.thread(dkimOnly.thread)?.folder).toBe("inbox");
  expect(store.message(dkimOnly.message)?.filter_hits).toEqual([]);
});

test("a trusted sender passes both rules in enforce", async () => {
  modes = allEnforce;
  trust(mailbox, ana);
  const dmarc = await send("a@sender.example", { verdicts: dmarcNone });
  expect(dmarc.push).not.toBeNull();
  expect(store.thread(dmarc.thread)?.folder).toBe("inbox");
  expect(store.message(dmarc.message)?.filter_hits).toEqual([]);

  const both = await send("b@sender.example", { verdicts: spfDkim });
  expect(both.push).not.toBeNull();
  expect(store.thread(both.thread)?.folder).toBe("inbox");
  expect(store.message(both.message)?.filter_hits).toEqual([]);
});

test("a merely seen sender is judged by both rules in enforce", async () => {
  modes = allEnforce;
  await seen(ana);
  const dmarc = await send("a@sender.example", { verdicts: dmarcNone }, ana, "Second letter");
  expect(dmarc.push).toBeNull();
  expect(store.thread(dmarc.thread)?.folder).toBe("spam");
  expect(store.message(dmarc.message)?.filter_hits).toMatchObject([
    { rule: "dmarc-fail-unknown", mode: "enforce", action: "spam", reason: dmarcReason },
  ]);

  await seen(bob);
  const both = await send("b@sender.example", { verdicts: spfDkim }, bob, "Second letter");
  expect(both.push).toBeNull();
  expect(store.thread(both.thread)?.folder).toBe("spam");
  expect(store.message(both.message)?.filter_hits).toMatchObject([
    { rule: "spf-dkim-both-fail", mode: "enforce", action: "spam", reason: spfDkimReason },
  ]);
});

test("a reply by references in an existing thread passes both rules, all checks failing", async () => {
  modes = allEnforce;
  const seed = await send("seed@sender.example", {}, bob, "Project kickoff");
  expect(store.senderTier(mailbox, ana)).toBe("unknown");

  const reply = await send(
    "reply@sender.example",
    { verdicts: allFail },
    ana,
    "Re: Project kickoff",
    "In-Reply-To: <seed@sender.example>\r\nReferences: <seed@sender.example>\r\n",
  );
  expect(reply.thread).toBe(seed.thread);
  expect(reply.push).not.toBeNull();
  expect(store.thread(reply.thread)?.folder).toBe("inbox");
  expect(store.message(reply.message)?.filter_hits).toEqual([]);
});

test("imports without verdicts are never judged", async () => {
  modes = allEnforce;
  const bare = await send("a@sender.example", { imported: true });
  expect(store.thread(bare.thread)?.folder).toBe("inbox");
  expect(store.message(bare.message)?.filter_hits).toEqual([]);

  const scored = await send("b@sender.example", { imported: true, verdicts: allFail });
  expect(store.thread(scored.thread)?.folder).toBe("inbox");
  expect(store.message(scored.message)?.filter_hits).toEqual([]);
});

test("one message, three hits, one isolated copy: the rules fire together without duplicating it", async () => {
  modes = allEnforce;
  const delivery = await send("a@sender.example", { verdicts: allFail });
  expect(delivery.push).toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("spam");
  expect(store.threads({ view: "spam" }).threads).toHaveLength(1);
  expect(store.message(delivery.message)?.filter_hits).toEqual([
    {
      rule: "unknown-unverified",
      mode: "enforce",
      action: "spam",
      reason: unknownReason,
      at: clock.now().toISOString(),
    },
    {
      rule: "dmarc-fail-unknown",
      mode: "enforce",
      action: "spam",
      reason: dmarcReason,
      at: clock.now().toISOString(),
    },
    {
      rule: "spf-dkim-both-fail",
      mode: "enforce",
      action: "spam",
      reason: spfDkimReason,
      at: clock.now().toISOString(),
    },
  ]);

  // A replay is the same isolated copy, not a second message or a second set of hits.
  const again = await send("a@sender.example", { verdicts: allFail });
  expect(again).toMatchObject({
    message: delivery.message,
    thread: delivery.thread,
    duplicate: true,
  });
  expect(again.push).toBeNull();
  expect(store.threads({ view: "spam" }).threads).toHaveLength(1);
  expect(store.message(delivery.message)?.filter_hits).toHaveLength(3);
});
