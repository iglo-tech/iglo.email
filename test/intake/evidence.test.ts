import { afterEach, beforeEach, expect, test } from "bun:test";
import { createErrorLogger } from "@/app";
import { createDelivery, ParserSlot } from "@/inbox/deliver";
import type { DeliveryMeta } from "@/inbox/deliver";
import { readEvidence } from "@/inbox/evidence";
import { InboxStore } from "@/inbox/store";
import { messageProjectId } from "@/inbox/scope";
import { domainSnapshot, updateDomains } from "@/projects/domains";
import { intakeLoops } from "@/intake/loop";
import { intakeStore } from "@/intake/store";
import {
  bucket,
  fixture,
  message,
  minute,
  other,
  prefix,
  team,
  unknown,
} from "@/test/intake/fixture";

let f: Awaited<ReturnType<typeof fixture>>;
let box: InboxStore;
let primary: string;
let secondary: string;
beforeEach(async () => {
  f = await fixture(false);
  box = new InboxStore(f.instanceDb(), f.live.dataDir, f.clock);
  await box.prepare();
  primary = box.saveMailbox({ address: team, catch_all_domain: "example.com" }).uuid;
  secondary = box.saveMailbox({
    address: other,
    aliases: [{ address: "alias@example.com", display_name: "Help" }],
  }).uuid;
  f.clock.advance(1);
});
afterEach(() => {
  box.db.close();
  return f.close();
});

const alias = "sales@example.org";
const tagged = "sales+orders@example.org";
const catchAll = "unlisted+tag@example.com";
const raw = message("private", "Cc: unrelated@example.com\r\n");

// Let the signed webhook queue real work, then resume from a local delivery sink.
async function queue(id: string, recipients: Array<string>, uncertain = false) {
  const request = "GET " + prefix + id;
  f.s3.put(id, raw);
  f.s3.errors.set(request, "AccessDenied");
  await f.set("enabled", true);
  expect(await f.notify(id, recipients, uncertain ? { mailTimestamp: null } : {})).toBe(200);
  await f.wait(() => f.s3.calls.includes(request));
  await f.settled();
  await f.set("enabled", false);
}

async function resume(
  run: (sink: {
    deliveries: Array<DeliveryMeta & { message: string }>;
    store: ReturnType<typeof intakeStore>;
    loops: ReturnType<typeof intakeLoops>;
    notifications: Array<string>;
  }) => Promise<void>,
  change?: () => void,
  held: () => boolean = () => false,
) {
  const db = box.db;
  const app = { db, clock: f.clock, logger: createErrorLogger() };
  const store = intakeStore(app, () => {});
  const deliveries: Array<DeliveryMeta & { message: string }> = [];
  const notifications: Array<string> = [];
  const parser = new ParserSlot();
  const deliver = createDelivery(box, undefined, parser);
  const loops = intakeLoops({
    app,
    store,
    parser,
    mailboxStore: "instance",
    held,
    enqueueOwnerPush({ message }) {
      expect(db.inTransaction).toBe(true);
      notifications.push(message);
    },
    routing: {
      mailboxFor: box.mailboxFor.bind(box),
      mailboxLookup: box.mailboxLookup.bind(box),
      routingHistory: box.routingHistory.bind(box),
      copyState: box.copyState.bind(box),
      retroactiveBlock: async () => ({ moved: 0, deleted: 0, skipped: 0 }),
      unread: box.unread.bind(box),
      async deliver(bytes, meta) {
        change?.();
        const result = await deliver(bytes, meta);
        deliveries.push({ ...meta, message: result.message });
        return result;
      },
    },
    active: () => true,
    attention: () => {},
    settings: () => ({
      "inbox.s3_bucket": bucket,
      "inbox.s3_prefix": prefix,
      "inbox.s3_keep_days": 30,
    }),
    storage: () => ({
      read: async (key) => f.s3.objects.get(key)?.data ?? null,
      list: async () => ({ objects: [] }),
      probe: async () => true,
      remove: async (key) => {
        f.s3.objects.delete(key);
      },
    }),
  });
  loops.start((error) => f.live.failures.push(error));
  try {
    await run({ deliveries, store, loops, notifications });
  } finally {
    await loops.stop();
  }
}

