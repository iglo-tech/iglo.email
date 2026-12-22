// Native delivery loop (docs/design/04-sending.md#outbound-webhooks, 02-architecture.md).
// At-least-once: a row is claimed with a lease and settled after the request, outside any
// transaction, so a crash or a lost response repeats the same `id`.
import type { Database } from "bun:sqlite";
import { must } from "@/invariant";
import { createHmac } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { ErrorLogger } from "@/app";
import type { Clock } from "@/clock";
import { writeTransaction } from "@/db/transaction";
import { createLoop } from "@/loops/loop";
import { sendingHeld } from "@/settings/hold";
import { blockedAddress } from "@/webhooks/address";
import type { ClaimedDelivery, WebhookStore } from "@/webhooks/store";
import { MAX_WEBHOOKS } from "@/webhooks/store";

/** Requests in flight per webhook. A slow receiver holds its own slots and nobody else's. */
export const WEBHOOK_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 10_000;
/** Longer than a request's whole deadline, so a live attempt never loses its row. */
const LEASE_MS = 60_000;
const POLL_MS = 1000;
const RESPONSE_BYTES = 64 * 1024;
/** A webhook's repeated failure is logged at most this often. */
const FAILURE_LOG_MS = 3_600_000;
const FAILURE_LOG_ATTEMPTS = 5;
/** Nothing was sent and the row is not this attempt's to settle. */
const CLAIM_GONE = "claim_gone";
/** The log buffer's fixed text for a refused target; each stderr line names the webhook (B125, D122). */
export const REFUSED_NOTICE = "A webhook target is refused by the private-address block";

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

export interface WebhookTransport {
  /** Addresses of a hostname. */
  lookup?: (hostname: string) => Promise<Array<string>>;
  blocked?: (address: string) => boolean;
  fetch?: typeof fetch;
}
const resolveAddresses = async (hostname: string) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map(({ address }) => address);

class Refused extends Error {}
export const isRefused = (error: unknown) => error instanceof Refused;

/**
 * With blocking on, every address of the host must be public and the request connects to the
 * one checked, so a second lookup cannot rebind it. The Host header and TLS name stay the
 * configured host's.
 */
export async function pinned(url: URL, transport: WebhookTransport) {
  const hostname = url.hostname.replaceAll(/^\[|\]$/g, "");
  const addresses = isIP(hostname)
    ? [hostname]
    : await (transport.lookup ?? resolveAddresses)(hostname);
  const blocked = transport.blocked ?? blockedAddress;
  if (!addresses.length || addresses.some(blocked)) {
    throw new Refused();
  }
  const address = must(addresses[0], "resolved address");
  const target = new URL(url);
  target.hostname = isIP(address) === 6 ? `[${address}]` : address;
  return {
    url: target,
    headers: { Host: url.host },
    tls: isIP(hostname) ? {} : { tls: { serverName: hostname } },
  };
}

/**
 * Whether the block would refuse this target's address, by the delivery's own check (B125, D122).
 * A lookup that fails is not a refusal: the delivery would report a network error instead.
 */
export async function refusesTarget(
  url: string,
  transport: WebhookTransport = {},
): Promise<boolean> {
  try {
    await pinned(new URL(url), transport);
    return false;
  } catch (error) {
    return error instanceof Refused;
  }
}

