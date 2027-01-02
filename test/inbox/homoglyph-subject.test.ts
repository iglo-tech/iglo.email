// #411: the production rule `homoglyph-subject` — a subject word mixing Latin letters with
// Cyrillic or Greek lookalikes, invisible format characters in the subject, or fullwidth /
// mathematical forms imitating ASCII, outside the trusted tier in the mailbox and no reply by
// references, files spam in enforce and only records a hit in shadow. Deliveries go through
// createDelivery with the production registry, so the defaults are the ones operators get.
// Verdict fixtures carry SPF and DKIM passes (no DMARC result) so the #408/#410 rules stay out
// and the brand rule (#406) sees no brand name in these subjects; only this rule can fire.
// Deceptive code points are spelled as escapes: a literal Cyrillic lookalike in this file would
// be indistinguishable from the Latin letter it imitates.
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
import { createInstanceSettings } from "@/settings/instance";
import { TestClock } from "@/test/server/fixture";

const address = "team@example.com";
const ana = "ana@sender.example";
const bob = "bob@sender.example";
// SPF and DKIM pass, DMARC produced no result: `unknown-unverified` sees a verified sender and
// the #410 rules pass, so only the homoglyph rule can fire.
const verified = { spf: "PASS", dkim: "PASS" };
// The production fixture (#411): Cyrillic letters imitating Latin ones — о, е, В, і, р, а.
const billing = "N\u043Etic\u0435: \u0412\u0456ll\u0456ng U\u0440d\u0430t\u0435\u2026";
const mixedReason = "subject mixes Latin letters with Cyrillic or Greek letters in one word";
const formatReason = "subject contains invisible formatting characters";
const lookalikeReason =
  "subject uses fullwidth or mathematical letters or digits that imitate ASCII";

let store: InboxStore,
  deliver: ReturnType<typeof createDelivery>,
  clock: TestClock,
  dir: string,
  db: ReturnType<typeof openDatabase>,
  mailbox: string,
  modes: Record<string, FilterMode>;
const encoded = (value: string) => "=?UTF-8?B?" + Buffer.from(value).toString("base64") + "?=";
const raw = (id: string, from: string, subject: string, headers = "", body = "Hello") =>
  Buffer.from(
    `From: ${from}\r\nTo: ${address}\r\nSubject: ${encoded(subject)}\r\nMessage-ID: <${id}>\r\n${headers}\r\n${body}`,
  );
const send = (
  id: string,
  from: string,
  subject: string,
  meta: Partial<DeliveryMeta> = {},
  headers = "",
  body = "Hello",
) => deliver(raw(id, from, subject, headers, body), { mailbox, ...meta });
const at = () => clock.now().toISOString();
const hit = (reason: string, mode: "shadow" | "enforce" = "enforce"): FilterHit => ({
  rule: "homoglyph-subject",
  mode,
  action: "spam",
  reason,
  at: at(),
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "inbox-homoglyph-subject-"));
  db = openDatabase(dir);
  clock = new TestClock();
  runMigrations(db, dir, clock, productionMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  modes = { "homoglyph-subject": "enforce" };
  // No rules override: the production registry, with modes read like the wired instances do.
  deliver = createDelivery(store, undefined, undefined, { modes: () => modes });
  mailbox = store.saveMailbox({ address }).uuid;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a fresh instance runs the rule in shadow, moving nothing, until enforced", async () => {
  const settingsDir = mkdtempSync(join(dir, "settings-"));
  const settingsDb = openDatabase(settingsDir);
  runMigrations(settingsDb, settingsDir, clock, instanceMigrations);
  const settings = createInstanceSettings(settingsDb, clock);
  try {
    expect(settings.read()["inbox.filter.rules"]).toEqual({});

    const wired = createDelivery(store, undefined, undefined, {
      modes: () => filterModesOf(settings.read()["inbox.filter.rules"]),
    });
    const shadowed = await wired(raw("fresh@sender.example", `Ana <${ana}>`, billing), {
      mailbox,
      verdicts: verified,
    });
    expect(shadowed.push).not.toBeNull();
    expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
    expect(store.message(shadowed.message)?.filter_hits).toEqual([hit(mixedReason, "shadow")]);

    // Switching the rule on takes effect at the next delivery, with no restart.
    settings.update((current) => ({
      ...current,
      "inbox.filter.rules": { "homoglyph-subject": "enforce" },
    }));
    const enforced = await wired(raw("fresh2@sender.example", `Ana <${ana}>`, billing), {
      mailbox,
      verdicts: verified,
    });
    expect(enforced.push).toBeNull();
    expect(store.thread(enforced.thread)?.folder).toBe("spam");
    expect(store.message(enforced.message)?.filter_hits).toEqual([hit(mixedReason)]);
  } finally {
    settings.close();
    settingsDb.close();
  }
});

