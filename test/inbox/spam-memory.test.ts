// #403: spam memory. A manual "Report spam" (the thread patch to folder spam) records a
// fingerprint sample — sender address and domain, normalized subject, body-text hash — and
// the `spam-memory` rule matches later deliveries against it: the same address with its
// subject or body, or another address at the same domain with the same body or a long-enough
// subject. Automatic spam (a verdict refusal, an enforced hit) records nothing. The samples
// list and delete over the inbox HTTP API on the legacy mount; the shared mount's instance-wide
// memory is covered in spam-memory-scoped.test.ts. Every other rule is switched off here so
// only spam-memory can fire, and each scenario uses its own sender domain.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { productionMigrations, runMigrations } from "@/db/migrations";
import { mail } from "@/test/inbox/mail";
import { wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import type { SpamSample } from "@/inbox/types";
import type { Mailbox } from "@/inbox/types";

let f: Wired;
let team: Mailbox;
beforeAll(async () => {
  f = await wired({ alone: true });
  team = await f.mailbox("main", "team@example.com");
});
afterAll(async () => {
  const { failures } = f;
  await f.close();
  expect(failures).toEqual([]);
});

const verified = { spf: "PASS", dkim: "PASS" };
const othersOff = {
  "unknown-unverified": "off",
  "dmarc-fail-unknown": "off",
  "spf-dkim-both-fail": "off",
  "brand-impersonation": "off",
  "homoglyph-subject": "off",
  "dangerous-attachment": "off",
  "volume-address": "off",
  "volume-domain": "off",
  "bulk-archive": "off",
} as const;
const setMode = (mode: "off" | "shadow" | "enforce") =>
  f.settings({ "inbox.filter.rules": { ...othersOff, "spam-memory": mode } });

let seq = 0;
async function deliver(
  from: string,
  subject: string,
  text: string,
  meta: Record<string, unknown> = {},
  headers?: Array<string>,
) {
  seq += 1;
  f.clock.advance(1000);
  return f.deliver(
    "main",
    team.uuid,
    mail({
      id: `memory-${seq}@example.net`,
      from: `S <${from}>`,
      subject,
      text,
      ...(headers === undefined ? {} : { headers }),
    }),
    { verdicts: verified, ...meta },
  );
}
async function move(thread: string, folder: string) {
  const answer = await f.app("main", "PATCH", "/threads", { uuids: [thread], folder });
  expect(answer.status, answer.text).toBe(200);
}
async function samples() {
  const answer = await f.app<Array<SpamSample>>("main", "GET", "/spam-samples");
  expect(answer.status, answer.text).toBe(200);
  return answer.data;
}
const samplesAt = async (domain: string) =>
  (await samples()).filter((sample) => sample.domain === domain);
const folderOf = async (thread: string) => (await f.thread("main", thread)).folder;
const hitsOf = async (thread: string) =>
  (await f.thread("main", thread)).messages.flatMap((message) => message.filter_hits);
const memoryHits = async (thread: string) =>
  (await hitsOf(thread))
    .filter((hit) => hit.rule === "spam-memory")
    .map(({ at: _at, ...hit }) => hit);

const longSubject = "Website design and redesign for your firm";
const waveBody = "We rebuild websites that convert. Book a call today.";

test("a manual report records a sample; automatic spam and an already-spam patch record none", async () => {
  await setMode("enforce");
  const reported = await deliver("spammer@wave.example", longSubject, waveBody);
  expect(await folderOf(reported.thread)).toBe("inbox");

  // A verdict refusal files in spam by itself and teaches nothing…
  const refused = await deliver("auto@auto.example", "You won a prize today", "Claim it now", {
    verdicts: { spam: "FAIL", ...verified },
  });
  expect(await folderOf(refused.thread)).toBe("spam");
  expect((await samples()).filter((sample) => sample.domain === "auto.example")).toEqual([]);

  // …and patching that already-spam thread to spam again is no manual report either.
  await move(refused.thread, "spam");
  expect((await samples()).filter((sample) => sample.domain === "auto.example")).toEqual([]);

  // The manual report on the first thread leaves exactly its fingerprint.
  await move(reported.thread, "spam");
  const wave = (await samples()).filter((sample) => sample.domain === "wave.example");
  expect(wave).toHaveLength(1);
  expect(wave[0]).toMatchObject({
    address: "spammer@wave.example",
    domain: "wave.example",
    subject: longSubject.toLowerCase(),
    hits: 0,
    last_hit_at: null,
  });
  expect(wave[0]?.body_hash).toMatch(/^[0-9a-f]{64}$/);
});

test("a duplicate delivery counts no second hit, and Not spam forgets what the report taught", async () => {
  await setMode("shadow");
  const first = await deliver("boss@undo.example", "Quarterly numbers for the board", "See below.");
  await move(first.thread, "spam");
  expect(await samplesAt("undo.example")).toHaveLength(1);

  const replay = mail({
    id: "undo-replay@example.net",
    from: "Boss <boss@undo.example>",
    subject: "Quarterly numbers for the board",
    text: "See below.",
  });
  await f.deliver("main", team.uuid, replay, { verdicts: verified });
  expect((await samplesAt("undo.example"))[0]).toMatchObject({ hits: 1 });
  const again = await f.deliver("main", team.uuid, replay + "\r\n", { verdicts: verified });
  expect(again.duplicate).toBe(true);
  expect((await samplesAt("undo.example"))[0]).toMatchObject({ hits: 1 });

  await move(first.thread, "trash");
  expect(await samplesAt("undo.example")).toHaveLength(1);
  await move(first.thread, "inbox");
  expect(await samplesAt("undo.example")).toEqual([]);
});

test("shadow records the hit and counts it on the sample, moving nothing", async () => {
  await setMode("shadow");
  const replay = await deliver(
    "other@wave.example",
    `Re: ${longSubject}`,
    "A completely different body.",
  );
  expect(replay.push).not.toBeNull();
  expect(await folderOf(replay.thread)).toBe("inbox");
  expect(await memoryHits(replay.thread)).toEqual([
    {
      rule: "spam-memory",
      mode: "shadow",
      action: "spam",
      reason: "same sender domain and subject as a message reported as spam",
    },
  ]);
  const wave = (await samples()).filter((sample) => sample.domain === "wave.example");
  expect(wave[0]).toMatchObject({ hits: 1 });
  expect(wave[0]?.last_hit_at).not.toBeNull();
});

test("enforce files a same-domain replay with the long subject in spam, learning nothing new", async () => {
  await setMode("enforce");
  const replay = await deliver(
    "yetanother@wave.example",
    longSubject.toUpperCase(),
    `${waveBody} Call now.`,
  );
  expect(replay.push).toBeNull();
  expect(await folderOf(replay.thread)).toBe("spam");
  expect(await memoryHits(replay.thread)).toEqual([
    {
      rule: "spam-memory",
      mode: "enforce",
      action: "spam",
      reason: "same sender domain and subject as a message reported as spam",
    },
  ]);
  // The enforced copy is not itself reported: still the one original sample, now hit twice.
  const wave = (await samples()).filter((sample) => sample.domain === "wave.example");
  expect(wave).toHaveLength(1);
  expect(wave[0]).toMatchObject({ address: "spammer@wave.example", hits: 2 });
});

test("a short generic subject from another address at the domain passes; from the same address it fires", async () => {
  await setMode("enforce");
  const reported = await deliver("short@short.example", "Hello", "A short greeting body.");
  await move(reported.thread, "spam");

  const neighbour = await deliver("other@short.example", "Hello", "Unrelated words entirely.");
  expect(await folderOf(neighbour.thread)).toBe("inbox");
  expect(await memoryHits(neighbour.thread)).toEqual([]);
  const short = (await samples()).filter((sample) => sample.domain === "short.example");
  expect(short[0]).toMatchObject({ hits: 0, last_hit_at: null });

  const sameAddress = await deliver("short@short.example", "Hello", "Unrelated words entirely.");
  expect(await folderOf(sameAddress.thread)).toBe("spam");
  expect(await memoryHits(sameAddress.thread)).toEqual([
    {
      rule: "spam-memory",
      mode: "enforce",
      action: "spam",
      reason: "same sender address and subject as a message reported as spam",
    },
  ]);
});

test("the same body from another address at the domain fires whatever the subject", async () => {
  await setMode("enforce");
  const reported = await deliver(
    "hash@body.example",
    "Hi",
    "SPECIAL   OFFER\n\nfor you today only",
  );
  await move(reported.thread, "spam");

  // Whitespace and case fold away before hashing, so this is the same text.
  const replay = await deliver(
    "clone@body.example",
    "Something else",
    "special offer for you today only",
  );
  expect(await folderOf(replay.thread)).toBe("spam");
  expect(await memoryHits(replay.thread)).toEqual([
    {
      rule: "spam-memory",
      mode: "enforce",
      action: "spam",
      reason: "same sender domain and body as a message reported as spam",
    },
  ]);
});

test("a trusted sender at the reported domain passes, and a references reply passes", async () => {
  await setMode("enforce");
  const reported = await deliver(
    "pest@trustmix.example",
    "Quarterly invoice attached for payment",
    "Please remit this week.",
  );
  await move(reported.thread, "spam");
  const trusted = await f.app("main", "POST", "/contacts/trust", {
    mailbox: team.uuid,
    address: "friend@trustmix.example",
    trusted: true,
  });
  expect(trusted.status, trusted.text).toBe(200);
  const fromTrusted = await deliver(
    "friend@trustmix.example",
    "Quarterly invoice attached for payment",
    "Different body, trusted sender.",
  );
  expect(await folderOf(fromTrusted.thread)).toBe("inbox");
  expect(await memoryHits(fromTrusted.thread)).toEqual([]);

  // A reply by references in a live thread is exempt even from the reported sender's twin:
  // seed the thread by import (never judged), then replay the template as its reply.
  const replyReported = await deliver(
    "reporter@reply.example",
    "Your appointment reminder inside",
    "Confirm at once please.",
  );
  await move(replyReported.thread, "spam");
  const seed = await deliver(
    "reporter@reply.example",
    "Your appointment reminder inside",
    "Confirm at once please.",
    { imported: true, verdicts: undefined },
  );
  expect(seed.thread).not.toBe(replyReported.thread);
  const reply = await deliver(
    "twin@reply.example",
    "Re: Your appointment reminder inside",
    "Confirm at once please.",
    {},
    [`In-Reply-To: <memory-${seq}@example.net>`, `References: <memory-${seq}@example.net>`],
  );
  expect(await folderOf(reply.thread)).toBe("inbox");
  expect(await memoryHits(reply.thread)).toEqual([]);
});

test("off judges nothing and counts nothing; deleting a sample stops later matches only", async () => {
  const reported = await deliver(
    "gone@delete.example",
    "Final notice about your account",
    "Act within one hour.",
  );
  await move(reported.thread, "spam");
  const sample = (await samples()).find((one) => one.domain === "delete.example");
  expect(sample).toBeDefined();

  await setMode("off");
  const offReplay = await deliver(
    "other@delete.example",
    "Final notice about your account",
    "Act within one hour.",
  );
  expect(await folderOf(offReplay.thread)).toBe("inbox");
  expect(await memoryHits(offReplay.thread)).toEqual([]);
  expect((await samples()).find((one) => one.id === sample?.id)).toMatchObject({ hits: 0 });

  await setMode("enforce");
  const enforced = await deliver(
    "other2@delete.example",
    "Final notice about your account",
    "Act within one hour.",
  );
  expect(await folderOf(enforced.thread)).toBe("spam");

  const removed = await f.app("main", "DELETE", `/spam-samples/${sample?.id}`);
  expect(removed.status, removed.text).toBe(204);
  expect((await samples()).find((one) => one.id === sample?.id)).toBeUndefined();
  const missing = await f.app("main", "DELETE", `/spam-samples/${sample?.id}`);
  expect(missing.status).toBe(404);
  for (const id of ["x", "0", "1e3", "99999999999999999999"]) {
    expect((await f.app("main", "DELETE", `/spam-samples/${id}`)).status, id).toBe(400);
  }

  // The copy already filed stays filed; the next replay arrives normally.
  expect(await folderOf(enforced.thread)).toBe("spam");
  const after = await deliver(
    "other3@delete.example",
    "Final notice about your account",
    "Act within one hour.",
  );
  expect(await folderOf(after.thread)).toBe("inbox");
  expect(await memoryHits(after.thread)).toEqual([]);
});

test("the same template from another domain passes; outbound and repair teach nothing; list and forget split get/send", async () => {
  await setMode("enforce");
  // The wave template replayed from a different domain matches nothing: the domain is half
  // of every match.
  const alien = await deliver("other@alien.example", longSubject, waveBody);
  expect(await folderOf(alien.thread)).toBe("inbox");
  expect(await memoryHits(alien.thread)).toEqual([]);

  // An outbound copy is never sampled, whatever it carries.
  await deliver("sender@outboundonly.example", "A brand new outbound template", "Only we sent.", {
    direction: "outbound",
  });
  expect((await samples()).filter((sample) => sample.domain === "outboundonly.example")).toEqual(
    [],
  );

  // A repair re-ingests the reported bytes in place and records nothing new.
  f.clock.advance(1000);
  const raw = mail({
    id: "repair-template@example.net",
    from: "S <fixer@repair.example>",
    subject: "Repair template subject here",
    text: "Repair me gently.",
  });
  const reported = await f.deliver("main", team.uuid, raw, { verdicts: verified });
  await move(reported.thread, "spam");
  const before = (await samples()).filter((sample) => sample.domain === "repair.example");
  expect(before).toHaveLength(1);
  await f.deliver("main", team.uuid, raw, { verdicts: verified, repair: reported.message });
  const repaired = (await samples()).filter((sample) => sample.domain === "repair.example");
  expect(repaired).toEqual(before);

  // The list is a read (inbox:get) and forgetting a sender decision (inbox:send), on the
  // project's own mount with API credentials.
  const permReported = await deliver(
    "perm@perm.example",
    "Permission template subject",
    "Body for permissions.",
  );
  await move(permReported.thread, "spam");
  const sample = (await samples()).find((one) => one.domain === "perm.example");
  expect(sample).toBeDefined();

  const reader = await f.apiUser("main", ["inbox:get"]);
  const listed = await f.project<Array<SpamSample>>(
    "main",
    "GET",
    "/api/inbox/spam-samples",
    undefined,
    reader,
  );
  expect(listed.status, listed.text).toBe(200);
  expect(listed.data.map((one) => one.id)).toContain(sample?.id ?? -1);
  const refusedDelete = await f.project(
    "main",
    "DELETE",
    `/api/inbox/spam-samples/${sample?.id}`,
    undefined,
    reader,
  );
  expect(refusedDelete.status).toBe(403);

  const senderOnly = await f.apiUser("main", ["inbox:send"]);
  const refusedList = await f.project(
    "main",
    "GET",
    "/api/inbox/spam-samples",
    undefined,
    senderOnly,
  );
  expect(refusedList.status).toBe(403);
  const removed = await f.project(
    "main",
    "DELETE",
    `/api/inbox/spam-samples/${sample?.id}`,
    undefined,
    senderOnly,
  );
  expect(removed.status, removed.text).toBe(204);
  expect((await samples()).find((one) => one.id === sample?.id)).toBeUndefined();
});

test("project migration 0049 reruns cleanly on a rewound database and keeps the samples", () => {
  const dir = mkdtempSync(join(tmpdir(), "spam-memory-migration-"));
  const db = openDatabase(dir);
  try {
    const clock = f.clock;
    runMigrations(db, dir, clock, productionMigrations.slice(0, 48));
    runMigrations(db, dir, clock, productionMigrations);
    db.run(
      `INSERT INTO inbox_spam_samples(address,domain,subject,body_hash,hits,created_at)
       VALUES('a@away.test','away.test','some subject','hash',3,'2026-01-01')`,
    );
    db.run("PRAGMA user_version = 48");
    runMigrations(db, dir, clock, productionMigrations);
    expect(db.query<{ user_version: bigint }, []>("PRAGMA user_version").get()?.user_version).toBe(
      49n,
    );
    expect(
      Number(db.query<{ hits: bigint }, []>("SELECT hits FROM inbox_spam_samples").get()?.hits),
    ).toBe(3);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
