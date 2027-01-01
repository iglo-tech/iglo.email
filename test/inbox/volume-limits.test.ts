// #412: the volume rules `volume-address` and `volume-domain` — judged inbound mail counted per
// mailbox, per sender address (limit 5/24h) and per sender domain (20/24h) in a fixed window
// from the first counted message; the (limit+1)-th counted message and each after file spam in
// enforce and only record a hit in shadow. Guard-exempt mail (trusted tier, a references reply,
// an SES verdict refusal), imports, off rules and zero limits count nothing. Deliveries go
// through createDelivery with the production registry, so the defaults are the ones operators
// get. Verdict fixtures carry SPF and DKIM passes so the #408/#410 rules stay out; plain
// subjects keep the brand, homoglyph and dangerous-attachment rules out; only volume can fire.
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
import type { FilterHit } from "@/inbox/types";
import { InboxStore } from "@/inbox/store";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import {
  defaultVolumeAddress,
  defaultVolumeDomain,
  volumeLimit,
  volumePruneBatch,
} from "@/inbox/volume";
import { createInstanceSettings } from "@/settings/instance";
import { must } from "@/invariant";
import { TestClock } from "@/test/server/fixture";

const address = "team@example.com";
const ana = "ana@sender.example";
const bob = "bob@sender.example";
const hour = 3_600_000;
// SPF and DKIM pass: `unknown-unverified` sees a verified sender and the #410 rules pass, so
// only the volume rules can fire.
const verified = { spf: "PASS", dkim: "PASS" };

let store: InboxStore,
  deliver: ReturnType<typeof createDelivery>,
  clock: TestClock,
  dir: string,
  db: ReturnType<typeof openDatabase>,
  mailbox: string,
  modes: Record<string, FilterMode>,
  limits: { address: number; domain: number };

const raw = (id: string, from: string, subject: string, headers = "") =>
  Buffer.from(
    `From: ${from}\r\nTo: ${address}\r\nSubject: ${subject}\r\nMessage-ID: <${id}>\r\n${headers}\r\nHello`,
  );
const send = (
  id: string,
  from: string,
  subject: string,
  meta: Partial<DeliveryMeta> = {},
  headers = "",
  box: string = mailbox,
) => deliver(raw(id, from, subject, headers), { mailbox: box, verdicts: verified, ...meta });
const at = () => clock.now().toISOString();
const hit = (
  rule: "volume-address" | "volume-domain",
  count: number,
  limit: number,
  mode: "shadow" | "enforce" = "enforce",
): FilterHit => ({
  rule,
  mode,
  action: "spam",
  reason:
    rule === "volume-address"
      ? `sender address sent ${count} messages in 24 hours in this mailbox (limit ${limit})`
      : `sender domain sent ${count} messages in 24 hours in this mailbox (limit ${limit})`,
  at: at(),
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "inbox-volume-limits-"));
  db = openDatabase(dir);
  clock = new TestClock();
  runMigrations(db, dir, clock, productionMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  modes = { "volume-address": "enforce", "volume-domain": "enforce" };
  limits = { address: defaultVolumeAddress, domain: defaultVolumeDomain };
  // No rules override: the production registry, with modes and limits read like the wired
  // instances do (the `limits` object stands in for the two instance settings).
  deliver = createDelivery(store, undefined, undefined, {
    modes: () => modes,
    volume: () => limits,
  });
  mailbox = store.saveMailbox({ address }).uuid;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the first five counted messages from one address pass; the sixth and seventh file spam", async () => {
  // The counter key is folded lowercase, so the spellings below are one sender.
  const spellings = [ana, "Ana@Sender.Example", ana, "ANA@SENDER.EXAMPLE", ana];
  for (const [index, from] of spellings.entries()) {
    const delivery = await send(`first-${index}@sender.example`, `Ana <${from}>`, "Hello");
    expect(delivery.push, from).not.toBeNull();
    expect(store.thread(delivery.thread)?.folder, from).toBe("inbox");
    expect(store.message(delivery.message), from).toMatchObject({ filter_hits: [] });
  }
  const sixth = await send("first-5@sender.example", `Ana <${ana}>`, "Hello");
  expect(sixth.push).toBeNull();
  expect(store.thread(sixth.thread)?.folder).toBe("spam");
  expect(store.message(sixth.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5)],
  });
  // The domain window (limit 20) has not fired: the address counter is independent.
  const seventh = await send("first-6@sender.example", `Ana <${ana}>`, "Hello");
  expect(store.thread(seventh.thread)?.folder).toBe("spam");
  expect(store.message(seventh.message)).toMatchObject({
    filter_hits: [hit("volume-address", 7, 5)],
  });
});

