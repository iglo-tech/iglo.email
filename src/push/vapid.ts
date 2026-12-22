// Native: the server's VAPID identity (RFC 8292), one P-256 key pair per instance.
import type { Clock } from "@/clock";
import { must } from "@/invariant";
import type { PushStore } from "@/push/store";

const CURVE = { name: "ECDSA", namedCurve: "P-256" };
/** RFC 8292 allows 24 h; half of it leaves room for a push service's skewed clock. */
const LIFETIME_MS = 12 * 3_600_000;
const RENEW_MS = 3_600_000;

function isKey(value: unknown): value is JsonWebKey {
  return typeof value === "object" && value !== null && "d" in value;
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function createVapid(options: {
  store: Pick<PushStore, "vapidKey" | "createVapidKey">;
  clock: Clock;
  /** The instance's `https:` URL, the `sub` claim. */
  subject: string;
}) {
  const { store, clock, subject } = options;
  const tokens = new Map<string, { value: string; expires: number }>();
  let loaded: Promise<{ publicKey: string; privateKey: CryptoKey }> | undefined;

  async function load() {
    if (!store.vapidKey()) {
      const pair = await crypto.subtle.generateKey(CURVE, true, ["sign", "verify"]);
      const publicKey = await crypto.subtle.exportKey("raw", pair.publicKey);
      const privateKey = await crypto.subtle.exportKey("jwk", pair.privateKey);
      store.createVapidKey(
        Buffer.from(publicKey).toString("base64url"),
        JSON.stringify(privateKey),
      );
    }
    const row = must(store.vapidKey(), "VAPID key");
    const jwk: unknown = JSON.parse(row.private_key_jwk);
    if (!isKey(jwk)) {
      throw new Error("The stored VAPID key is unreadable");
    }
    const privateKey = await crypto.subtle.importKey("jwk", jwk, CURVE, false, ["sign"]);
    return { publicKey: row.public_key, privateKey };
  }
  const key = () =>
    (loaded ??= load().catch((error: unknown) => {
      loaded = undefined;
      throw error;
    }));

  return {
    publicKey: async () => (await key()).publicKey,
    /** The `Authorization` header for one push service, its token reused until near expiry. */
    async authorization(audience: string): Promise<string> {
      const { publicKey, privateKey } = await key();
      const now = clock.now().getTime();
      let token = tokens.get(audience);
      if (!token || token.expires - now < RENEW_MS || token.expires - now > LIFETIME_MS) {
        const expires = Math.floor((now + LIFETIME_MS) / 1000);
        const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({ aud: audience, exp: expires, sub: subject })}`;
        const signature = await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          privateKey,
          Buffer.from(unsigned),
        );
        for (const [other, value] of tokens) {
          if (value.expires <= now) {
            tokens.delete(other);
          }
        }
        token = {
          value: `${unsigned}.${Buffer.from(signature).toString("base64url")}`,
          expires: expires * 1000,
        };
        tokens.set(audience, token);
      }
      return `vapid t=${token.value}, k=${publicKey}`;
    },
    /** A refused token is not offered again. */
    forget(audience: string) {
      tokens.delete(audience);
    },
  };
}
export type Vapid = ReturnType<typeof createVapid>;