function addAlias() {
  box.saveMailbox({ aliases: [{ address: alias, display_name: "Sales" }] }, primary);
  f.clock.advance(1);
}

test("each delivery carries exactly its signed destinations and original digest, including on replay", async () => {
  addAlias();
  await queue("one", [tagged, catchAll, alias, other, tagged]);
  await queue("two", [team]);
  await resume(async ({ deliveries, store, loops, notifications }) => {
    await f.wait(() => store.kept(0).length === 2);
    const digest = Bun.SHA256.hash(raw, "hex");
    expect(deliveries).toMatchObject([
      {
        evidence: {
          state: "complete",
          source: "one",
          digest,
          matches: [
            { recipient: tagged, identity: alias },
            { recipient: catchAll },
            { recipient: alias },
          ],
        },
      },
      { evidence: { state: "complete", source: "one", digest, matches: [{ recipient: other }] } },
      { evidence: { state: "complete", source: "two", digest, matches: [{ recipient: team }] } },
    ]);
    expect(notifications).toEqual(deliveries.map((d) => d.message));
    const first = deliveries[0]!.message;
    expect(deliveries[2]!.message).toBe(first);
    expect(readEvidence(box.db, first)).toEqual({
      state: "conflicting",
      sources: [deliveries[0]!.evidence!, deliveries[2]!.evidence!],
    });
    expect(readEvidence(box.db, deliveries[1]!.message)).toEqual({
      state: "complete",
      sources: [deliveries[1]!.evidence!],
    });
    store.queueRepair();
    loops.wake();
    await f.wait(() => store.repairProgress().waiting === 0);
    expect(notifications).toHaveLength(3);
    expect(deliveries.slice(3)).toMatchObject(
      Array.from({ length: 3 }, () => ({
        repair: expect.any(String),
        evidence: { state: "unknown", matches: [] },
      })),
    );
  });
});

test("unknown receipt and partial routing cannot authorize a mailbox", async () => {
  await queue("uncertain", [team], true);
  await queue("partial", [team, unknown]);
  await resume(async ({ deliveries }) => {
    await f.wait(() => deliveries.length === 2);
    expect(deliveries).toMatchObject([
      { evidence: { state: "unknown", reason: "unknown-receipt" } },
      { evidence: { state: "unknown", reason: "incomplete-envelope" } },
    ]);
  });
});

test("losing the second alias before commit stops the entire copy", async () => {
  addAlias();
  await queue("changed", [team, tagged]);
  let removed = false;
  await resume(
    async ({ deliveries, store }) => {
      await f.wait(() => removed && store.counts().waiting === 1);
      await f.settled();
      expect(deliveries).toEqual([]);
    },
    () => {
      box.saveMailbox({ aliases: [] }, primary);
      removed = true;
    },
  );
});

test("visible recipients and replacement of a swept route by SNS provide no proof", async () => {
  f.clock.advance(81 * minute);
  for (const id of ["late", "sweep"]) {
    f.s3.put(id, raw, 80);
    f.s3.errors.set("GET " + prefix + id, "AccessDenied");
  }
  await f.set("enabled", true);
  await f.wait(() => f.s3.calls.includes("GET " + prefix + "sweep"));
  await f.settled();
  expect(await f.notify("late", [other])).toBe(200);
  await f.set("enabled", false);
  await f.settled();
  await resume(async ({ deliveries, store }) => {
    await f.wait(() => store.kept(0).length === 2);
    expect(deliveries).toMatchObject([
      { swept: false, evidence: { source: "late", state: "unknown", matches: [] } },
      { swept: true, evidence: { source: "sweep", state: "unknown", matches: [] } },
    ]);
  });
});

