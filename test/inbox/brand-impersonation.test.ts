// #406: the production rule `brand-impersonation` — a sender display name or subject naming a
// watched brand as a word, from a domain that is not the brand's (or a subdomain of it), without
// a DMARC pass, outside the trusted tier in the mailbox and no reply by references, files spam in
// enforce and only records a hit in shadow. Deliveries go through createDelivery with the
// production registry, so the defaults are the ones operators get. Verdict fixtures carry SPF and
// DKIM passes (no DMARC result) so the #408/#410 rules stay out and only this rule can fire.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { runMigrations, instanceMigrations, productionMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import type { DeliveryMeta } from "@/inbox/deliver";
import { filterBrandsOf } from "@/inbox/brands";
import type { FilterBrand } from "@/inbox/brands";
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
// the #410 rules pass, while the brand rule's "no DMARC pass" still holds.
const noDmarcPass = { spf: "PASS", dkim: "PASS" };
const reason = (brand: string) =>
  `sender claims to be ${brand} from outside its domains without a DMARC pass`;

let store: InboxStore,
  deliver: ReturnType<typeof createDelivery>,
  clock: TestClock,
  dir: string,
  db: ReturnType<typeof openDatabase>,
  mailbox: string,
  modes: Record<string, FilterMode>,
  brands: ReadonlyArray<FilterBrand> | undefined;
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
) => deliver(raw(id, from, subject, headers), { mailbox, ...meta });
const at = () => clock.now().toISOString();
const hit = (brand: string, mode: "shadow" | "enforce" = "enforce"): FilterHit => ({
  rule: "brand-impersonation",
  mode,
  action: "spam",
  reason: reason(brand),
  at: at(),
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "inbox-brand-impersonation-"));
  db = openDatabase(dir);
  clock = new TestClock();
  runMigrations(db, dir, clock, productionMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  modes = { "brand-impersonation": "enforce" };
  brands = undefined;
  // No rules override: the production registry, with modes and brands read like the wired
  // instances do (an unwired brand source falls back to the seed list in the rule).
  deliver = createDelivery(store, undefined, undefined, {
    modes: () => modes,
    brands: () => brands,
  });
  mailbox = store.saveMailbox({ address }).uuid;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a fresh instance seeds the brand list and runs the rule in shadow, moving nothing", async () => {
  const settingsDir = mkdtempSync(join(dir, "settings-"));
  const settingsDb = openDatabase(settingsDir);
  runMigrations(settingsDb, settingsDir, clock, instanceMigrations);
  const settings = createInstanceSettings(settingsDb, clock);
  try {
    expect(settings.read()["inbox.filter.rules"]).toEqual({});
    const seeded = settings.read()["inbox.filter.brands"] as Array<FilterBrand>;
    expect(seeded.map((brand) => brand.name)).toEqual([
      "Microsoft",
      "Google",
      "Zoho",
      "cPanel",
      "Interactive Brokers",
      "Amazon",
      "PayPal",
      "Apple",
    ]);
    expect(seeded.find((brand) => brand.name === "Google")?.domains).toEqual(["google.com"]);
    expect(seeded.find((brand) => brand.name === "cPanel")?.domains).toEqual(["cpanel.net"]);

    const wired = createDelivery(store, undefined, undefined, {
      modes: () => filterModesOf(settings.read()["inbox.filter.rules"]),
      brands: () => filterBrandsOf(settings.read()["inbox.filter.brands"]),
    });
    const shadowed = await wired(
      raw("fresh@foreign.example", "cPanel/Webmail Admin <admin@hosting-secure.example>", "Quota"),
      { mailbox, verdicts: noDmarcPass },
    );
    expect(shadowed.push).not.toBeNull();
    expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
    expect(store.message(shadowed.message)?.filter_hits).toEqual([hit("cPanel", "shadow")]);

    // Switching the rule on takes effect at the next delivery, with no restart.
    settings.update((current) => ({
      ...current,
      "inbox.filter.rules": { "brand-impersonation": "enforce" },
    }));
    const enforced = await wired(
      raw("fresh2@foreign.example", "cPanel/Webmail Admin <admin@hosting-secure.example>", "Quota"),
      { mailbox, verdicts: noDmarcPass },
    );
    expect(enforced.push).toBeNull();
    expect(store.thread(enforced.thread)?.folder).toBe("spam");
    expect(store.message(enforced.message)?.filter_hits).toEqual([hit("cPanel")]);
  } finally {
    settings.close();
    settingsDb.close();
  }
});

