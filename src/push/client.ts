// Native: one push message to the browser vendor's endpoint (RFC 8030), with no relay.
import type { Clock } from "@/clock";
import type { PushPayload } from "@/inbox/types";
import { encrypt, fitPayload } from "@/push/encrypt";
import type { PushTarget } from "@/push/store";
import type { Vapid } from "@/push/vapid";
import { isRefused, pinned } from "@/webhooks/delivery";
import type { WebhookTransport } from "@/webhooks/delivery";

const TIMEOUT_MS = 10_000;
const DAY_SECONDS = 86_400;
/** More than the JSON a push service explains a refusal with. */
const REASON_BYTES = 1024;

/** The resolver and the request. There is no switch for the public-address check. */
export type PushTransport = Pick<WebhookTransport, "lookup" | "fetch">;

export type PushResult =
  | {
      readonly status: number;
      readonly retryAfterMs: number | null;
      /** The subscription was made for another server key: nothing sent to it can arrive. */
      readonly otherKey: boolean;
    }
  | { readonly status: null; readonly error: "timeout" | "blocked" | "network" | "withdrawn" };

/**
 * Apple's explicit word that the subscription was made for another key: a whole, small JSON answer
 * with that `reason`. Anything else, a bare 401 or 403 included, can be a passing fault.
 */
async function namesKeyMismatch(response: Response): Promise<boolean> {
  const reader = response.body?.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  let done = !reader;
  while (reader && !done && size <= REASON_BYTES) {
    const part = await reader.read();
    done = part.done;
    if (part.value) {
      chunks.push(part.value);
      size += part.value.byteLength;
    }
  }
  void reader?.cancel().catch(() => {});
  if (size > REASON_BYTES) {
    return false;
  }
  const body: unknown = await new Response(Buffer.concat(chunks)).json().catch(() => null);
  return (
    typeof body === "object" &&
    body !== null &&
    "reason" in body &&
    body.reason === "VapidPkHashMismatch"
  );
}

/** The longest wait a push service can ask for: a queued message is not kept longer. */
function retryAfter(value: string | null, now: number): number | null {
  if (value === null) {
    return null;
  }
  const wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(wait) ? Math.min(Math.max(wait, 0), DAY_SECONDS * 1000) : null;
}

export function createPushClient(options: {
  vapid: Vapid;
  clock: Clock;
  transport?: PushTransport | undefined;
}) {
  const { vapid, clock } = options;
  const transport: PushTransport = options.transport ?? {};

  return {
    /**
     * `ttl` in seconds. The timeout covers the name lookup too. `wanted` is asked last, right
     * before the request: a lookup can take long enough for the message to be withdrawn.
     */
    async send(
      target: PushTarget,
      payload: PushPayload,
      ttl: number,
      signal: AbortSignal,
      wanted: () => boolean = () => true,
    ): Promise<PushResult> {
      const url = new URL(target.endpoint);
      if (url.protocol !== "https:") {
        return { status: null, error: "blocked" };
      }
      const body = await encrypt(fitPayload(payload), {
        p256dh: Buffer.from(target.p256dh, "base64url"),
        auth: Buffer.from(target.auth, "base64url"),
      });
      const authorization = await vapid.authorization(url.origin);
      const controller = new AbortController();
      let timedOut = false;
      void clock.sleep(TIMEOUT_MS, controller.signal).then(
        () => {
          timedOut = true;
          controller.abort();
        },
        () => {},
      );
      const either = AbortSignal.any([controller.signal, signal]);
      try {
        // A resolver can outlast the deadline and cannot be cancelled.
        const route = await Promise.race([
          pinned(url, transport.lookup ? { lookup: transport.lookup } : {}),
          new Promise<never>((_resolve, reject) => {
            either.throwIfAborted();
            either.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
          }),
        ]);
        if (!wanted()) {
          return { status: null, error: "withdrawn" };
        }
        const response = await (transport.fetch ?? fetch)(route.url, {
          method: "POST",
          redirect: "manual",
          decompress: false,
          signal: either,
          headers: {
            ...route.headers,
            Authorization: authorization,
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            TTL: String(Math.min(Math.max(Math.ceil(ttl), 0), DAY_SECONDS)),
            Urgency: "high",
            // A push service keeps one undelivered message per topic.
            Topic: Bun.SHA256.hash(payload.tag, "base64url").slice(0, 32),
          },
          body,
          ...route.tls,
        });
        let otherKey = false;
        if ([400, 401, 403].includes(response.status)) {
          // An answer cut short keeps its status and names nothing.
          otherKey = await namesKeyMismatch(response).catch(() => false);
        } else {
          void response.body?.cancel().catch(() => {});
        }
        if (!otherKey && (response.status === 401 || response.status === 403)) {
          vapid.refused(url.origin);
        }
        return {
          status: response.status,
          retryAfterMs: retryAfter(response.headers.get("retry-after"), clock.now().getTime()),
          otherKey,
        };
      } catch (error) {
        return {
          status: null,
          error: timedOut ? "timeout" : isRefused(error) ? "blocked" : "network",
        };
      } finally {
        controller.abort();
      }
    },
  };
}
export type PushClient = ReturnType<typeof createPushClient>;
