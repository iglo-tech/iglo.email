// #408: the production rule `unknown-unverified` — a sender the verdicts do not verify
// (unverified, or unchecked on the live SES path) outside the trusted tier (#400) in the mailbox,
// and no reply by references in an existing thread, files spam in enforce and only records a hit
// in shadow. Deliveries go through createDelivery with the production registry, so the defaults
// (shadow on a fresh instance) are the ones operators get.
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
const otherAddress = "sales@example.com";
const ana = "ana@sender.example";
const bob = "bob@sender.example";
const unverified = { spf: "FAIL", dkim: "FAIL", dmarc: "FAIL" };
const unverifiedReason = "unverified sender is not trusted in this mailbox";
const uncheckedReason = "unchecked sender is not trusted in this mailbox";
// The #410 auth-failure rules fire alongside this rule on the all-FAIL verdicts below; their own
// matrix is test/inbox/auth-matrix.test.ts.
const dmarcReason = "DMARC failed for a sender not trusted in this mailbox";
const spfDkimReason = "SPF and DKIM both failed for a sender not trusted in this mailbox";
const enforce: Record<string, FilterMode> = { "unknown-unverified": "enforce" };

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

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "inbox-unknown-unverified-"));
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

test("a fresh instance runs the rule in shadow and moves nothing", async () => {
  const settingsDir = mkdtempSync(join(dir, "settings-"));
  const settingsDb = openDatabase(settingsDir);
  runMigrations(settingsDb, settingsDir, clock, instanceMigrations);
  const settings = createInstanceSettings(settingsDb, clock);
  try {
    expect(settings.read()["inbox.filter.rules"]).toEqual({});
    const wired = createDelivery(store, undefined, undefined, {
      modes: () => filterModesOf(settings.read()["inbox.filter.rules"]),
    });
    const shadowed = await wired(raw("fresh@sender.example", ana, "Hello"), {
      mailbox,
      verdicts: unverified,
    });
    expect(shadowed.push).not.toBeNull();
    expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
    expect(store.unread(0).unread).toBe(1);
    expect(store.message(shadowed.message)).toMatchObject({
      sender: { level: "forged" },
      filter_hits: [
        {
          rule: "unknown-unverified",
          mode: "shadow",
          action: "spam",
          reason: unverifiedReason,
          at: clock.now().toISOString(),
        },
        {
          rule: "dmarc-fail-unknown",
          mode: "shadow",
          action: "spam",
          reason: dmarcReason,
          at: clock.now().toISOString(),
        },
        {
          rule: "spf-dkim-both-fail",
          mode: "shadow",
          action: "spam",
          reason: spfDkimReason,
          at: clock.now().toISOString(),
        },
      ],
    });

    // Switching the rule on takes effect at the next delivery, with no restart.
    settings.update((current) => ({
      ...current,
      "inbox.filter.rules": { "unknown-unverified": "enforce" },
    }));
    const enforced = await wired(raw("fresh2@sender.example", ana, "Hello again"), {
      mailbox,
      verdicts: unverified,
    });
    expect(enforced.push).toBeNull();
    expect(store.thread(enforced.thread)?.folder).toBe("spam");
    expect(store.message(enforced.message)?.filter_hits).toMatchObject([
      { rule: "unknown-unverified", mode: "enforce", action: "spam" },
      { rule: "dmarc-fail-unknown", mode: "shadow", action: "spam" },
      { rule: "spf-dkim-both-fail", mode: "shadow", action: "spam" },
    ]);
  } finally {
    settings.close();
    settingsDb.close();
  }
});

test("enforce files unverified mail from an unknown sender in spam, with no push", async () => {
  modes = enforce;
  const delivery = await send("a@sender.example", { verdicts: unverified });
  expect(delivery.push).toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("spam");
  expect(store.unread(0).unread).toBe(0);
  expect(store.message(delivery.message)?.filter_hits).toEqual([
    {
      rule: "unknown-unverified",
      mode: "enforce",
      action: "spam",
      reason: unverifiedReason,
      at: clock.now().toISOString(),
    },
    {
      rule: "dmarc-fail-unknown",
      mode: "shadow",
      action: "spam",
      reason: dmarcReason,
      at: clock.now().toISOString(),
    },
    {
      rule: "spf-dkim-both-fail",
      mode: "shadow",
      action: "spam",
      reason: spfDkimReason,
      at: clock.now().toISOString(),
    },
  ]);

  // A replay is the same isolated copy, not a second hit.
  const again = await send("a@sender.example", { verdicts: unverified });
  expect(again).toMatchObject({
    message: delivery.message,
    thread: delivery.thread,
    duplicate: true,
  });
  expect(again.push).toBeNull();
  expect(store.message(delivery.message)?.filter_hits).toHaveLength(3);
});