async function drain(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) {
    return;
  }
  try {
    for (let read = 0; read < RESPONSE_BYTES;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      read += value.length;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/**
 * `t=<unix>,v1=<hex>` with one `v1` per secret, the current secret first (D130). A receiver
 * accepts the delivery when any `v1` matches a secret it holds.
 */
export const signature = (secrets: ReadonlyArray<string>, unix: number, body: string) =>
  [
    `t=${unix}`,
    ...secrets.map(
      (secret) => `v1=${createHmac("sha256", secret).update(`${unix}.${body}`).digest("hex")}`,
    ),
  ].join(",");

/** Create and start, for callers that deliver at once. The server creates, then starts (B52). */
export function startWebhookDelivery(options: WebhookDeliveryOptions) {
  const delivery = createWebhookDelivery(options);
  delivery.start();
  return delivery;
}

export interface WebhookDeliveryOptions {
  db: Database;
  clock: Clock;
  logger: ErrorLogger;
  webhooks: WebhookStore;
  blockPrivate: () => boolean;
  transport?: WebhookTransport;
}

/** Creates the delivery loop without recovering or claiming; `start` does that (B52). */
export function createWebhookDelivery(options: WebhookDeliveryOptions) {
  const { clock, webhooks } = options;
  const transport = options.transport ?? {};
  const send = transport.fetch ?? fetch;
  const active = new Map<bigint, number>();
  const running = new Set<Promise<void>>();
  const logged = new Map<bigint, number>();
  const abandon = new AbortController();
  /** Finished attempts, settled together in the next claim's commit. */
  const finished: Array<{ delivery: ClaimedDelivery; error: string | null }> = [];
  const settleFinished = () => {
    for (const { delivery, error } of finished.splice(0)) {
      report(delivery, webhooks.settle(delivery, error), error);
    }
  };

  /** One attempt; its whole time is bounded. An error code is safe to store and show. */
  async function attempt(delivery: ClaimedDelivery): Promise<string | null> {
    const controller = new AbortController();
    let timedOut = false;
    void clock.sleep(REQUEST_TIMEOUT_MS, controller.signal).then(
      () => {
        timedOut = true;
        controller.abort();
      },
      () => {},
    );
    /** A resolver can outlast the deadline and cannot be cancelled. */
    const beforeAbort = <T>(work: Promise<T>) =>
      Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener("abort", () => reject(new Error("Aborted")), {
            once: true,
          });
        }),
      ]);
    try {
      const url = new URL(delivery.target.url);
      const route = options.blockPrivate() ? await beforeAbort(pinned(url, transport)) : null;
      // Read after the last wait: a deletion during DNS must not leave the claim's body to send,
      // and a rotated secret whose window ended during DNS must not sign.
      const now = clock.now();
      const signing = webhooks.signing(delivery, now);
      if (signing === null) {
        return CLAIM_GONE;
      }
      const unix = Math.floor(now.getTime() / 1000);
      const response = await send(route?.url ?? url, {
        method: "POST",
        redirect: "manual",
        decompress: false,
        signal: AbortSignal.any([controller.signal, abandon.signal]),
        headers: {
          ...route?.headers,
          "Content-Type": "application/json",
          "User-Agent": "iglo.email",
          "X-Iglo-Email-Signature": signature(signing.secrets, unix, signing.payload),
        },
        body: signing.payload,
        ...route?.tls,
      });
      if (response.status >= 200 && response.status < 300) {
        // The status decided it; a stalled or broken body does not undo a success.
        await drain(response).catch(() => {});
        return null;
      }
      void response.body?.cancel().catch(() => {});
      return response.status >= 300 && response.status < 400
        ? `redirect_${response.status}`
        : `http_${response.status}`;
    } catch (error) {
      if (timedOut) {
        return "timeout";
      }
      if (error instanceof Refused) {
        return "blocked_address";
      }
      return "network_error";
    } finally {
      controller.abort();
    }
  }

  function report(delivery: ClaimedDelivery, status: string | null, error: string | null) {
    const id = delivery.target.id;
    if (error === null) {
      return void logged.delete(id);
    }
    if (status !== "failed" && delivery.attempts < FAILURE_LOG_ATTEMPTS) {
      return;
    }
    const now = clock.now().getTime(),
      last = logged.get(id);
    if (last !== undefined && now - last < FAILURE_LOG_MS) {
      return;
    }
    logged.set(id, now);
    // Only the webhook's ID and a safe code: its URL can hold a token and bodies are foreign.
    options.logger.attention(
      `Webhook ${id} deliveries are failing: ${error}`,
      "Webhook deliveries are failing",
    );
  }

  /** The start's check, in the background (B125 r2): see `refusedTargets`. */
  let targetCheck: Promise<void> = Promise.resolve();
  /** Ends the start's check early: shutdown does not wait out a lookup nobody will read (B118a item 8, D140). */
  const checkStop = new AbortController();
  /**
   * A lookup gets the delivery's deadline. Past it, or once `stop` or `halt` ends the check, it
   * gives no answer, so no line; the delivery itself would report a timeout.
   */
  const withinDeadline = async (work: Promise<boolean>): Promise<boolean | undefined> => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, checkStop.signal]);
    const expired = clock.sleep(REQUEST_TIMEOUT_MS, signal).then(
      () => undefined,
      () => undefined,
    );
    try {
      return await Promise.race([work, expired]);
    } finally {
      controller.abort();
    }
  };
  /**
   * Each enabled target the block refuses, named once per start, while the block is on (B125 r2,
   * D122). The same check as a delivery's; the lookups run together, each within the deadline.
   */
  async function refusedTargets(): Promise<void> {
    if (!options.blockPrivate()) {
      return;
    }
    await Promise.all(
      webhooks.enabledTargets().map(async ({ id, url }) => {
        const host = hostOf(url);
        if (host === undefined) {
          return;
        }
        if ((await withinDeadline(refusesTarget(url, transport))) !== true) {
          return;
        }
        options.logger.attention(
          `Webhook ${id} target ${host} is refused by webhooks.block_private_addresses (D122)`,
          REFUSED_NOTICE,
        );
      }),
    );
  }

  const loop = createLoop<ClaimedDelivery>({
    db: options.db,
    clock,
    logger: {
      error: () => options.logger.attention("Webhook delivery failed", "Webhook delivery failed"),
    },
    intervalMs: POLL_MS,
    leaseMs: LEASE_MS,
    batchSize: MAX_WEBHOOKS * WEBHOOK_CONCURRENCY,
    claim(now, lease) {
      settleFinished();
      if (sendingHeld(options.db)) {
        return [];
      }
      return webhooks.claim(lease, now, (id) => WEBHOOK_CONCURRENCY - (active.get(id) ?? 0));
    },
    // Requests run beside the loop, so it keeps claiming for receivers with free slots.
    process(delivery) {
      const id = delivery.target.id;
      active.set(id, (active.get(id) ?? 0) + 1);
      const run = attempt(delivery)
        .then((error) => {
          if (!abandon.signal.aborted && error !== CLAIM_GONE) {
            finished.push({ delivery, error });
          }
        })
        .finally(() => {
          const left = must(active.get(id), "active delivery") - 1;
          if (left) {
            active.set(id, left);
          } else {
            active.delete(id);
          }
          running.delete(run);
          loop.wake();
        });
      running.add(run);
    },
  });
  return {
    done: loop.done,
    wake: () => loop.wake(),
    /** Recovers the attempts a previous process left, then claims. Called once, after the bind. */
    start() {
      writeTransaction(options.db, () => webhooks.recover());
      webhooks.onWake(() => loop.wake());
      loop.start();
      // Every start names the targets the block refuses now (B125 r2). The start does not wait for it.
      targetCheck = refusedTargets().catch((error: unknown) => options.logger.error(error));
    },
    /** Resolves when this start's check of refused targets has ended (B125 r2). */
    get checked() {
      return targetCheck;
    },
    /** Stop claiming and abandon attempts in flight, whose rows keep only their lease. */
    async halt() {
      webhooks.onWake(() => {});
      abandon.abort();
      checkStop.abort();
      await loop.stop();
      await Promise.allSettled(running);
      await targetCheck.catch(() => {});
    },
    /**
     * Stop claiming; attempts in flight finish or time out, so their rows settle. The start's
     * target check ends at once: it reports nothing after this, and waits for no lookup.
     */
    async stop() {
      webhooks.onWake(() => {});
      checkStop.abort();
      try {
        await loop.stop();
      } finally {
        await Promise.allSettled(running);
        await targetCheck.catch(() => {});
        if (finished.length) {
          writeTransaction(options.db, settleFinished);
        }
      }
    },
  };
}