test("the production billing fixture and a Latin-Greek mix file spam in enforce", async () => {
  const fixtures = [
    ["billing@sender.example", billing],
    // Greek alpha (U+03B1) inside a Latin word.
    ["greek@sender.example", "P\u03B1ypal receipt ready"],
  ] as const;
  for (const [id, subject] of fixtures) {
    const delivery = await send(id, `Ana <${ana}>`, subject, { verdicts: verified });
    expect(delivery.push, id).toBeNull();
    expect(store.thread(delivery.thread)?.folder, id).toBe("spam");
    expect(store.message(delivery.message)?.filter_hits, id).toEqual([hit(mixedReason)]);
  }
  expect(store.unread(0).unread).toBe(0);
});

test("legitimate multilingual subjects pass: pure scripts and separate words never mix", async () => {
  const subjects = [
    // Ukrainian, pure Cyrillic.
    "Ваш рахунок готовий до оплати",
    // Polish with diacritics: Latin script throughout.
    "Zażółć gęślą jaźń — faktura gotowa",
    // German with umlauts and ß: Latin script throughout.
    "Grüße aus München: Rechnung und Straße",
    // Pure Greek.
    "Ο λογαριασμός σας είναι έτοιμος",
    // Pure Arabic and pure Hebrew sit outside this rule's scope.
    "فاتورة جديدة جاهزة للدفع",
    "חשבונית חדשה מוכנה לתשלום",
    // Latin and Cyrillic in separate words of the subject: no word mixes scripts.
    "Invoice рахунок готовий",
    // Fullwidth punctuation (U+FF1A, U+FF01) is ordinary CJK punctuation, not a lookalike letter.
    "請求書\uFF1Aお支払いの期限\uFF01",
  ] as const;
  for (const [index, subject] of subjects.entries()) {
    const delivery = await send(`legit-${index}@sender.example`, `Ana <${ana}>`, subject, {
      verdicts: verified,
    });
    expect(delivery.push, subject).not.toBeNull();
    expect(store.thread(delivery.thread)?.folder, subject).toBe("inbox");
    expect(store.message(delivery.message)?.filter_hits, subject).toEqual([]);
  }
});

test("combining marks cannot split a word into single-script pieces", async () => {
  const fixtures = [
    // U+034F COMBINING GRAPHEME JOINER on both sides of a Cyrillic а in a Latin word.
    ["cgj@sender.example", "P\u034F\u0430\u034Fypal due"],
    // A variation selector (U+FE0F) inside the word.
    ["vs16@sender.example", "Invo\uFE0F\u0430ce due"],
    // Decomposed Cyrillic е + U+0301 in a Latin word.
    ["nfd-mixed@sender.example", "Caf\u0435\u0301 \u0442\u0435\u0441t ready"],
  ] as const;
  for (const [id, subject] of fixtures) {
    const delivery = await send(id, `Ana <${ana}>`, subject, { verdicts: verified });
    expect(delivery.push, id).toBeNull();
    expect(store.thread(delivery.thread)?.folder, id).toBe("spam");
    expect(store.message(delivery.message)?.filter_hits, id).toEqual([hit(mixedReason)]);
  }

  // Pure decomposed Latin passes, Polish included.
  for (const [index, subject] of [
    "Cafe\u0301 facture pre\u0302te",
    "Z\u0307o\u0301\u0142ty kot",
  ].entries()) {
    const delivery = await send(`nfd-pure-${index}@sender.example`, `Ana <${ana}>`, subject, {
      verdicts: verified,
    });
    expect(delivery.push, subject).not.toBeNull();
    expect(store.thread(delivery.thread)?.folder, subject).toBe("inbox");
    expect(store.message(delivery.message)?.filter_hits, subject).toEqual([]);
  }
});