test("unverified mail from a trusted sender passes in enforce", async () => {
  modes = enforce;
  expect(trust(mailbox, ana).tier).toBe("trusted");
  const delivery = await send("a@sender.example", { verdicts: unverified });
  expect(delivery.push).not.toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("inbox");
  expect(store.message(delivery.message)?.filter_hits).toEqual([]);
});

test("unverified mail from a merely seen sender is spam in enforce", async () => {
  modes = enforce;
  // One ordinary letter makes ana seen in this mailbox, never trusted.
  const first = await send("seed@sender.example");
  expect(store.thread(first.thread)?.folder).toBe("inbox");
  expect(store.senderTier(mailbox, ana)).toBe("seen");

  const delivery = await send("b@sender.example", { verdicts: unverified }, ana, "Second letter");
  expect(delivery.push).toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("spam");
  expect(store.message(delivery.message)?.filter_hits).toMatchObject([
    { rule: "unknown-unverified", mode: "enforce", action: "spam", reason: unverifiedReason },
    { rule: "dmarc-fail-unknown", mode: "shadow", action: "spam", reason: dmarcReason },
    { rule: "spf-dkim-both-fail", mode: "shadow", action: "spam", reason: spfDkimReason },
  ]);
});

test("any PASS verifies the sender, trusted tier or not", async () => {
  modes = enforce;
  const delivery = await send("a@sender.example", {
    verdicts: { spf: "FAIL", dkim: "PASS", dmarc: "PASS" },
  });
  expect(delivery.push).not.toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("inbox");
  expect(store.message(delivery.message)).toMatchObject({
    sender: { level: "verified" },
    filter_hits: [],
  });
});

test("unchecked on the live SES path is spam for an unknown sender in enforce", async () => {
  modes = enforce;
  // SES supplied verdicts, but none of SPF/DKIM/DMARC came back a result.
  const bare = await send("a@sender.example", { verdicts: {} });
  expect(bare.push).toBeNull();
  expect(store.thread(bare.thread)?.folder).toBe("spam");
  expect(store.message(bare.message)).toMatchObject({
    sender: { level: "unchecked" },
    filter_hits: [
      {
        rule: "unknown-unverified",
        mode: "enforce",
        action: "spam",
        reason: uncheckedReason,
        at: clock.now().toISOString(),
      },
    ],
  });

  const scored = await send(
    "b@sender.example",
    { verdicts: { spam: "PASS", virus: "PASS" } },
    bob,
    "No auth results",
  );
  expect(store.thread(scored.thread)?.folder).toBe("spam");
  expect(store.message(scored.message)?.filter_hits).toMatchObject([
    { rule: "unknown-unverified", mode: "enforce", reason: uncheckedReason },
  ]);
});

test("unchecked on the live path passes a trusted sender", async () => {
  modes = enforce;
  trust(mailbox, ana);
  const delivery = await send("a@sender.example", { verdicts: {} });
  expect(delivery.push).not.toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("inbox");
  expect(store.message(delivery.message)?.filter_hits).toEqual([]);
});

test("a delivery with no verdicts supplied is not unchecked-live", async () => {
  modes = enforce;
  const delivery = await send("a@sender.example");
  expect(delivery.push).not.toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("inbox");
  expect(store.message(delivery.message)).toMatchObject({
    sender: { level: "unchecked" },
    filter_hits: [],
  });
});

test("a reply by references in an existing thread passes, unverified and unknown", async () => {
  modes = enforce;
  const seed = await send("seed@sender.example", {}, bob, "Project kickoff");
  expect(store.senderTier(mailbox, ana)).toBe("unknown");

  const reply = await send(
    "reply@sender.example",
    { verdicts: unverified },
    ana,
    "Re: Project kickoff",
    "In-Reply-To: <seed@sender.example>\r\nReferences: <seed@sender.example>\r\n",
  );
  expect(reply.thread).toBe(seed.thread);
  expect(reply.push).not.toBeNull();
  expect(store.thread(reply.thread)?.folder).toBe("inbox");
  expect(store.message(reply.message)?.filter_hits).toEqual([]);
});