test("in shadow the sixth counted message only records a hit: folder and push are untouched", async () => {
  modes = {};
  for (let i = 0; i < 5; i++) {
    await send(`shadow-${i}@sender.example`, `Ana <${ana}>`, "Hello");
  }
  const sixth = await send("shadow-5@sender.example", `Ana <${ana}>`, "Hello");
  expect(sixth.push).not.toBeNull();
  expect(store.thread(sixth.thread)?.folder).toBe("inbox");
  expect(store.message(sixth.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5, "shadow")],
  });
});

test("a fresh instance defaults to limits 5 and 20 in shadow, read at delivery time", async () => {
  const settingsDir = mkdtempSync(join(dir, "settings-"));
  const settingsDb = openDatabase(settingsDir);
  runMigrations(settingsDb, settingsDir, clock, instanceMigrations);
  const settings = createInstanceSettings(settingsDb, clock);
  try {
    expect(settings.read()["inbox.filter.volume_address_24h"]).toBe(5);
    expect(settings.read()["inbox.filter.volume_domain_24h"]).toBe(20);
    expect(settings.read()["inbox.filter.rules"]).toEqual({});

    const wired = createDelivery(store, undefined, undefined, {
      modes: () => filterModesOf(settings.read()["inbox.filter.rules"]),
      volume: () => ({
        address: volumeLimit(
          settings.read()["inbox.filter.volume_address_24h"],
          defaultVolumeAddress,
        ),
        domain: volumeLimit(settings.read()["inbox.filter.volume_domain_24h"], defaultVolumeDomain),
      }),
    });
    const sendWired = (id: string) =>
      wired(raw(id, `Ana <${ana}>`, "Hello"), { mailbox, verdicts: verified });
    for (let i = 0; i < 5; i++) {
      await sendWired(`fresh-${i}@sender.example`);
    }
    const shadowed = await sendWired("fresh-5@sender.example");
    expect(shadowed.push).not.toBeNull();
    expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
    expect(store.message(shadowed.message)).toMatchObject({
      filter_hits: [hit("volume-address", 6, 5, "shadow")],
    });

    // Enforcing takes effect at the next delivery, with no restart and no lost count.
    settings.update((current) => ({
      ...current,
      "inbox.filter.rules": { "volume-address": "enforce" },
    }));
    const enforced = await sendWired("fresh-6@sender.example");
    expect(enforced.push).toBeNull();
    expect(store.thread(enforced.thread)?.folder).toBe("spam");
    expect(store.message(enforced.message)).toMatchObject({
      filter_hits: [hit("volume-address", 7, 5)],
    });
  } finally {
    settings.close();
    settingsDb.close();
  }
});

test("the domain window counts every address at the domain: twenty pass, the twenty-first fires", async () => {
  for (let i = 0; i < 20; i++) {
    const delivery = await send(
      `rot-${i}@rotating.example`,
      `Rot <rot${i}@rotating.example>`,
      "Hello",
    );
    expect(delivery.push, `rot${i}`).not.toBeNull();
    expect(store.thread(delivery.thread)?.folder, `rot${i}`).toBe("inbox");
    expect(store.message(delivery.message), `rot${i}`).toMatchObject({ filter_hits: [] });
  }
  // A brand-new address at the same domain: its own window is at 1, the domain's is over.
  const overflow = await send("rot-new@rotating.example", "Rot <rotnew@rotating.example>", "Hello");
  expect(overflow.push).toBeNull();
  expect(store.thread(overflow.thread)?.folder).toBe("spam");
  expect(store.message(overflow.message)).toMatchObject({
    filter_hits: [hit("volume-domain", 21, 20)],
  });
});