test("every invisible format character fires, and the stored subject stays stripped", async () => {
  const points = [
    0x20_0b, 0x20_0c, 0x06_1c, 0x20_0e, 0x20_0f, 0x20_2a, 0x20_2b, 0x20_2c, 0x20_2d, 0x20_2e,
    0x20_60, 0x20_61, 0x20_62, 0x20_63, 0x20_64, 0x20_66, 0x20_67, 0x20_68, 0x20_69, 0xfe_ff,
    0x00_07, 0x00_85,
  ];
  for (const point of points) {
    const subject = `Invo${String.fromCodePoint(point)}ice due`;
    const delivery = await send(
      `fmt-${point.toString(16)}@sender.example`,
      `Ana <${ana}>`,
      subject,
      { verdicts: verified },
    );
    expect(delivery.push, point.toString(16)).toBeNull();
    expect(store.thread(delivery.thread)?.folder, point.toString(16)).toBe("spam");
    expect(store.message(delivery.message)?.filter_hits, point.toString(16)).toEqual([
      hit(formatReason),
    ]);
    if ([0x20_2e, 0x20_66, 0x06_1c, 0x00_07, 0x00_85].includes(point)) {
      // Bidi and control characters are judged on the parsed subject but never stored or shown.
      expect(store.message(delivery.message)?.subject).toBe("Invoice due");
    }
  }
});

test("stripped padding cannot push the shown words out of the judged window", async () => {
  // 2001 characters that plain() strips (or trims) ahead of the production fixture: the stored
  // subject is the fixture either way, and the mixed-script hit proves the rules still see it.
  const paddings = [
    ["bidi-pad@sender.example", "\u2066"],
    ["cc-pad@sender.example", "\u0007"],
    ["space-pad@sender.example", " "],
  ] as const;
  for (const [id, padding] of paddings) {
    const delivery = await send(id, `Ana <${ana}>`, padding.repeat(2001) + billing, {
      verdicts: verified,
    });
    expect(delivery.push, id).toBeNull();
    expect(store.thread(delivery.thread)?.folder, id).toBe("spam");
    expect(store.message(delivery.message)?.filter_hits, id).toEqual([hit(mixedReason)]);
    expect(store.message(delivery.message)?.subject, id).toBe(billing);
  }

  // Padding alone, with no homoglyph word behind it, still fires signal B on the padding itself.
  const padded = await send(
    "bidi-only-pad@sender.example",
    `Ana <${ana}>`,
    "\u2066".repeat(2001) + "Hello there",
    { verdicts: verified },
  );
  expect(store.thread(padded.thread)?.folder).toBe("spam");
  expect(store.message(padded.message)?.filter_hits).toEqual([hit(formatReason)]);
});

