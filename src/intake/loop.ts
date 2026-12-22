import type { App } from "@/app";
import { writeTransaction } from "@/db/transaction";
import { parseInChild, parseRoutingHeaders } from "@/inbox/parser";
import type { Delivery, ParserSlot } from "@/inbox/deliver";
import type { RoutedInbox } from "@/inbox/project";
import type { PushPayload } from "@/inbox/types";
import { UnsafeObjectError } from "@/intake/adapter";
import { asciiAddress } from "@/validation/settings";
import type { Transport } from "@/intake/adapter";
import { objectId, sweepHeaders } from "@/intake/ses";
import { minute, routing, storedVerdicts } from "@/intake/store";
import type { IntakeStore, Row } from "@/intake/store";
import { createLoop } from "@/loops/loop";
import { HttpError } from "@/server/response";
import type { Settings } from "@/settings/validate";

function destination(projects: Array<RoutedInbox>, address: string) {
  let fallback;
  for (const project of projects) {
    const match = project.mailboxFor(address);
    if (!match) {
      continue;
    }
    const target = { project, ...match };
    if (match.address === address && !match.catchAll) {
      return target;
    }
    if (!fallback || fallback.catchAll) {
      fallback = target;
    }
  }
  return fallback;
}

function* candidates(envelope: Array<string>, visible: Array<string>) {
  yield* envelope;
  for (const address of visible) {
    yield asciiAddress(address);
  }
}

function lookup(all: Array<RoutedInbox>, count: number) {
  const routes =
    count > 1 ? all.map((project) => ({ ...project, mailboxFor: project.mailboxLookup() })) : all;
  return (address: string) => destination(routes, address);
}