test("the window resets once its 24 hours have run out, from the next counted message", async () => {
  for (let i = 0; i < 5; i++) {
    await send(`reset-${i}@sender.example`, `Ana <${ana}>`, "Hello");
  }
  clock.advance(23 * hour);
  const inside = await send("reset-inside@sender.example", `Ana <${ana}>`, "Hello");
  expect(store.thread(inside.thread)?.folder).toBe("spam");
  expect(store.message(inside.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5)],
  });

  // Exactly 24 hours after the window's first counted message it has expired.
  clock.advance(hour);
  const fresh = await send("reset-fresh@sender.example", `Ana <${ana}>`, "Hello");
  expect(fresh.push).not.toBeNull();
  expect(store.thread(fresh.thread)?.folder).toBe("inbox");
  expect(store.message(fresh.message)).toMatchObject({ filter_hits: [] });
  for (let i = 0; i < 4; i++) {
    const delivery = await send(`reset-again-${i}@sender.example`, `Ana <${ana}>`, "Hello");
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message)).toMatchObject({ filter_hits: [] });
  }
  const sixth = await send("reset-sixth@sender.example", `Ana <${ana}>`, "Hello");
  expect(store.thread(sixth.thread)?.folder).toBe("spam");
  expect(store.message(sixth.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5)],
  });
});

test("a trusted sender's volume never counts and never fires, in this mailbox", async () => {
  store.setSenderTrust({ mailbox, address: ana, trusted: true });
  for (let i = 0; i < 8; i++) {
    const delivery = await send(`trusted-${i}@sender.example`, `Ana <${ana}>`, "Hello");
    expect(delivery.push, `trusted-${i}`).not.toBeNull();
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message)).toMatchObject({ filter_hits: [] });
  }
  // Lifting the mark leaves a merely seen sender whose budget is still untouched: five pass.
  store.setSenderTrust({ mailbox, address: ana, trusted: false });
  expect(store.senderTier(mailbox, ana)).toBe("seen");
  for (let i = 0; i < 5; i++) {
    const delivery = await send(`untrusted-${i}@sender.example`, `Ana <${ana}>`, "Hello");
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message)).toMatchObject({ filter_hits: [] });
  }
  const sixth = await send("untrusted-5@sender.example", `Ana <${ana}>`, "Hello");
  expect(store.thread(sixth.thread)?.folder).toBe("spam");
  expect(store.message(sixth.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5)],
  });
});

test("trusted mail spends neither window: the domain budget stays untouched too", async () => {
  limits = { address: 5, domain: 10 };
  store.setSenderTrust({ mailbox, address: ana, trusted: true });
  for (let i = 0; i < 8; i++) {
    const delivery = await send(`domain-trusted-${i}@sender.example`, `Ana <${ana}>`, "Hello");
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message)).toMatchObject({ filter_hits: [] });
  }
  store.setSenderTrust({ mailbox, address: ana, trusted: false });
  // Ten first messages from ten other addresses at the same domain all pass: had the trusted
  // eight counted, the domain window (limit 10) would have fired at the third of these.
  for (let i = 0; i < 10; i++) {
    const delivery = await send(
      `domain-peer-${i}@sender.example`,
      `Peer <peer${i}@sender.example>`,
      "Hello",
    );
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message), `peer-${i}`).toMatchObject({ filter_hits: [] });
  }
  const overflow = await send(
    "domain-overflow@sender.example",
    "New <new@sender.example>",
    "Hello",
  );
  expect(store.thread(overflow.thread)?.folder).toBe("spam");
  expect(store.message(overflow.message)).toMatchObject({
    filter_hits: [hit("volume-domain", 11, 10)],
  });
});

test("the domain window is one window across Unicode and punycode spellings of the domain", async () => {
  limits = { address: 100, domain: 3 };
  const spellings = ["ana@bücher.test", "ana@xn--bcher-kva.test", "bob@bücher.test"] as const;
  for (const [index, from] of spellings.entries()) {
    const delivery = await send(`idn-${index}@x.test`, `Ana <${from}>`, "Hello");
    expect(store.thread(delivery.thread)?.folder, from).toBe("inbox");
    expect(store.message(delivery.message), from).toMatchObject({ filter_hits: [] });
  }
  const fourth = await send("idn-3@x.test", "Bob <bob@xn--bcher-kva.test>", "Hello");
  expect(fourth.push).toBeNull();
  expect(store.thread(fourth.thread)?.folder).toBe("spam");
  expect(store.message(fourth.message)).toMatchObject({
    filter_hits: [hit("volume-domain", 4, 3)],
  });
});