test("U+200D fires only next to a letter; emoji sequences joined by it pass", async () => {
  const deceptive = await send("zwj-letter@sender.example", `Ana <${ana}>`, "Invo\u200Dice due", {
    verdicts: verified,
  });
  expect(deceptive.push).toBeNull();
  expect(store.thread(deceptive.thread)?.folder).toBe("spam");
  expect(store.message(deceptive.message)?.filter_hits).toEqual([hit(formatReason)]);

  const afterLetter = await send(
    "zwj-after@sender.example",
    `Ana <${ana}>`,
    "Invoice\u200D\u{1F4C4} attached",
    { verdicts: verified },
  );
  expect(store.thread(afterLetter.thread)?.folder).toBe("spam");
  expect(store.message(afterLetter.message)?.filter_hits).toEqual([hit(formatReason)]);

  // Decomposed é (e + U+0301) before the joiner still counts as a letter next to it.
  const decomposed = await send(
    "zwj-decomposed@sender.example",
    `Ana <${ana}>`,
    "Cafe\u0301\u200D\u{1F525} tonight",
    { verdicts: verified },
  );
  expect(store.thread(decomposed.thread)?.folder).toBe("spam");
  expect(store.message(decomposed.message)?.filter_hits).toEqual([hit(formatReason)]);

  // Woman technologist, family, heart-on-fire and a skin-tone sequence: every joiner sits
  // between pictographs, never next to a letter.
  const emoji = [
    "\u{1F469}\u200D\u{1F4BB} Deploy finished",
    "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466} Family photos",
    "\u2764\uFE0F\u200D\u{1F525} Release notes",
    "\u{1F469}\u{1F3FD}\u200D\u{1F4BB} On call",
  ] as const;
  for (const [index, subject] of emoji.entries()) {
    const delivery = await send(`emoji-${index}@sender.example`, `Ana <${ana}>`, subject, {
      verdicts: verified,
    });
    expect(delivery.push, subject).not.toBeNull();
    expect(store.thread(delivery.thread)?.folder, subject).toBe("inbox");
    expect(store.message(delivery.message)?.filter_hits, subject).toEqual([]);
  }
});

test("fullwidth and mathematical lookalike letters and digits fire", async () => {
  const subjects = [
    // Fullwidth "Invoice" (U+FF29, U+FF4E, ...).
    "\uFF29\uFF4E\uFF56\uFF4F\uFF49\uFF43\uFF45 due",
    // Fullwidth digits.
    "Order \uFF11\uFF12\uFF13 confirmed",
    // Mathematical bold capital I (U+1D408) in an otherwise ASCII word.
    "\u{1D408}nvoice due",
    // Mathematical double-struck digits (U+1D7D9, U+1D7DA).
    "Order \u{1D7D9}\u{1D7DA} confirmed",
    // Mathematical italic small a (U+1D44E).
    "\u{1D44E}mount total due",
  ] as const;
  for (const [index, subject] of subjects.entries()) {
    const delivery = await send(`look-${index}@sender.example`, `Ana <${ana}>`, subject, {
      verdicts: verified,
    });
    expect(delivery.push, subject).toBeNull();
    expect(store.thread(delivery.thread)?.folder, subject).toBe("spam");
    expect(store.message(delivery.message)?.filter_hits, subject).toEqual([hit(lookalikeReason)]);
  }
});

test("only the subject is judged: a mixed display name and body pass", async () => {
  const delivery = await send(
    "namesake@sender.example",
    `${encoded("N\u043Etic\u0435 Billing")} <${ana}>`,
    "Hello there",
    { verdicts: verified },
    "Content-Type: text/plain; charset=utf-8\r\n",
    "\u0412\u0456ll\u0456ng\u200B \u0430t\u0435 \u0433\u043E\u0442\u043E\u0432\u0456",
  );
  expect(delivery.push).not.toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("inbox");
  expect(store.message(delivery.message)?.filter_hits).toEqual([]);
});

test("a trusted sender passes in enforce, a merely seen one is judged", async () => {
  store.setSenderTrust({ mailbox, address: "billing@invoice-center.example", trusted: true });
  const trusted = await send(
    "trusted@foreign.example",
    "Billing <billing@invoice-center.example>",
    billing,
    { verdicts: verified },
  );
  expect(trusted.push).not.toBeNull();
  expect(store.thread(trusted.thread)?.folder).toBe("inbox");
  expect(store.message(trusted.message)?.filter_hits).toEqual([]);

  // One ordinary letter makes this sender seen in this mailbox, never trusted.
  const seed = await send("seed@foreign.example", "Alerts <alerts@broker-login.example>", "Hello", {
    verdicts: verified,
  });
  expect(store.thread(seed.thread)?.folder).toBe("inbox");
  expect(store.senderTier(mailbox, "alerts@broker-login.example")).toBe("seen");
  const seen = await send("seen@foreign.example", "Alerts <alerts@broker-login.example>", billing, {
    verdicts: verified,
  });
  expect(seen.push).toBeNull();
  expect(store.thread(seen.thread)?.folder).toBe("spam");
  expect(store.message(seen.message)?.filter_hits).toEqual([hit(mixedReason)]);
});