function yieldToServer() {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function payload(
  projects: Array<RoutedInbox>,
  slug: string,
  delivery: Delivery,
): PushPayload | null {
  const { message, thread, push } = delivery;
  if (!push) {
    return null;
  }
  return {
    id: message,
    title: push.from.name || push.from.address,
    body: [push.subject, push.snippet].filter(Boolean).join(" — ").slice(0, 300),
    url: `/inbox/${slug}/t/${thread}`,
    tag: message,
    badge: projects.reduce((n, p) => n + p.unread(0).unread, 0),
  };
}

export function intakeLoops(options: {
  app: App;
  store: IntakeStore;
  parser: ParserSlot;
  projects: () => Array<RoutedInbox>;
  active: () => boolean;
  settings: () => Settings;
  storage: () => Transport;
  attention: (line: string) => void;
}) {
  const { app, store, projects, active, settings, storage, attention } = options;
  const { db, clock, logger } = app;
  let running: Promise<boolean> | undefined;
  let nextSweep = 0;
  let configuration = 0;

  function readHeaders(raw: Uint8Array) {
    return options.parser.run(false, async () => {
      const { from, subject } = await parseInChild(raw.slice(0, 256 * 1024), clock);
      return { from, subject };
    });
  }

  function checkClaim(row: Row) {
    if (!active() || !store.current(row)) {
      throw new Error("Intake stopped");
    }
  }

  async function groupRecipients(row: Row, envelope: Array<string>, visible: Array<string>) {
    const find = lookup(projects(), envelope.length + visible.length);
    const groups = new Map<string, { first: string; addresses: Set<string> }>();
    // Envelope recipients remain due even without a match. Only local visible addresses join them.
    const required = new Set(envelope);
    let scanned = 0;
    for (const address of candidates(envelope, visible)) {
      if (++scanned % 1024 === 0) {
        await yieldToServer();
        checkClaim(row);
      }
      const target = address && find(address);
      if (!target) {
        continue;
      }
      required.add(address);
      const group = groups.get(target.mailbox);
      if (group) {
        group.addresses.add(address);
      } else {
        groups.set(target.mailbox, { first: address, addresses: new Set([address]) });
      }
    }
    return { groups, remaining: [...required] };
  }

  async function deliver(row: Row, raw: Uint8Array) {
    const route = routing(row);
    let verdicts = storedVerdicts(row);
    let headers;
    let visible: Array<string> = [];
    if (row.source === "sweep") {
      const ses = sweepHeaders(raw);
      verdicts = ses.verdicts;
      if (!route.remaining.length) {
        headers = await options.parser.run(false, () => parseRoutingHeaders(ses.headers, clock));
        if (headers.failed || !headers.visibleRecipients) {
          return null;
        }
        route.remaining = ses.recipients;
        visible = headers.visibleRecipients;
      }
    }

    const { groups, remaining } = await groupRecipients(row, route.remaining, visible);
    route.remaining = remaining;
    let failed = false;
    const servedMailboxes = new Set(route.mailboxes);
    for (const [mailbox, group] of groups) {
      await yieldToServer();
      checkClaim(row);
      const target = destination(projects(), group.first);
      if (target?.mailbox !== mailbox) {
        failed = true;
        continue;
      }
      store.matched(row);
      const { project } = target;
      let push = null;
      if (!servedMailboxes.has(mailbox)) {
        try {
          const delivery = await project.deliver(raw, {
            mailbox,
            deliveredTo: target.address,
            receivedAt: new Date(row.received_at),
            verdicts,
          });
          push = payload(projects(), project.slug, delivery);
        } catch {
          failed = true;
          continue;
        }
        route.mailboxes.push(mailbox);
      }
      // An alias can move while the project parses and writes its copy.
      // Keep the ownership check and the instance commit in the same turn.
      const owner = lookup(projects(), group.addresses.size);
      let regroup = false;
      route.remaining = route.remaining.filter((address) => {
        if (!group.addresses.has(address)) {
          return true;
        }
        if (owner(address)?.mailbox !== mailbox) {
          regroup = true;
          return true;
        }
        route.served.push(address);
        return false;
      });
      if (!store.record(row, route, project.slug, push, regroup)) {
        return false;
      }
    }
    if (failed) {
      throw new Error("Delivery incomplete");
    }
    if (route.remaining.length || !route.mailboxes.length) {
      headers ??= await readHeaders(raw);
      if (store.current(row)) {
        const ready = route.remaining.some(lookup(projects(), route.remaining.length));
        store.hold(row, route, headers.from, headers.subject, ready);
      }
      return false;
    }
    return true;
  }

  function transport(row: Row) {
    const current = settings();
    if (
      !active() ||
      row.bucket !== current["inbox.s3_bucket"] ||
      objectId(row.object_key, String(current["inbox.s3_prefix"])) !== row.ses_id
    ) {
      throw new Error("Intake configuration changed");
    }
    return storage();
  }

  async function process(row: Row, manual: boolean) {
    const version = configuration;
    let delivered = row.state === "delivered";
    try {
      if (row.state === "unrouted") {
        const { remaining } = routing(row);
        if (remaining.some(lookup(projects(), remaining.length))) {
          store.matched(row);
        } else if (!manual && remaining.length) {
          store.park(row);
          return false;
        }
      }
      if (!delivered) {
        const raw = await transport(row).read(row.object_key);
        if (!store.current(row)) {
          return false;
        }
        if (!raw) {
          store.missing(row);
          return false;
        }
        const result = await deliver(row, raw);
        if (result === null) {
          if (store.current(row)) {
            store.matched(row);
            store.retry(row, version !== configuration, "Could not read all recipients. Retrying.");
          }
          return false;
        }
        delivered = result;
        if (!delivered) {
          return false;
        }
      }
      try {
        await transport(row).remove(row.object_key);
      } catch (error) {
        if (active() && (row.state !== "delivered" || !row.error)) {
          attention(
            `SES ${row.ses_id} could not be deleted from S3. Check s3:DeleteObject. Retrying.`,
          );
        }
        throw error;
      }
      store.done(row);
    } catch (error) {
      try {
        if (!store.current(row)) {
          return false;
        }
        if (error instanceof UnsafeObjectError) {
          store.unsafe(row, error);
        } else {
          store.retry(row, version !== configuration);
        }
      } catch {
        attention(`SES ${row.ses_id} could not record a retry. The lease will expire.`);
      }
    }
    return delivered;
  }
  function run(id: bigint, manual: boolean) {
    if (running) {
      throw new HttpError(409, "An inbound message is being processed. Try again shortly.");
    }
    const row = store.claim(id, manual);
    if (!row) {
      throw new HttpError(409, "The message is no longer waiting or is being processed.");
    }
    running = process(row, manual).finally(() => {
      running = undefined;
      delivery.wake();
    });
    return running;
  }
  const base = { db, clock, logger, batchSize: 1, leaseMs: 2 * minute };
  const delivery = createLoop({
    ...base,
    intervalMs: minute,
    claim(now) {
      if (running || !active()) {
        return [];
      }
      const row = store.due(now.toISOString());
      return row ? [row.id] : [];
    },
    async process(id: bigint) {
      try {
        await run(id, false);
      } catch {
        attention("Could not claim inbound mail. Retrying.");
        try {
          store.deferClaim(id);
        } catch {
          await clock.sleep(1000, stop.signal).catch(() => {});
        }
      }
    },
  });
  const stop = new AbortController();
  const sweep = createLoop({
    ...base,
    intervalMs: 5 * minute,
    claim(now) {
      if (!active() || now.getTime() < nextSweep) {
        return [];
      }
      nextSweep = now.getTime() + 5 * minute;
      return [now.getTime()];
    },
    async process(now: number) {
      try {
        store.maintain();
        const current = settings();
        const bucket = String(current["inbox.s3_bucket"]);
        const prefix = String(current["inbox.s3_prefix"]);
        const client = storage();
        let token;
        do {
          const page = await client.list(token);
          if (
            !active() ||
            settings()["inbox.s3_bucket"] !== bucket ||
            settings()["inbox.s3_prefix"] !== prefix
          ) {
            break;
          }
          writeTransaction(db, () => {
            for (const { key, modified } of page.objects) {
              const id = objectId(key, prefix);
              if (id && modified.getTime() < now - 70 * minute) {
                store.insert(
                  { id, key, bucket, received: modified, recipients: [], verdicts: {} },
                  "sweep",
                );
              }
            }
          });
          delivery.wake();
          token = page.next;
        } while (token && active());
      } catch {
        if (active()) {
          attention("Could not sweep the S3 inbox. Check the connection in instance settings.");
        }
      }
    },
  });
  return {
    wake: () => delivery.wake(),
    addressesChanged() {
      store.addressesChanged();
      delivery.wake();
    },
    retry: (id: bigint) => run(id, true),
    discard(id: bigint) {
      const discarded = store.discard(id, (addresses) =>
        addresses.some(lookup(projects(), addresses.length)),
      );
      delivery.wake();
      return discarded;
    },
    configure() {
      configuration++;
      store.configure();
      nextSweep = 0;
      sweep.wake();
      delivery.wake();
    },
    start(fail: (error: unknown) => void) {
      try {
        store.configure();
        store.recover();
      } catch {
        attention("Could not reschedule interrupted inbox deliveries. Their leases will expire.");
      }
      for (const loop of [delivery, sweep]) {
        void loop.done.catch(fail);
        loop.start();
      }
    },
    async stop() {
      stop.abort();
      await Promise.all([delivery.stop(), sweep.stop(), running]);
    },
  };
}