test("parsed duplicates keep distinct digests and cannot repair or resurrect the first original", async () => {
  addAlias();
  await queue("first", [team]);
  await queue("changed", [tagged]);
  const changed = "X-Trace: different\r\n" + raw;
  f.s3.put("changed", changed);
  await resume(async ({ deliveries, store, loops }) => {
    await f.wait(() => store.kept(0).length === 2);
    expect(deliveries).toMatchObject([
      { evidence: { digest: Bun.SHA256.hash(raw, "hex") } },
      { evidence: { digest: Bun.SHA256.hash(changed, "hex") } },
    ]);
    store.queueRepair();
    loops.wake();
    await f.wait(() => store.repairProgress().waiting === 0);
    expect(deliveries).toHaveLength(3);
    const thread = box.unread(1).threads[0]!.uuid;
    const messages = box.thread(thread)!.messages;
    expect(messages).toHaveLength(1);
    expect(readEvidence(box.db, messages[0]!.uuid)).toEqual({
      state: "complete",
      sources: [deliveries[0]!.evidence!],
    });
    expect(await new Response(box.raw(messages[0]!.uuid)).text()).toBe(raw);
    box.patch({ uuids: [thread], folder: "trash" });
    await box.deleteThreads([thread]);
    store.queueRepair();
    loops.wake();
    await f.wait(() => store.repairProgress().waiting === 0);
    expect(deliveries).toHaveLength(3);
    expect(box.unread(0).unread).toBe(0);
  });
});

test("approval of a delayed alias transfer delivers without granting access", async () => {
  const moved = "alias@example.com";
  await queue("moved", [moved]);
  f.clock.advance(1000);
  box.saveMailbox({ aliases: [] }, secondary);
  await resume(async ({ deliveries, store, loops }) => {
    await f.wait(() => store.counts().unrouted === 1);
    const [row] = store.list(0, loops.outstandingReview);
    expect(deliveries).toHaveLength(0);
    expect(await loops.retry(BigInt(row!.id))).toBe(true);
    expect(deliveries).toMatchObject([
      {
        evidence: { state: "unknown", reason: "ownership-review", matches: [{ recipient: moved }] },
      },
    ]);
  });
});

test("an expired lease cannot commit the signed group", async () => {
  await queue("expired", [team]);
  let expired = false;
  await resume(
    async ({ deliveries }) => {
      await f.wait(() => expired);
      await f.settled();
      expect(deliveries).toHaveLength(0);
    },
    () => {
      expired = true;
      f.clock.advance(2 * minute);
    },
  );
});

test("the entire signed copy follows both domain assignments and survives repair", async () => {
  addAlias();
  await queue("mixed", [tagged, catchAll]);
  await resume(async ({ deliveries, store, loops }) => {
    await f.wait(() => store.kept(0).length === 1);
    const uuid = deliveries[0]!.message;
    const snapshot = domainSnapshot(box.db);
    const a = snapshot.projects.find((p) => p.slug === "main")!.id;
    const b = snapshot.projects.find((p) => p.slug === "alpha")!.id;
    const mixed = updateDomains(box.db, snapshot.revision, [
      { domain: "example.org", project_id: a },
      { domain: "example.com", project_id: b },
    ]);
    expect(messageProjectId(box.db, uuid)).toBeNull();
    const together = updateDomains(box.db, mixed.revision, [
      { domain: "example.com", project_id: a },
    ]);
    expect(messageProjectId(box.db, uuid)).toBe(a);
    box.saveMailbox({ aliases: [] }, primary);
    store.queueRepair();
    loops.wake();
    await f.wait(() => store.repairProgress().waiting === 0);
    expect(readEvidence(box.db, uuid)).toEqual({
      state: "complete",
      sources: [deliveries[0]!.evidence!],
    });
    expect(messageProjectId(box.db, uuid)).toBe(a);
    updateDomains(box.db, together.revision, [{ domain: "example.org", project_id: b }]);
    expect(messageProjectId(box.db, uuid)).toBeNull();
  });
});

test("an invalid signed catch-all match withholds the entire group and retains the original", async () => {
  const malformed = "extra@at@example.com";
  await queue("malformed", [team, malformed]);
  await resume(async ({ deliveries, store }) => {
    await f.wait(() => store.kept(0).length === 1);
    const uuid = deliveries[0]!.message;
    expect(readEvidence(box.db, uuid)).toMatchObject({
      state: "unknown",
      sources: [
        { reason: "invalid-recipient", matches: [{ recipient: team }, { recipient: malformed }] },
      ],
    });
    expect(await new Response(box.raw(uuid)).text()).toBe(raw);
  });
});