test("the production impersonations file spam in enforce, one isolated copy each", async () => {
  // Anonymized, synthetic versions of the production fixtures behind #406.
  const fixtures = [
    [
      "cpanel@foreign.example",
      "cPanel/Webmail Admin <admin@hosting-secure.example>",
      "Action required: mailbox quota",
      "cPanel",
    ],
    [
      "zoho@foreign.example",
      "Zoho Billing <billing@zoho-billing.example>",
      "Your invoice is ready",
      "Zoho",
    ],
    [
      "ib@foreign.example",
      "Interactive Brokers <alerts@broker-login.example>",
      "Trade confirmation",
      "Interactive Brokers",
    ],
    [
      "ms@foreign.example",
      "Microsoft <billing@invoice-center.example>",
      "Your Microsoft invoice",
      "Microsoft",
    ],
    ["lookalike@foreign.example", "Apple <support@notapple.com>", "Your receipt", "Apple"],
    [
      "suffix@foreign.example",
      "PayPal <service@paypal.com.evil.example>",
      "Payment received",
      "PayPal",
    ],
  ] as const;
  for (const [id, from, subject, brand] of fixtures) {
    const delivery = await send(id, from, subject, { verdicts: noDmarcPass });
    expect(delivery.push, id).toBeNull();
    expect(store.thread(delivery.thread)?.folder, id).toBe("spam");
    expect(store.message(delivery.message)?.filter_hits, id).toEqual([hit(brand)]);
  }
  expect(store.unread(0).unread).toBe(0);
  expect(store.threads({ view: "spam" }).threads).toHaveLength(fixtures.length);

  // A replay is the same isolated copy, not a second hit.
  const [firstId, firstFrom, firstSubject] = fixtures[0]!;
  const again = await send(firstId, firstFrom, firstSubject, { verdicts: noDmarcPass });
  expect(again).toMatchObject({ duplicate: true });
  expect(again.push).toBeNull();
  expect(store.threads({ view: "spam" }).threads).toHaveLength(fixtures.length);
});

test("a brand named only in the subject fires, case-insensitively", async () => {
  const delivery = await send("subject@sender.example", `Ana <${ana}>`, "your PAYPAL receipt", {
    verdicts: noDmarcPass,
  });
  expect(delivery.push).toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("spam");
  expect(store.message(delivery.message)?.filter_hits).toEqual([hit("PayPal")]);
});

test("mail from one brand's domain claiming another brand still fires for the other", async () => {
  const delivery = await send("cross@google.example", "Microsoft <billing@google.com>", "Invoice", {
    verdicts: noDmarcPass,
  });
  expect(delivery.push).toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("spam");
  expect(store.message(delivery.message)?.filter_hits).toEqual([hit("Microsoft")]);
});

