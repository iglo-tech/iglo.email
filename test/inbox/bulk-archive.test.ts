// #409: the production rule `bulk-archive` — a List-Unsubscribe header in any form, or a
// Precedence of bulk/junk/list, from a sender outside the trusted tier in the mailbox and no
// reply by references, files in the archive with no push in enforce and only records a hit in
// shadow. X-Mailer alone never fires it. Deliveries go through createDelivery with the
// production registry, so the defaults are the ones operators get. Verdict fixtures carry SPF
// and DKIM passes so the #408/#410 rules stay out; plain subjects keep the brand, homoglyph and
// dangerous-attachment rules out, and no volume limits are wired, so only this rule can fire.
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
import { parseMime } from "@/inbox/mime";
import { InboxStore } from "@/inbox/store";
import { createInstanceSettings } from "@/settings/instance";
import { TestClock } from "@/test/server/fixture";

const address = "team@example.com";
const ana = "ana@sender.example";
const bob = "bob@sender.example";
// SPF and DKIM pass: `unknown-unverified` sees a verified sender and the #410 rules pass, so
// only the bulk rule can fire.
const verified = { spf: "PASS", dkim: "PASS" };
const unsubscribe = "List-Unsubscribe: <https://news.example.test/u>\r\n";
const luReason = "bulk mail (List-Unsubscribe) from a sender not trusted in this mailbox";
const precedenceReason = (value: string) =>
  `bulk mail (Precedence: ${value}) from a sender not trusted in this mailbox`;

let store: InboxStore,
  deliver: ReturnType<typeof createDelivery>,
  clock: TestClock,
  dir: string,
  db: ReturnType<typeof openDatabase>,
  mailbox: string,
  modes: Record<string, FilterMode>;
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
) => deliver(raw(id, from, subject, headers), { mailbox, verdicts: verified, ...meta });
const at = () => clock.now().toISOString();
const hit = (reason: string, mode: "shadow" | "enforce" = "enforce"): FilterHit => ({
  rule: "bulk-archive",
  mode,
  action: "archive-no-push",
  reason,
  at: at(),
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "inbox-bulk-archive-"));
  db = openDatabase(dir);
  clock = new TestClock();
  runMigrations(db, dir, clock, productionMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  modes = { "bulk-archive": "enforce" };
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
    const shadowed = await wired(
      raw("fresh@sender.example", `Ana <${ana}>`, "Weekly", unsubscribe),
      {
        mailbox,
        verdicts: verified,
      },
    );
    expect(shadowed.push).not.toBeNull();
    expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
    expect(store.message(shadowed.message)?.filter_hits).toEqual([hit(luReason, "shadow")]);

    // Switching the rule on takes effect at the next delivery, with no restart.
    settings.update((current) => ({
      ...current,
      "inbox.filter.rules": { "bulk-archive": "enforce" },
    }));
    const enforced = await wired(
      raw("fresh2@sender.example", `Ana <${ana}>`, "Weekly", unsubscribe),
      {
        mailbox,
        verdicts: verified,
      },
    );
    expect(enforced.push).toBeNull();
    expect(store.thread(enforced.thread)?.folder).toBe("archive");
    expect(store.message(enforced.message)?.filter_hits).toEqual([hit(luReason)]);
  } finally {
    settings.close();
    settingsDb.close();
  }
});

test("List-Unsubscribe in any form archives without push in enforce, never in spam", async () => {
  const forms = [
    ["https@sender.example", "List-Unsubscribe: <https://news.example.test/u>\r\n"],
    ["mailto@sender.example", "List-Unsubscribe: <mailto:list@news.example.test>\r\n"],
    [
      "both@sender.example",
      "List-Unsubscribe: <https://news.example.test/u>, <mailto:list@news.example.test>\r\n",
    ],
    ["upper@sender.example", "LIST-UNSUBSCRIBE: <https://news.example.test/u>\r\n"],
    [
      "folded@sender.example",
      "List-Unsubscribe: <https://news.example.test/u>,\r\n\t<mailto:list@news.example.test>\r\n",
    ],
    // Both signals at once still record one hit, under the List-Unsubscribe reason.
    [
      "both-signals@sender.example",
      "List-Unsubscribe: <https://news.example.test/u>\r\nPrecedence: bulk\r\n",
    ],
    // A List-Unsubscribe fires whatever Precedence says; only its absence judges Precedence.
    [
      "normal-prec@sender.example",
      "List-Unsubscribe: <https://news.example.test/u>\r\nPrecedence: normal\r\n",
    ],
  ] as const;
  for (const [id, headers] of forms) {
    const delivery = await send(id, `Ana <${ana}>`, "Weekly", {}, headers);
    expect(delivery.push, id).toBeNull();
    expect(store.thread(delivery.thread)?.folder, id).toBe("archive");
    expect(store.message(delivery.message)?.filter_hits, id).toEqual([hit(luReason)]);
  }
  expect(store.unread(0).unread).toBe(0);
});

