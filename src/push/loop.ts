// Native (docs/design/16-inbox.md, section 8): sends `push_outbox` rows. A row is claimed with a
// lease and settled after the request, outside any transaction, so a crash repeats the message
// under the same tag.
import type { Database } from "bun:sqlite";
import type { ErrorLogger } from "@/app";
import type { Clock } from "@/clock";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import type { PushPayload } from "@/inbox/types";
import { must } from "@/invariant";
import { createLoop } from "@/loops/loop";
import type { RunningLoop } from "@/loops/loop";
import type { PushClient, PushResult } from "@/push/client";
import { MAX_SUBSCRIPTIONS } from "@/push/store";
import type { PushClaim, PushStore, PushTarget } from "@/push/store";
import { sendingHeld } from "@/settings/hold";

/** Requests in flight per device: a slow push service holds its own slots and nobody else's. */
const PER_SUBSCRIPTION = 2;
const POLL_MS = 1000;
/** Longer than a request's whole deadline, so a live attempt never loses its row. */
const LEASE_MS = 60_000;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 3_600_000;
/** The longest pause before a loop that failed is started again. */
const MAX_RESTART_MS = 60_000;
/** How long a shutdown lets requests in flight finish. */
const SHUTDOWN_MS = 5000;
/** A device's refusal is reported at most this often. */
const REPORT_MS = 3_600_000;

function queued(value: unknown): value is PushPayload {
  return typeof value === "object" && value !== null && "id" in value && "tag" in value;
}

function ownerLink(path: string) {
  const url = URL.parse(path, "https://instance.invalid");
  const thread = /^\/_\/inbox\/[a-z0-9_-]+\/t\/([a-f0-9-]{36})$/i.exec(url?.pathname ?? "")?.[1];
  const draft = url?.searchParams.get("compose")?.split("/").at(-1);
  const base = thread ? `/_/inbox/_/t/${thread}` : "/_/inbox";
  return draft && /^[a-f0-9-]{36}$/i.test(draft) ? `${base}?compose=${draft}` : base;
}

/** What to tell the owner about an answer; never the endpoint. */
export function pushError(result: PushResult): string {
  if (result.status !== null) {
    return `The push service answered HTTP ${result.status}`;
  }
  return {
    timeout: "The push service did not answer in time",
    blocked: "The endpoint is not a public address",
    network: "The push service could not be reached",
    withdrawn: "The notification was withdrawn",
  }[result.error];
}

export const delivered = (result: PushResult) =>
  result.status !== null && result.status >= 200 && result.status < 300;
/** The browser ended the subscription. */
export const expired = (result: PushResult) => result.status === 404 || result.status === 410;
const unauthorized = (result: PushResult) => result.status === 401 || result.status === 403;
const retryable = (result: PushResult) =>
  result.status === null ||
  result.status === 408 ||
  result.status === 429 ||
  result.status >= 500 ||
  unauthorized(result);