test("a counted delivery prunes expired windows in its mailbox, oldest first, bounded per delivery", async () => {
  const box = must(
    db.query<{ id: bigint }, [string]>("SELECT id FROM inbox_mailboxes WHERE uuid=?").get(mailbox),
    "mailbox",
  );
  const atMs = clock.now().getTime();
  const insert = db.query(
    "INSERT INTO inbox_filter_volume(mailbox_id,kind,key,window_start,count) VALUES(?,?,?,?,?)",
  );
  const expiredCount = volumePruneBatch + 50;
  for (let i = 0; i < expiredCount; i++) {
    insert.run(box.id, "address", `old${i}@away.test`, new Date(atMs - 30 * hour).toISOString(), 3);
  }
  insert.run(box.id, "address", "fresh@away.test", new Date(atMs - hour).toISOString(), 2);
  insert.run(box.id, "domain", "away.test", new Date(atMs - 25 * hour).toISOString(), 9);

  const delivery = await send("prune-trigger@sender.example", `Ana <${ana}>`, "Hello");
  expect(store.thread(delivery.thread)?.folder).toBe("inbox");

  const remaining = db
    .query<{ n: number }, [bigint]>(
      "SELECT count(*) n FROM inbox_filter_volume WHERE mailbox_id=? AND kind='address' AND key LIKE 'old%@away.test'",
    )
    .get(box.id);
  expect(Number(remaining?.n)).toBe(expiredCount - volumePruneBatch);
  const fresh = db
    .query<{ count: number }, [bigint]>(
      "SELECT count FROM inbox_filter_volume WHERE mailbox_id=? AND key='fresh@away.test'",
    )
    .get(box.id);
  expect(Number(fresh?.count)).toBe(2);
  const expiredDomain = db
    .query<{ n: number }, [bigint]>(
      "SELECT count(*) n FROM inbox_filter_volume WHERE mailbox_id=? AND kind='domain' AND key='away.test'",
    )
    .get(box.id);
  // Oldest first: the batch takes 100 of the 150 rows at -30h, so the -25h domain row is still
  // there for a later delivery to prune.
  expect(Number(expiredDomain?.n)).toBe(1);
});

test("replies by references spend no budget; the subject fallback counts like new mail", async () => {
  const seed = await send("window-seed@sender.example", `Bob <${bob}>`, "Project kickoff");
  for (let i = 0; i < 6; i++) {
    const reply = await send(
      `window-reply-${i}@sender.example`,
      `Ana <${ana}>`,
      "Re: Project kickoff",
      {},
      "In-Reply-To: <window-seed@sender.example>\r\nReferences: <window-seed@sender.example>\r\n",
    );
    expect(reply.thread, `reply-${i}`).toBe(seed.thread);
    expect(store.thread(reply.thread)?.folder).toBe("inbox");
    expect(store.message(reply.message)).toMatchObject({ filter_hits: [] });
  }
  // A `Re:` lookalike with no matching reference is judged — and counted — like any new mail.
  const fallback = await send(
    "window-fallback@sender.example",
    `Ana <${ana}>`,
    "Re: Project kickoff",
  );
  expect(store.thread(fallback.thread)?.folder).toBe("inbox");
  expect(store.message(fallback.message)).toMatchObject({ filter_hits: [] });
  for (let i = 0; i < 4; i++) {
    const delivery = await send(`window-plain-${i}@sender.example`, `Ana <${ana}>`, "Hello");
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message)).toMatchObject({ filter_hits: [] });
  }
  const sixth = await send("window-sixth@sender.example", `Ana <${ana}>`, "Hello");
  expect(store.thread(sixth.thread)?.folder).toBe("spam");
  expect(store.message(sixth.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5)],
  });
});