test("a reply by references in an existing thread passes; the subject fallback does not exempt", async () => {
  // The seed arrives as an import, which is never judged, so the deceptive subject is already
  // threaded in the inbox when the live copies below are judged against it.
  const seed = await send("seed@sender.example", `Bob <${bob}>`, billing, {
    imported: true,
    verdicts: verified,
  });
  expect(store.thread(seed.thread)?.folder).toBe("inbox");

  const reply = await send(
    "reply@sender.example",
    `Ana <${ana}>`,
    `Re: ${billing}`,
    { verdicts: verified },
    "In-Reply-To: <seed@sender.example>\r\nReferences: <seed@sender.example>\r\n",
  );
  expect(reply.thread).toBe(seed.thread);
  expect(reply.push).not.toBeNull();
  expect(store.thread(reply.thread)?.folder).toBe("inbox");
  expect(store.message(reply.message)?.filter_hits).toEqual([]);

  const fallback = await send("fallback@sender.example", `Ana <${ana}>`, `Re: ${billing}`, {
    verdicts: verified,
  });
  expect(fallback.push).toBeNull();
  expect(store.thread(fallback.thread)?.folder).toBe("spam");
  expect(store.thread(seed.thread)?.folder).toBe("inbox");
  expect(store.message(fallback.message)?.filter_hits).toEqual([hit(mixedReason)]);
});

test("when the SES verdicts already file spam, the rule abstains and records no hit", async () => {
  const spammed = await send("spam@sender.example", `Ana <${ana}>`, billing, {
    verdicts: { spam: "FAIL", ...verified },
  });
  expect(spammed.push).toBeNull();
  expect(store.thread(spammed.thread)?.folder).toBe("spam");
  expect(store.message(spammed.message)?.filter_hits).toEqual([]);

  const quarantined = await send("quarantine@sender.example", `Ana <${ana}>`, billing, {
    verdicts: { spf: "PASS", dkim: "PASS", dmarc: "FAIL", policy: "quarantine" },
  });
  expect(quarantined.push).toBeNull();
  expect(store.thread(quarantined.thread)?.folder).toBe("spam");
  expect(store.message(quarantined.message)?.filter_hits).toEqual([]);
});

test("imports, outbound copies and repairs are never judged", async () => {
  const imported = await send("import@sender.example", `Ana <${ana}>`, billing, {
    imported: true,
    verdicts: verified,
  });
  expect(store.thread(imported.thread)?.folder).toBe("inbox");
  expect(store.message(imported.message)?.filter_hits).toEqual([]);

  const outbound = await send("outbound@sender.example", `Ana <${ana}>`, billing, {
    direction: "outbound",
    verdicts: verified,
  });
  expect(store.message(outbound.message)).toMatchObject({ status: "sent", filter_hits: [] });
  expect(store.thread(outbound.thread)?.folder).toBe("archive");

  // A repair re-ingests the same bytes; the folder and the recorded shadow hit stay as first seen.
  modes = {};
  const shadowed = await send("repair@sender.example", `Ana <${ana}>`, billing, {
    verdicts: verified,
  });
  expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
  expect(store.message(shadowed.message)?.filter_hits).toEqual([hit(mixedReason, "shadow")]);
  modes = { "homoglyph-subject": "enforce" };
  await send("repair@sender.example", `Ana <${ana}>`, billing, {
    verdicts: verified,
    repair: shadowed.message,
  });
  expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
  expect(store.message(shadowed.message)?.filter_hits).toEqual([hit(mixedReason, "shadow")]);
});