export function createPushLoop(options: {
  db: Database;
  clock: Clock;
  logger: ErrorLogger;
  store: PushStore;
  client: PushClient;
  /** Whether a project's mail is still to be announced: it exists and the inbox is on. */
  announces: (project: string) => boolean;
  owner?: { held: () => boolean } | undefined;
}) {
  const { db, clock, logger, store, client, announces } = options;
  const owner = options.owner && new ScopedInboxReads(db, { kind: "owner" });
  const held = () => sendingHeld(db) || !!options.owner?.held();
  let badge: { revision: string; unread: number } | undefined;
  // Kept by the device's uuid: a row id can come back after a removal.
  const active = new Map<string, number>();
  const running = new Set<Promise<void>>();
  const reported = new Map<string, number>();
  /** Devices whose push service asked this sender to wait, with the time it may go on. */
  const paused = new Map<string, number>();
  let failures = 0;
  const stopping = new AbortController();
  const abandon = new AbortController();
  let loop: RunningLoop | undefined;
  let stopped: Promise<void> | undefined;

  function report(target: PushTarget, result: PushResult) {
    const now = clock.now().getTime();
    const last = reported.get(target.uuid);
    if (last !== undefined && now - last < REPORT_MS) {
      return;
    }
    reported.set(target.uuid, now);
    logger.attention(
      `A push service refused a notification for device ${target.uuid}: ${pushError(result)}`,
      "A push service refused a notification",
    );
  }

  function settle(claim: PushClaim, result: PushResult) {
    const { uuid } = claim.target;
    if (result.status === null && result.error === "withdrawn") {
      return store.discard(claim);
    }
    if (delivered(result)) {
      reported.delete(uuid);
      return store.delivered(claim);
    }
    if (expired(result)) {
      return store.gone(claim.target);
    }
    if (result.status !== null && result.otherKey) {
      report(claim.target, result);
      return store.unbind(claim.target, claim);
    }
    if (unauthorized(result)) {
      report(claim.target, result);
    }
    if (!retryable(result)) {
      report(claim.target, result);
      return store.drop(claim, pushError(result));
    }
    const asked = result.status === null ? null : result.retryAfterMs;
    const backoff = Math.min(FIRST_RETRY_MS * 2 ** (claim.attempts - 1), MAX_RETRY_MS);
    const at = clock.now().getTime() + Math.max(backoff, asked ?? 0);
    if (result.status === 429 && asked !== null) {
      paused.set(uuid, Math.max(paused.get(uuid) ?? 0, at));
    }
    store.retry(claim, pushError(result), new Date(at));
  }

  async function attempt(claim: PushClaim) {
    const payload: unknown = JSON.parse(claim.payload);
    if (!queued(payload)) {
      return store.drop(claim, "The queued notification is unreadable");
    }
    let notification = payload;
    if (owner) {
      if (!badge || badge.revision !== owner.revision()) {
        badge = owner.unread(0);
      }
      notification = { ...payload, url: ownerLink(payload.url), badge: badge.unread };
    }
    let deferred = false;
    const result = await client.send(
      claim.target,
      notification,
      (Date.parse(claim.expiresAt) - clock.now().getTime()) / 1000,
      abandon.signal,
      () => {
        if (!store.holds(claim) || !announces(claim.project)) {
          return false;
        }
        deferred = held();
        return !deferred;
      },
    );
    if (deferred) {
      return store.defer(claim, new Date(clock.now().getTime() + POLL_MS));
    }
    // Cut by the shutdown: the row keeps its lease and the next start sends it.
    if (!abandon.signal.aborted || result.status !== null) {
      settle(claim, result);
    }
  }

  function run() {
    if (stopping.signal.aborted) {
      return;
    }
    const next = createLoop<PushClaim>({
      db,
      clock,
      logger,
      intervalMs: POLL_MS,
      leaseMs: LEASE_MS,
      batchSize: MAX_SUBSCRIPTIONS * PER_SUBSCRIPTION,
      claim: (now, lease) => {
        const claims = held()
          ? []
          : store.claim(now, lease, (device) =>
              (paused.get(device) ?? 0) > now.getTime()
                ? 0
                : PER_SUBSCRIPTION - (active.get(device) ?? 0),
            );
        for (const state of [paused, reported]) {
          for (const device of state.keys()) {
            if (!store.target(device)) {
              state.delete(device);
            }
          }
        }
        failures = 0;
        return claims;
      },
      process(claim) {
        const device = claim.target.uuid;
        active.set(device, (active.get(device) ?? 0) + 1);
        const work = attempt(claim)
          .catch((error: unknown) => logger.error(error))
          .finally(() => {
            const left = must(active.get(device), "active push") - 1;
            if (left) {
              active.set(device, left);
            } else {
              active.delete(device);
            }
            running.delete(work);
            loop?.wake();
          });
        running.add(work);
      },
    });
    loop = next;
    // A failed claim ends a loop: a new one starts after a pause.
    void next.done.catch(() =>
      clock
        .sleep(Math.min(POLL_MS * 2 ** failures++, MAX_RESTART_MS), stopping.signal)
        .then(run, () => {
          /* Stopping. */
        }),
    );
    next.start();
  }

  async function shutDown() {
    stopping.abort();
    await loop?.stop().catch(() => {});
    const deadline = new AbortController();
    const settled = Promise.allSettled(running);
    if (running.size) {
      await Promise.race([settled, clock.sleep(SHUTDOWN_MS, deadline.signal).catch(() => {})]);
      deadline.abort();
      abandon.abort();
    }
    await settled;
  }

  return {
    start() {
      if (!stopped && !loop) {
        store.recover();
        run();
      }
    },
    stop: () => (stopped ??= shutDown()),
  };
}