test("mail the SES verdicts already file spam spends no budget and records no hit", async () => {
  for (let i = 0; i < 6; i++) {
    const spammed = await send(`verdict-${i}@sender.example`, `Ana <${ana}>`, "Hello", {
      verdicts: { spam: "FAIL", ...verified },
    });
    expect(spammed.push).toBeNull();
    expect(store.thread(spammed.thread)?.folder).toBe("spam");
    expect(store.message(spammed.message)).toMatchObject({ filter_hits: [] });
  }
  for (let i = 0; i < 5; i++) {
    const delivery = await send(`clean-${i}@sender.example`, `Ana <${ana}>`, "Hello");
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message)).toMatchObject({ filter_hits: [] });
  }
  const sixth = await send("clean-5@sender.example", `Ana <${ana}>`, "Hello");
  expect(store.thread(sixth.thread)?.folder).toBe("spam");
  expect(store.message(sixth.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5)],
  });
});

test("the same message delivered again, or one that could not be stored, counts once", async () => {
  for (let i = 0; i < 4; i++) {
    await send(`counted-${i}@sender.example`, ana, "Hello");
  }
  // A trailing line makes other bytes of the same message: judged again, then found a duplicate.
  const copy = Buffer.concat([raw("counted-0@sender.example", ana, "Hello"), Buffer.from("\r\n")]);
  const duplicate = await deliver(copy, { mailbox, verdicts: verified });
  expect(duplicate.duplicate).toBe(true);
  const failing = send("retried@sender.example", ana, "Hello", {
    beforeCommit: () => {
      throw new Error("the disk is full");
    },
  });
  expect(await failing.catch((error: unknown) => error)).toMatchObject({
    message: "the disk is full",
  });
  const fifth = await send("retried@sender.example", ana, "Hello");
  expect(store.message(fifth.message)).toMatchObject({ filter_hits: [] });
  const sixth = await send("sixth@sender.example", ana, "Hello");
  expect(store.message(sixth.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5)],
  });
});

test("a zero limit disables its rule; off counts nothing and re-enabling starts a fresh window", async () => {
  limits = { address: 0, domain: 0 };
  for (let i = 0; i < 8; i++) {
    const delivery = await send(`zero-${i}@sender.example`, `Ana <${ana}>`, "Hello");
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message)).toMatchObject({ filter_hits: [] });
  }

  limits = { address: defaultVolumeAddress, domain: defaultVolumeDomain };
  for (let i = 0; i < 3; i++) {
    await send(`windowed-${i}@sender.example`, `Ana <${ana}>`, "Hello");
  }
  modes = { "volume-address": "off", "volume-domain": "enforce" };
  for (let i = 0; i < 3; i++) {
    const delivery = await send(`switched-off-${i}@sender.example`, `Ana <${ana}>`, "Hello");
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message)).toMatchObject({ filter_hits: [] });
  }
  // Back on: the address window starts fresh (five pass), the domain window kept counting
  // throughout (3 + 3 + 6 = 12 of 20, still quiet).
  modes = { "volume-address": "enforce", "volume-domain": "enforce" };
  for (let i = 0; i < 5; i++) {
    const delivery = await send(`switched-on-${i}@sender.example`, `Ana <${ana}>`, "Hello");
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message)).toMatchObject({ filter_hits: [] });
  }
  const sixth = await send("switched-on-5@sender.example", `Ana <${ana}>`, "Hello");
  expect(store.thread(sixth.thread)?.folder).toBe("spam");
  expect(store.message(sixth.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5)],
  });
});

test("volume is per mailbox: filling one mailbox's window leaves another's untouched", async () => {
  const other = store.saveMailbox({ address: "other@example.com" }).uuid;
  for (let i = 0; i < 5; i++) {
    await send(`mine-${i}@sender.example`, `Ana <${ana}>`, "Hello");
  }
  const mineSixth = await send("mine-5@sender.example", `Ana <${ana}>`, "Hello");
  expect(store.thread(mineSixth.thread)?.folder).toBe("spam");

  for (let i = 0; i < 5; i++) {
    const delivery = await send(
      `theirs-${i}@sender.example`,
      `Ana <${ana}>`,
      "Hello",
      {},
      "",
      other,
    );
    expect(delivery.push, `theirs-${i}`).not.toBeNull();
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message)).toMatchObject({ filter_hits: [] });
  }
  const theirsSixth = await send("theirs-5@sender.example", `Ana <${ana}>`, "Hello", {}, "", other);
  expect(store.thread(theirsSixth.thread)?.folder).toBe("spam");
  expect(store.message(theirsSixth.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5)],
  });
});