test("legitimate brand mail passes: brand domains, their subdomains, and a DMARC pass", async () => {
  const payment = await send(
    "google@google.example",
    "Google Payments <payments@google.com>",
    "Your Google payment receipt",
    { verdicts: { ...noDmarcPass, dmarc: "PASS" } },
  );
  expect(payment.push).not.toBeNull();
  expect(store.thread(payment.thread)?.folder).toBe("inbox");
  expect(store.message(payment.message)?.filter_hits).toEqual([]);

  // The domain alone exempts, with no DMARC result at all: accounts.google.com is google.com.
  const account = await send(
    "accounts@google.example",
    "Google <no-reply@accounts.google.com>",
    "Google security alert",
    { verdicts: noDmarcPass },
  );
  expect(store.thread(account.thread)?.folder).toBe("inbox");
  expect(store.message(account.message)?.filter_hits).toEqual([]);

  const order = await send(
    "amazon@amazon.example",
    "Amazon <auto-confirm@amazon.com>",
    "Your Amazon order",
    { verdicts: noDmarcPass },
  );
  expect(store.thread(order.thread)?.folder).toBe("inbox");
  expect(store.message(order.message)?.filter_hits).toEqual([]);

  // A DMARC pass exempts even a foreign domain borrowing the name.
  const forwarded = await send(
    "forwarded@foreign.example",
    "PayPal <service@paypa1-secure.example>",
    "Payment received",
    { verdicts: { ...noDmarcPass, dmarc: "PASS" } },
  );
  expect(store.thread(forwarded.thread)?.folder).toBe("inbox");
  expect(store.message(forwarded.message)?.filter_hits).toEqual([]);
});

test("a brand name inside another word never fires", async () => {
  for (const [id, subject] of [
    ["pineapple@sender.example", "Fresh pineapple recipes"],
    ["apples@sender.example", "Apples for the office"],
    ["paypalz@sender.example", "PayPalz deals this week"],
  ] as const) {
    const delivery = await send(id, `Ana <${ana}>`, subject, { verdicts: noDmarcPass });
    expect(delivery.push, id).not.toBeNull();
    expect(store.thread(delivery.thread)?.folder, id).toBe("inbox");
    expect(store.message(delivery.message)?.filter_hits, id).toEqual([]);
  }
});

test("a trusted sender passes in enforce, a merely seen one is judged", async () => {
  store.setSenderTrust({ mailbox, address: "billing@invoice-center.example", trusted: true });
  const trusted = await send(
    "trusted@foreign.example",
    "Microsoft <billing@invoice-center.example>",
    "Your Microsoft invoice",
    { verdicts: noDmarcPass },
  );
  expect(trusted.push).not.toBeNull();
  expect(store.thread(trusted.thread)?.folder).toBe("inbox");
  expect(store.message(trusted.message)?.filter_hits).toEqual([]);

  // One ordinary letter makes this sender seen in this mailbox, never trusted.
  const seed = await send(
    "seed@foreign.example",
    "billing@broker-login.example <alerts@broker-login.example>",
    "Hello",
    { verdicts: noDmarcPass },
  );
  expect(store.thread(seed.thread)?.folder).toBe("inbox");
  expect(store.senderTier(mailbox, "alerts@broker-login.example")).toBe("seen");
  const seen = await send(
    "seen@foreign.example",
    "Interactive Brokers <alerts@broker-login.example>",
    "Trade confirmation",
    { verdicts: noDmarcPass },
  );
  expect(seen.push).toBeNull();
  expect(store.thread(seen.thread)?.folder).toBe("spam");
  expect(store.message(seen.message)?.filter_hits).toEqual([hit("Interactive Brokers")]);
});

test("a reply by references in an existing thread passes; the subject fallback does not exempt", async () => {
  const seed = await send("seed@sender.example", `Bob <${bob}>`, "Project kickoff");
  expect(store.senderTier(mailbox, ana)).toBe("unknown");

  const reply = await send(
    "reply@sender.example",
    "PayPal <service@paypa1-secure.example>",
    "Re: Project kickoff",
    { verdicts: noDmarcPass },
    "In-Reply-To: <seed@sender.example>\r\nReferences: <seed@sender.example>\r\n",
  );
  expect(reply.thread).toBe(seed.thread);
  expect(reply.push).not.toBeNull();
  expect(store.thread(reply.thread)?.folder).toBe("inbox");
  expect(store.message(reply.message)?.filter_hits).toEqual([]);

  const fallback = await send(
    "fallback@sender.example",
    "PayPal <service@paypa1-secure.example>",
    "Re: Project kickoff",
    {
      verdicts: noDmarcPass,
    },
  );
  expect(fallback.push).toBeNull();
  expect(store.thread(fallback.thread)?.folder).toBe("spam");
  expect(store.thread(seed.thread)?.folder).toBe("inbox");
  expect(store.message(fallback.message)?.filter_hits).toEqual([hit("PayPal")]);
});