test("Precedence bulk, junk and list fire case-insensitively; normal, absent and X-Mailer alone pass", async () => {
  const firing = [
    ["prec-bulk@sender.example", "bulk"],
    ["prec-Bulk@sender.example", "Bulk"],
    ["prec-BULK@sender.example", "BULK"],
    ["prec-junk@sender.example", "junk"],
    ["prec-List@sender.example", "List"],
  ] as const;
  for (const [id, value] of firing) {
    const delivery = await send(id, `Ana <${ana}>`, "Weekly", {}, `Precedence: ${value}\r\n`);
    expect(delivery.push, id).toBeNull();
    expect(store.thread(delivery.thread)?.folder, id).toBe("archive");
    expect(store.message(delivery.message)?.filter_hits, id).toEqual([
      hit(precedenceReason(value.toLowerCase())),
    ]);
  }

  const passing = [
    ["prec-normal@sender.example", "Precedence: normal\r\n"],
    ["prec-absent@sender.example", ""],
    // A familiar bulk X-Mailer is captured for identity only and fires nothing by itself.
    ["mailer@sender.example", "X-Mailer: Mailchimp 1.0\r\n"],
    ["mailer2@sender.example", "X-Mailer: SendGrid\r\nPrecedence: normal\r\n"],
    // List-Unsubscribe-Post is a different header; without List-Unsubscribe it signals nothing.
    ["post-only@sender.example", "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n"],
  ] as const;
  for (const [id, headers] of passing) {
    const delivery = await send(id, `Ana <${ana}>`, "Weekly", {}, headers);
    expect(delivery.push, id).not.toBeNull();
    expect(store.thread(delivery.thread)?.folder, id).toBe("inbox");
    expect(store.message(delivery.message)?.filter_hits, id).toEqual([]);
  }
});

test("a trusted sender passes in enforce, a merely seen one is judged", async () => {
  store.setSenderTrust({ mailbox, address: "news@trusted.example", trusted: true });
  const trusted = await send(
    "trusted@foreign.example",
    "News <news@trusted.example>",
    "Weekly",
    {},
    unsubscribe,
  );
  expect(trusted.push).not.toBeNull();
  expect(store.thread(trusted.thread)?.folder).toBe("inbox");
  expect(store.message(trusted.message)?.filter_hits).toEqual([]);

  // One ordinary letter makes this sender seen in this mailbox, never trusted.
  const seed = await send("seed@foreign.example", "Alerts <alerts@broker.example>", "Hello");
  expect(store.thread(seed.thread)?.folder).toBe("inbox");
  expect(store.senderTier(mailbox, "alerts@broker.example")).toBe("seen");
  const seen = await send(
    "seen@foreign.example",
    "Alerts <alerts@broker.example>",
    "Weekly",
    {},
    unsubscribe,
  );
  expect(seen.push).toBeNull();
  expect(store.thread(seen.thread)?.folder).toBe("archive");
  expect(store.message(seen.message)?.filter_hits).toEqual([hit(luReason)]);
});

test("a reply by references in an existing thread passes; the subject fallback does not exempt", async () => {
  // The seed arrives as an import, which is never judged, so it is already threaded in the
  // inbox when the live copies below are judged against it.
  const seed = await send("seed@sender.example", `Bob <${bob}>`, "Hello", { imported: true });
  expect(store.thread(seed.thread)?.folder).toBe("inbox");

  const reply = await send(
    "reply@sender.example",
    `Ana <${ana}>`,
    "Re: Hello",
    {},
    `In-Reply-To: <seed@sender.example>\r\nReferences: <seed@sender.example>\r\n${unsubscribe}`,
  );
  expect(reply.thread).toBe(seed.thread);
  expect(reply.push).not.toBeNull();
  expect(store.thread(reply.thread)?.folder).toBe("inbox");
  expect(store.message(reply.message)?.filter_hits).toEqual([]);

  const fallback = await send(
    "fallback@sender.example",
    `Ana <${ana}>`,
    "Re: Hello",
    {},
    unsubscribe,
  );
  // The fallback does not exempt the rule: the hit is recorded and the push held. The copy
  // still joins the seed thread by subject, and joining takes the most visible folder
  // (section 3.1), so the thread itself stays in the inbox (#401 semantics).
  expect(fallback.push).toBeNull();
  expect(fallback.thread).toBe(seed.thread);
  expect(store.thread(seed.thread)?.folder).toBe("inbox");
  expect(store.message(fallback.message)?.filter_hits).toEqual([hit(luReason)]);
});