test("imports are never judged and never counted", async () => {
  for (let i = 0; i < 6; i++) {
    const imported = await send(`imported-${i}@sender.example`, `Ana <${ana}>`, "Hello", {
      imported: true,
    });
    expect(store.thread(imported.thread)?.folder).toBe("inbox");
    expect(store.message(imported.message)).toMatchObject({ filter_hits: [] });
  }
  for (let i = 0; i < 5; i++) {
    const delivery = await send(`live-${i}@sender.example`, `Ana <${ana}>`, "Hello");
    expect(store.thread(delivery.thread)?.folder).toBe("inbox");
    expect(store.message(delivery.message)).toMatchObject({ filter_hits: [] });
  }
  const sixth = await send("live-5@sender.example", `Ana <${ana}>`, "Hello");
  expect(store.thread(sixth.thread)?.folder).toBe("spam");
  expect(store.message(sixth.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5)],
  });
});

test("the instance limit settings refuse negative and fractional values, and accept zero", () => {
  const settingsDir = mkdtempSync(join(dir, "limits-"));
  const settingsDb = openDatabase(settingsDir);
  runMigrations(settingsDb, settingsDir, clock, instanceMigrations);
  const settings = createInstanceSettings(settingsDb, clock);
  try {
    for (const key of [
      "inbox.filter.volume_address_24h",
      "inbox.filter.volume_domain_24h",
    ] as const) {
      expect(() => settings.update((current) => ({ ...current, [key]: -1 })), key).toThrow();
      expect(() => settings.update((current) => ({ ...current, [key]: 2.5 })), key).toThrow();
      settings.update((current) => ({ ...current, [key]: 0 }));
      expect(settings.read()[key], key).toBe(0);
      settings.update((current) => ({ ...current, [key]: 9 }));
      expect(settings.read()[key], key).toBe(9);
    }
  } finally {
    settings.close();
    settingsDb.close();
  }
});

test("migration 0048 reruns cleanly on a rewound database and keeps the counters", async () => {
  for (let i = 0; i < 3; i++) {
    await send(`rerun-${i}@sender.example`, `Ana <${ana}>`, "Hello");
  }
  db.run("PRAGMA user_version = 47");
  runMigrations(db, dir, clock, productionMigrations);
  const row = db
    .query<{ count: number }, [string]>(
      "SELECT count FROM inbox_filter_volume WHERE kind='address' AND key=?",
    )
    .get(ana);
  expect(Number(row?.count)).toBe(3);

  await send("rerun-3@sender.example", `Ana <${ana}>`, "Hello");
  await send("rerun-4@sender.example", `Ana <${ana}>`, "Hello");
  const sixth = await send("rerun-5@sender.example", `Ana <${ana}>`, "Hello");
  expect(store.thread(sixth.thread)?.folder).toBe("spam");
  expect(store.message(sixth.message)).toMatchObject({
    filter_hits: [hit("volume-address", 6, 5)],
  });
});

test("the shared instance schema counts the same way and serves the hit", async () => {
  const sharedDir = mkdtempSync(join(dir, "shared-"));
  const sharedDb = openDatabase(sharedDir);
  runMigrations(sharedDb, sharedDir, clock, instanceMigrations);
  const shared = new InboxStore(sharedDb, sharedDir, clock);
  await shared.prepare();
  try {
    const sharedMailbox = shared.saveMailbox({ address }).uuid;
    const sharedDeliver = createDelivery(shared, undefined, undefined, {
      modes: () => modes,
      volume: () => limits,
    });
    let last: Awaited<ReturnType<typeof sharedDeliver>> | undefined;
    for (let i = 0; i < 6; i++) {
      last = await sharedDeliver(raw(`shared-${i}@sender.example`, `Ana <${ana}>`, "Hello"), {
        mailbox: sharedMailbox,
        verdicts: verified,
      });
    }
    const sixth = must(last, "shared delivery");
    expect(sixth.push).toBeNull();
    const owner = new ScopedInboxReads(sharedDb, { kind: "owner" });
    const seen = must(owner.message(sixth.message), "scoped message");
    expect(seen.filter_hits).toEqual([hit("volume-address", 6, 5)]);
  } finally {
    shared.stop();
    sharedDb.close();
  }
});