test("when the SES verdicts already file spam, the rule abstains and records no hit", async () => {
  const spammed = await send(
    "spam@foreign.example",
    "PayPal <service@paypa1-secure.example>",
    "Payment received",
    { verdicts: { spam: "FAIL", ...noDmarcPass } },
  );
  expect(spammed.push).toBeNull();
  expect(store.thread(spammed.thread)?.folder).toBe("spam");
  expect(store.message(spammed.message)?.filter_hits).toEqual([]);

  const quarantined = await send(
    "quarantine@foreign.example",
    "Microsoft <billing@invoice-center.example>",
    "Your Microsoft invoice",
    { verdicts: { spf: "PASS", dmarc: "FAIL", policy: "quarantine" } },
  );
  expect(quarantined.push).toBeNull();
  expect(store.thread(quarantined.thread)?.folder).toBe("spam");
  expect(store.message(quarantined.message)?.filter_hits).toEqual([]);
});

test("imports and outbound copies are never judged", async () => {
  const imported = await send(
    "import@foreign.example",
    "Microsoft <billing@invoice-center.example>",
    "Your Microsoft invoice",
    {
      imported: true,
      verdicts: noDmarcPass,
    },
  );
  expect(store.thread(imported.thread)?.folder).toBe("inbox");
  expect(store.message(imported.message)?.filter_hits).toEqual([]);

  const outbound = await send(
    "outbound@foreign.example",
    "Microsoft <billing@invoice-center.example>",
    "Your Microsoft invoice",
    { direction: "outbound", verdicts: noDmarcPass },
  );
  expect(store.message(outbound.message)).toMatchObject({ status: "sent", filter_hits: [] });
  expect(store.thread(outbound.thread)?.folder).toBe("archive");
});

test("the watched list is the operator's: a replaced list watches its own brands only", async () => {
  brands = [{ name: "Example Bank", domains: ["example-bank.test"] }];

  const fake = await send(
    "bank@foreign.example",
    "Example Bank <alerts@bank-secure.example>",
    "Statement ready",
    { verdicts: noDmarcPass },
  );
  expect(fake.push).toBeNull();
  expect(store.thread(fake.thread)?.folder).toBe("spam");
  expect(store.message(fake.message)?.filter_hits).toEqual([hit("Example Bank")]);

  // Microsoft is no longer watched once the list is replaced.
  const unwatched = await send(
    "ms@foreign.example",
    "Microsoft <billing@invoice-center.example>",
    "Your Microsoft invoice",
    { verdicts: noDmarcPass },
  );
  expect(store.thread(unwatched.thread)?.folder).toBe("inbox");
  expect(store.message(unwatched.message)?.filter_hits).toEqual([]);

  // A subdomain of the brand's own domain is the brand's.
  const genuine = await send(
    "genuine@bank.example",
    "Example Bank <alerts@secure.example-bank.test>",
    "Statement ready",
    { verdicts: noDmarcPass },
  );
  expect(store.thread(genuine.thread)?.folder).toBe("inbox");
  expect(store.message(genuine.message)?.filter_hits).toEqual([]);

  // An empty list watches nothing at all.
  brands = [];
  const disabled = await send(
    "off@foreign.example",
    "Example Bank <alerts@bank-secure.example>",
    "Statement ready",
    { verdicts: noDmarcPass },
  );
  expect(store.thread(disabled.thread)?.folder).toBe("inbox");
  expect(store.message(disabled.message)?.filter_hits).toEqual([]);
});
