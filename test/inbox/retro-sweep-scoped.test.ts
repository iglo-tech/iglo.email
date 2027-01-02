// #405 in shared mode: the sweep sees only the mount's visible copies — a project preview
// never lists, and its apply never moves, another project's mail. A mixed conversation moves
// only its matching messages (the scoped patch's explicit-messages path) and keeps the
// legitimate rest in place; preview needs inbox:get, apply inbox:send, like the legacy mounts.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import { scopedWriteRoutes } from "@/inbox/scoped-write-api";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import type { RetroSweepPreview, RetroSweepResult } from "@/inbox/types";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import { domainRevision, domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { mail } from "@/test/inbox/mail";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { HttpError } from "@/server/response";

let dir: string,
  db: ReturnType<typeof openDatabase>,
  store: InboxStore,
  clock: TestClock,
  mailbox: string,
  owner: ScopedInboxReads,
  alpha: ScopedInboxReads,
  beta: ScopedInboxReads,
  alphaId: string,
  betaId: string;
const sales = "sales@alpha.test";
const other = "other@beta.test";
const brandVerdicts = { spf: "PASS", dmarc: "FAIL" };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "retro-sweep-scoped-"));
  db = openDatabase(dir, "instance.db");
  clock = new TestClock();
  runMigrations(db, dir, clock, instanceMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  mailbox = store.saveMailbox({
    address: "private@unmapped.test",
    aliases: [
      { address: sales, display_name: "Sales" },
      { address: other, display_name: "Other" },
    ],
  }).uuid;
  const registry = createRegistry(db, clock);
  for (const slug of ["alpha", "beta"]) {
    registry.add({ slug, name: slug, hostname: slug + ".test" });
  }
  registry.close();
  const [first, second] = domainSnapshot(db).projects;
  updateDomains(db, domainRevision(db), [
    { domain: "alpha.test", project_id: must(first, "alpha").id },
    { domain: "beta.test", project_id: must(second, "beta").id },
  ]);
  alphaId = must(first, "alpha").id;
  betaId = must(second, "beta").id;
  owner = new ScopedInboxReads(db, { kind: "owner" });
  alpha = new ScopedInboxReads(db, { kind: "project", id: alphaId });
  beta = new ScopedInboxReads(db, { kind: "project", id: betaId });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
interface MailFields {
  id?: string;
  from?: string;
  subject?: string;
  headers?: Array<string> | undefined;
  text?: string;
}

async function receive(
  fields: MailFields,
  recipient: string,
  verdicts: Record<string, string> = brandVerdicts,
) {
  seq += 1;
  clock.advance(1000);
  const raw = Buffer.from(
    mail({
      id: fields.id ?? `sweep-scoped-${seq}@example.org`,
      from: fields.from ?? "Ana <ana@example.net>",
      to: "list@example.org",
      subject: fields.subject ?? "Question",
      headers: fields.headers ?? [],
      text: fields.text ?? "Hi there",
    }),
  );
  const deliver = createDelivery(store, undefined, undefined, {
    modes: () => ({
      "unknown-unverified": "off",
      "dmarc-fail-unknown": "off",
      "spf-dkim-both-fail": "off",
      "brand-impersonation": "off",
      "homoglyph-subject": "off",
      "dangerous-attachment": "off",
      "volume-address": "off",
      "volume-domain": "off",
      "bulk-archive": "off",
      "spam-memory": "off",
    }),
  });
  return deliver(raw, {
    mailbox,
    verdicts,
    evidence: {
      state: "complete",
      origin: "fixture",
      reason: "synthetic",
      source: `sweep-scoped-${seq}`,
      digest: Bun.SHA256.hash(raw, "hex"),
      matches: [{ recipient }],
    },
  });
}

/** A brand impersonation delivered to one project's address. */
function brandSpam(tag: string, recipient: string) {
  return receive(
    {
      id: `scoped-brand-${tag}@example.net`,
      from: `PayPal Security <alert@${tag}.evil.example>`,
      subject: `Your ${tag} account is limited`,
    },
    recipient,
  );
}

function routes() {
  return scopedWriteRoutes({ store, assertWritable() {}, canChange: () => true });
}

function route(method: string, path: string) {
  return must(
    routes().find((one) => one.method === method && one.path === path),
    `${method} ${path}`,
  );
}

async function callRoute(
  method: string,
  path: string,
  reads: ScopedInboxReads,
  scope: { kind: "owner" } | { kind: "project"; id: string },
  body: Record<string, unknown>,
) {
  const found = route(method, path);
  const answer = await found.handler({
    query: new URLSearchParams(`revision=${reads.revision()}`),
    scope,
    revision: reads.revision(),
    reads,
    revalidate() {},
    json: async () => new Map(Object.entries(body)),
  });
  return { permission: found.permission, answer };
}

test("routes carry the preview/apply permissions of the legacy mounts", () => {
  expect(route("POST", "/retro-sweep/preview").permission).toBe("inbox:get");
  expect(route("POST", "/retro-sweep/apply").permission).toBe("inbox:send");
});

test("a project preview sees only its own hits; apply moves only the matching messages of a mixed thread", async () => {
  const spammy = await brandSpam("alpha", sales);
  const legitReply = await receive(
    {
      id: "scoped-legit-reply@example.net",
      from: "Bea <bea@example.org>",
      subject: "Re: Your alpha account is limited",
      headers: [
        "In-Reply-To: <scoped-brand-alpha@example.net>",
        "References: <scoped-brand-alpha@example.net>",
      ],
    },
    sales,
    { spf: "PASS", dkim: "PASS", dmarc: "PASS" },
  );
  expect(legitReply.thread).toBe(spammy.thread);
  const betaSpam = await brandSpam("beta", other);

  const alphaScope = { kind: "project", id: alphaId } as const;
  const seen = await callRoute("POST", "/retro-sweep/preview", alpha, alphaScope, {
    rules: ["brand-impersonation"],
  });
  const previewed = await readJson<{ data: RetroSweepPreview }>(seen.answer);
  expect(previewed.data.hits).toEqual([
    {
      thread_uuid: spammy.thread,
      message_uuids: [spammy.message],
      sender: { name: "PayPal Security", address: "alert@alpha.evil.example" },
      subject: "Your alpha account is limited",
      message_at: expect.any(String),
      rule_ids: ["brand-impersonation"],
    },
  ]);
  // Preview mutated nothing.
  expect(alpha.message(spammy.message)?.folder).toBe("inbox");
  expect(beta.message(betaSpam.message)?.folder).toBe("inbox");

  // The owner sees both projects' hits; alpha's apply cannot touch beta's thread.
  const owned = await callRoute(
    "POST",
    "/retro-sweep/preview",
    owner,
    { kind: "owner" },
    {
      rules: ["brand-impersonation"],
    },
  );
  const ownedPreview = await readJson<{ data: RetroSweepPreview }>(owned.answer);
  expect(new Set(ownedPreview.data.hits.map((one) => one.thread_uuid))).toEqual(
    new Set([betaSpam.thread, spammy.thread]),
  );

  const acted = await callRoute("POST", "/retro-sweep/apply", alpha, alphaScope, {
    threads: [spammy.thread, betaSpam.thread],
    rules: ["brand-impersonation"],
  });
  const applied = await readJson<{ data: RetroSweepResult }>(acted.answer);
  expect(applied.data).toEqual({ moved: 1, skipped: 1, skipped_mixed: 0 });
  // Only the matching message moved; the legitimate reply stayed in the inbox.
  expect(alpha.message(spammy.message)?.folder).toBe("spam");
  expect(alpha.message(legitReply.message)?.folder).toBe("inbox");
  // Another project's copy was never touched.
  expect(beta.message(betaSpam.message)?.folder).toBe("inbox");
});

test("a sender trusted between preview and apply is skipped in shared mode too", async () => {
  const spammy = await brandSpam("late-trust", sales);
  const alphaScope = { kind: "project", id: alphaId } as const;
  const seen = await callRoute("POST", "/retro-sweep/preview", alpha, alphaScope, {
    rules: ["brand-impersonation"],
  });
  const previewed = await readJson<{ data: RetroSweepPreview }>(seen.answer);
  expect(previewed.data.hits.map((one) => one.thread_uuid)).toEqual([spammy.thread]);

  const writes = new ScopedInboxWrites(
    store,
    alphaScope,
    () => {},
    () => true,
  );
  writes.setSenderTrust({ mailbox, address: "alert@late-trust.evil.example", trusted: true });

  const acted = await callRoute("POST", "/retro-sweep/apply", alpha, alphaScope, {
    threads: [spammy.thread],
    rules: ["brand-impersonation"],
  });
  const applied = await readJson<{ data: RetroSweepResult }>(acted.answer);
  expect(applied.data).toEqual({ moved: 0, skipped: 1, skipped_mixed: 0 });
  expect(alpha.message(spammy.message)?.folder).toBe("inbox");
});

test("live with empty verdicts sweeps as unchecked-live, via the stored marker", async () => {
  // Delivery supplied verdicts (an empty object): it judged the copy unchecked-live, and
  // the store kept that fact as the auth_json live marker even though the verdicts
  // themselves store as {} (#405 review). The sweep must find the conversation.
  const unchecked = await receive(
    {
      id: "scoped-unchecked@example.net",
      from: "Snake <snake@unchecked.example>",
      subject: "Quarterly copy for your files",
    },
    sales,
    {},
  );
  const alphaScope = { kind: "project", id: alphaId } as const;
  const seen = await callRoute("POST", "/retro-sweep/preview", alpha, alphaScope, {
    rules: ["unknown-unverified"],
  });
  const previewed = await readJson<{ data: RetroSweepPreview }>(seen.answer);
  expect(previewed.data.hits.map((one) => one.thread_uuid)).toEqual([unchecked.thread]);

  const acted = await callRoute("POST", "/retro-sweep/apply", alpha, alphaScope, {
    threads: [unchecked.thread],
    rules: ["unknown-unverified"],
  });
  const applied = await readJson<{ data: RetroSweepResult }>(acted.answer);
  expect(applied.data).toEqual({ moved: 1, skipped: 0, skipped_mixed: 0 });
  expect(alpha.message(unchecked.message)?.folder).toBe("spam");
});

test("a pre-marker row falls back to inferring live from non-empty stored verdicts", async () => {
  // Copies stored before the live marker existed carry no `live` key. With verdicts stored,
  // the sweep infers live and the unchecked sender counts; with an empty verdicts object
  // and no marker, it does not — the same distinction delivery made for those rows.
  const inferred = await receive(
    {
      id: "scoped-inferred@example.net",
      from: "Amy <amy@inferred.example>",
      subject: "Inferred live copy",
    },
    sales,
    { spam: "PASS" },
  );
  const bare = await receive(
    {
      id: "scoped-bare@example.net",
      from: "Ben <ben@bare.example>",
      subject: "Bare empty copy",
    },
    sales,
    { spam: "PASS" },
  );
  // Strip the markers, as a pre-#405 store left them.
  db.run("UPDATE inbox_messages SET auth_json=? WHERE uuid=?", [
    JSON.stringify({ spam: "PASS" }),
    inferred.message,
  ]);
  db.run("UPDATE inbox_messages SET auth_json=? WHERE uuid=?", ["{}", bare.message]);

  const seen = await callRoute(
    "POST",
    "/retro-sweep/preview",
    alpha,
    { kind: "project", id: alphaId },
    { rules: ["unknown-unverified"] },
  );
  const previewed = await readJson<{ data: RetroSweepPreview }>(seen.answer);
  expect(previewed.data.hits.map((one) => one.thread_uuid)).toContain(inferred.thread);
  expect(previewed.data.hits.map((one) => one.thread_uuid)).not.toContain(bare.thread);
});

test("a stale revision refuses the shared apply before anything is judged", async () => {
  const spammy = await brandSpam("stale", sales);
  const found = route("POST", "/retro-sweep/apply");
  let refused: unknown;
  try {
    await found.handler({
      query: new URLSearchParams("revision=stale"),
      scope: { kind: "project", id: alphaId },
      revision: alpha.revision(),
      reads: alpha,
      revalidate() {},
      json: async () => new Map(Object.entries({ threads: [spammy.thread] })),
    });
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeInstanceOf(HttpError);
  expect(refused).toMatchObject({ status: 409 });
  expect(alpha.message(spammy.message)?.folder).toBe("inbox");
});
