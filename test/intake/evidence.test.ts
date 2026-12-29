import { afterEach, beforeEach, expect, test } from "bun:test";
import { createErrorLogger } from "@/app";
import { createDelivery, ParserSlot } from "@/inbox/deliver";
import type { DeliveryMeta } from "@/inbox/deliver";
import type { RoutedInbox } from "@/inbox/project";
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
beforeEach(async () => {
  f = await fixture(false);
});
afterEach(() => f.close());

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
    deliveries: Array<DeliveryMeta>;
    store: ReturnType<typeof intakeStore>;
    loops: ReturnType<typeof intakeLoops>;
  }) => Promise<void>,
  change?: () => void,
) {
  const db = f.instanceDb();
  const app = { db, clock: f.clock, logger: createErrorLogger() };
  const store = intakeStore(app, () => {});
  const deliveries: Array<DeliveryMeta> = [];
  const parser = new ParserSlot();
  const stores = [f.project(), f.project("alpha")];
  const projects = stores.map((box, i): RoutedInbox => {
    const deliver = createDelivery(box, undefined, parser);
    return {
      slug: i ? "alpha" : "main",
      name: i ? "Alpha" : "Main",
      mailboxFor: box.mailboxFor.bind(box),
      mailboxLookup: box.mailboxLookup.bind(box),
      routingHistory: box.routingHistory.bind(box),
      copyState: box.copyState.bind(box),
      unread: box.unread.bind(box),
      async deliver(bytes, meta) {
        change?.();
        const result = await deliver(bytes, meta);
        deliveries.push(meta);
        return result;
      },
    };
  });
  const loops = intakeLoops({
    app,
    store,
    parser,
    projects: () => projects,
    projectDeleted: () => false,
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
      remove: async () => {},
    }),
  });
  loops.start((error) => f.live.failures.push(error));
  try {
    await run({ deliveries, store, loops });
  } finally {
    await loops.stop();
    for (const box of stores) {
      box.db.close();
    }
    db.close();
  }
}

function addAlias() {
  const main = f.project();
  main.saveMailbox(
    { aliases: [{ address: alias, display_name: "Sales" }] },
    main.mailboxes()[0]!.uuid,
  );
  main.db.close();
  f.clock.advance(1);
}

test("each delivery carries exactly its signed destinations and original digest, including on replay", async () => {
  addAlias();
  await queue("one", [tagged, catchAll, alias, other, tagged]);
  await queue("two", [team]);
  await resume(async ({ deliveries, store, loops }) => {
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
    store.queueRepair();
    loops.wake();
    await f.wait(() => store.repairProgress().waiting === 0);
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
      const main = f.project();
      main.saveMailbox({ aliases: [] }, main.mailboxes()[0]!.uuid);
      main.db.close();
      removed = true;
    },
  );
});

test("visible recipients and replacement of a swept route by SNS provide no proof", async () => {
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
    const main = f.project();
    try {
      const thread = main.unread(1).threads[0]!.uuid;
      const messages = main.thread(thread)!.messages;
      expect(messages).toHaveLength(1);
      expect(await new Response(main.raw(messages[0]!.uuid)).text()).toBe(raw);
      main.patch({ uuids: [thread], folder: "trash" });
      await main.deleteThreads([thread]);
      store.queueRepair();
      loops.wake();
      await f.wait(() => store.repairProgress().waiting === 0);
      expect(deliveries).toHaveLength(3);
      expect(main.unread(0).unread).toBe(0);
    } finally {
      main.db.close();
    }
  });
});

test("approval of a delayed alias transfer delivers without granting access", async () => {
  const moved = "alias@example.com";
  await queue("moved", [moved]);
  f.clock.advance(1000);
  const alpha = f.project("alpha");
  alpha.saveMailbox({ aliases: [] }, alpha.mailboxes()[0]!.uuid);
  alpha.db.close();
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