test("when the SES verdicts already file spam, the rule abstains and records no hit", async () => {
  const spammed = await send(
    "spam@sender.example",
    `Ana <${ana}>`,
    "Weekly",
    {
      verdicts: { spam: "FAIL", ...verified },
    },
    unsubscribe,
  );
  expect(spammed.push).toBeNull();
  expect(store.thread(spammed.thread)?.folder).toBe("spam");
  expect(store.message(spammed.message)?.filter_hits).toEqual([]);

  const quarantined = await send(
    "quarantine@sender.example",
    `Ana <${ana}>`,
    "Weekly",
    {
      verdicts: { spf: "PASS", dkim: "PASS", dmarc: "FAIL", policy: "quarantine" },
    },
    unsubscribe,
  );
  expect(quarantined.push).toBeNull();
  expect(store.thread(quarantined.thread)?.folder).toBe("spam");
  expect(store.message(quarantined.message)?.filter_hits).toEqual([]);
});

test("imports, outbound copies and repairs are never judged", async () => {
  const imported = await send(
    "import@sender.example",
    `Ana <${ana}>`,
    "Weekly",
    {
      imported: true,
    },
    unsubscribe,
  );
  expect(store.thread(imported.thread)?.folder).toBe("inbox");
  expect(store.message(imported.message)?.filter_hits).toEqual([]);

  const outbound = await send(
    "outbound@sender.example",
    `Ana <${ana}>`,
    "Weekly",
    {
      direction: "outbound",
    },
    unsubscribe,
  );
  expect(store.message(outbound.message)).toMatchObject({ status: "sent", filter_hits: [] });
  expect(store.thread(outbound.thread)?.folder).toBe("archive");

  // A repair re-ingests the same bytes; the folder and the recorded shadow hit stay as first seen.
  modes = {};
  const shadowed = await send("repair@sender.example", `Ana <${ana}>`, "Weekly", {}, unsubscribe);
  expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
  expect(store.message(shadowed.message)?.filter_hits).toEqual([hit(luReason, "shadow")]);
  modes = { "bulk-archive": "enforce" };
  await send(
    "repair@sender.example",
    `Ana <${ana}>`,
    "Weekly",
    {
      repair: shadowed.message,
    },
    unsubscribe,
  );
  expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
  expect(store.message(shadowed.message)?.filter_hits).toEqual([hit(luReason, "shadow")]);
});

test("the parser captures the bulk headers bounded, and a huge header is only cut", async () => {
  const mail = await parseMime(
    raw(
      "captured@sender.example",
      `Ana <${ana}>`,
      "Weekly",
      "List-Unsubscribe: <https://example.test/u>, <mailto:u@example.test>\r\n" +
        "Precedence: Bulk\r\n" +
        "X-Mailer: Mailchimp 1.0\r\n" +
        "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
    ),
  );
  expect(mail.failed).toBe(false);
  expect(mail.listUnsubscribe).toBe("<https://example.test/u>, <mailto:u@example.test>");
  expect(mail.precedence).toBe("bulk");
  expect(mail.xMailer).toBe("Mailchimp 1.0");

  const plainMail = await parseMime(raw("plain@sender.example", `Ana <${ana}>`, "Weekly"));
  expect(plainMail.listUnsubscribe).toBe("");
  expect(plainMail.precedence).toBe("");
  expect(plainMail.xMailer).toBe("");

  const huge = await parseMime(
    raw(
      "huge@sender.example",
      `Ana <${ana}>`,
      "Weekly",
      "List-Unsubscribe: <https://example.test/" +
        "a".repeat(100_000) +
        ">\r\n" +
        "Precedence: " +
        "B".repeat(5000) +
        "\r\n" +
        "X-Mailer: " +
        "x".repeat(5000) +
        "\r\n",
    ),
  );
  expect(huge.failed).toBe(false);
  expect(huge.listUnsubscribe).toHaveLength(998);
  expect(huge.listUnsubscribe?.startsWith("<https://example.test/")).toBe(true);
  expect(huge.precedence).toHaveLength(256);
  expect(huge.xMailer).toHaveLength(512);
});