test("the subject fallback is not a reply for this rule", async () => {
  modes = enforce;
  const seed = await send("seed@sender.example", {}, ana, "Quarterly report");
  // Same correspondent and a Re: subject, but no references: threading may join the
  // conversation by fallback, yet the rule must still judge the sender.
  const reply = await send(
    "reply@sender.example",
    { verdicts: unverified },
    ana,
    "Re: Quarterly report",
  );
  expect(reply.thread).not.toBe(seed.thread);
  expect(reply.push).toBeNull();
  expect(store.thread(reply.thread)?.folder).toBe("spam");
  expect(store.thread(seed.thread)?.folder).toBe("inbox");
  expect(store.message(reply.message)?.filter_hits).toMatchObject([
    { rule: "unknown-unverified", mode: "enforce", action: "spam", reason: unverifiedReason },
    { rule: "dmarc-fail-unknown", mode: "shadow", action: "spam", reason: dmarcReason },
    { rule: "spf-dkim-both-fail", mode: "shadow", action: "spam", reason: spfDkimReason },
  ]);
});

test("references into a spam thread do not exempt the reply", async () => {
  modes = enforce;
  const seed = await send("seed@sender.example", {}, bob, "Announcement");
  store.patch({ uuids: [seed.thread], folder: "spam" });

  const reply = await send(
    "reply@sender.example",
    { verdicts: unverified },
    ana,
    "Re: Announcement",
    "In-Reply-To: <seed@sender.example>\r\nReferences: <seed@sender.example>\r\n",
  );
  expect(reply.thread).not.toBe(seed.thread);
  expect(store.thread(reply.thread)?.folder).toBe("spam");
  expect(store.message(reply.message)?.filter_hits).toMatchObject([
    { rule: "unknown-unverified", mode: "enforce", action: "spam" },
    { rule: "dmarc-fail-unknown", mode: "shadow", action: "spam" },
    { rule: "spf-dkim-both-fail", mode: "shadow", action: "spam" },
    // Reporting the seed taught its body, which this reply repeats.
    { rule: "spam-memory", mode: "shadow", action: "spam" },
  ]);
});

test("imports are never judged, with or without verdicts", async () => {
  modes = enforce;
  const bare = await send("a@sender.example", { imported: true });
  expect(store.thread(bare.thread)?.folder).toBe("inbox");
  expect(store.message(bare.message)?.filter_hits).toEqual([]);

  const scored = await send("b@sender.example", { imported: true, verdicts: unverified });
  expect(store.thread(scored.thread)?.folder).toBe("inbox");
  expect(store.message(scored.message)?.filter_hits).toEqual([]);
});

test("outbound copies are never judged", async () => {
  modes = enforce;
  const outbound = await send("a@sender.example", {
    direction: "outbound",
    verdicts: unverified,
  });
  expect(store.message(outbound.message)).toMatchObject({ status: "sent", filter_hits: [] });
  expect(store.thread(outbound.thread)?.folder).toBe("archive");
});

test("SES verdict spam keeps the first word; the rule's hit is metadata only", async () => {
  modes = enforce;
  const spammed = await send("a@sender.example", { verdicts: { spam: "FAIL", ...unverified } });
  expect(spammed.push).toBeNull();
  expect(store.thread(spammed.thread)?.folder).toBe("spam");
  expect(store.message(spammed.message)).toMatchObject({
    sender: { level: "forged" },
    filter_hits: [{ rule: "unknown-unverified", mode: "enforce", action: "spam" }],
  });

  const infected = await send("b@sender.example", {
    verdicts: { virus: "FAIL", ...unverified },
  });
  expect(infected.push).toBeNull();
  expect(store.thread(infected.thread)?.folder).toBe("spam");
  expect(store.message(infected.message)).toMatchObject({
    has_virus: true,
    filter_hits: [{ rule: "unknown-unverified", mode: "enforce", action: "spam" }],
  });
});

test("trust is per mailbox: trusted in one mailbox does not pass mail in another", async () => {
  modes = enforce;
  const other = store.saveMailbox({ address: otherAddress }).uuid;
  trust(mailbox, ana);
  expect(store.senderTier(mailbox, ana)).toBe("trusted");
  expect(store.senderTier(other, ana)).toBe("unknown");

  const rejected = await deliver(raw("a@sender.example", ana, "Hello"), {
    mailbox: other,
    verdicts: unverified,
  });
  expect(rejected.push).toBeNull();
  expect(store.thread(rejected.thread)?.folder).toBe("spam");
  expect(store.message(rejected.message)?.filter_hits).toMatchObject([
    { rule: "unknown-unverified", mode: "enforce", action: "spam" },
    { rule: "dmarc-fail-unknown", mode: "shadow", action: "spam" },
    { rule: "spf-dkim-both-fail", mode: "shadow", action: "spam" },
  ]);

  const accepted = await send("b@sender.example", { verdicts: unverified });
  expect(accepted.push).not.toBeNull();
  expect(store.thread(accepted.thread)?.folder).toBe("inbox");
  expect(store.message(accepted.message)?.filter_hits).toEqual([]);
});