test("a complete exact replay cannot promote an earlier uncertain original", async () => {
  await queue("unknown", [team], true);
  await queue("signed", [team]);
  await resume(async ({ deliveries, store }) => {
    await f.wait(() => store.kept(0).length === 2);
    const first = deliveries[0]!.message;
    expect(deliveries[1]!.message).toBe(first);
    expect(readEvidence(box.db, first)).toMatchObject({
      state: "unknown",
      sources: [
        { source: "unknown", state: "unknown" },
        { source: "signed", state: "complete" },
      ],
    });
  });
});

test("draining a truncated work list does not prove the full signed envelope", async () => {
  await queue("truncated", [team, other]);
  box.db.run(`UPDATE inbox_intake SET recipients_json=json_remove(recipients_json,'$.remaining[1]')
    WHERE ses_id='truncated'`);
  await resume(async ({ deliveries, store }) => {
    await f.wait(() => store.kept(0).length === 1);
    expect(readEvidence(box.db, deliveries[0]!.message)).toMatchObject({
      state: "unknown",
      sources: [{ reason: "incomplete-envelope", matches: [{ recipient: team }] }],
    });
  });
});

test("a source hold defers queued repair and expiry until release", async () => {
  await queue("held", [team]);
  let held = false;
  await resume(
    async ({ deliveries, store, loops }) => {
      await f.wait(() => store.kept(0).length === 1);
      held = true;
      store.queueRepair();
      loops.wake();
      f.clock.advance(31 * 1440 * minute);
      await f.settled();
      expect(store.repairProgress().waiting).toBe(1);
      expect(deliveries).toHaveLength(1);
      expect(f.s3.has("held")).toBe(true);
      held = false;
      loops.wake();
      await f.wait(() => !f.s3.has("held"));
      expect(deliveries).toHaveLength(2);
      expect(store.repairProgress().waiting).toBe(0);
    },
    undefined,
    () => held,
  );
});

test("a source hold raised during parsing defers commit without losing the queued original", async () => {
  await queue("during", [team]);
  let held = false;
  let first = true;
  await resume(
    async ({ deliveries, loops }) => {
      await f.wait(() => held);
      await f.settled();
      expect(deliveries).toHaveLength(0);
      expect(box.unread(0).unread).toBe(0);
      expect(f.s3.has("during")).toBe(true);
      held = false;
      f.clock.advance(2 * minute);
      loops.wake();
      await f.wait(() => deliveries.length === 1);
      expect(box.unread(0).unread).toBe(1);
    },
    () => {
      if (first) {
        first = false;
        held = true;
      }
    },
    () => held,
  );
});

test("a transfer during manual approval invalidates the operator's earlier routing decision", async () => {
  const moved = "alias@example.com";
  await queue("approval", [moved]);
  f.clock.advance(1000);
  box.saveMailbox({ aliases: [] }, secondary);
  await resume(
    async ({ deliveries, store, loops }) => {
      await f.wait(() => store.counts().unrouted === 1);
      const [row] = store.list(0, loops.outstandingReview);
      expect(await loops.retry(BigInt(row!.id))).toBe(false);
      expect(deliveries).toEqual([]);
      expect(f.s3.has("approval")).toBe(true);
      expect(box.unread(0).unread).toBe(0);
    },
    () => {
      const { revision, projects } = domainSnapshot(box.db);
      updateDomains(box.db, revision, [{ domain: "example.com", project_id: projects[0]!.id }]);
    },
  );
});

test("a transfer since receipt holds even a continuously owned alias until review", async () => {
  addAlias();
  const { revision, projects } = domainSnapshot(box.db);
  const domain = "example.org";
  const first = updateDomains(box.db, revision, [{ domain, project_id: projects[0]!.id }], f.clock);
  f.clock.advance(1);
  await queue("late-transfer", [tagged]);
  f.clock.advance(1);
  updateDomains(box.db, first.revision, [{ domain, project_id: projects[1]!.id }], f.clock);
  await resume(async ({ deliveries, store, loops }) => {
    await f.wait(() => store.counts().unrouted === 1);
    expect(deliveries).toEqual([]);
    const [row] = store.list(0, loops.outstandingReview);
    expect(row?.recipients).toEqual([tagged]);
    expect(await loops.retry(BigInt(row!.id))).toBe(true);
    expect(readEvidence(box.db, deliveries[0]!.message)).toMatchObject({
      state: "unknown",
      sources: [{ reason: "ownership-review" }],
    });
  });
});
