// Native: the server's VAPID identity (RFC 8292), one P-256 key pair per instance.
import type { Clock } from "@/clock";
import { must } from "@/invariant";
import type { PushStore } from "@/push/store";

const CURVE = { name: "ECDSA", namedCurve: "P-256" };
/** RFC 8292 allows 24 h; half of it leaves room for a push service's skewed clock. */
const LIFETIME_MS = 12 * 3_600_000;
const RENEW_MS = 3_600_000;
/** Apple's limit on how often a refusal may bring a new token. */
const REPLACE_MS = 3_600_000;

interface Token {
  readonly signed: number;
  readonly expires: number;
  readonly header: Promise<string>;
  /** `header` once signed. */
  value?: string;
  accepted: boolean;
}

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
  const tokens = new Map<string, Token>();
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

  async function sign(audience: string, expires: number) {
    const { publicKey, privateKey } = await key();
    const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({ aud: audience, exp: expires / 1000, sub: subject })}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privateKey,
      Buffer.from(unsigned),
    );
    return `vapid t=${unsigned}.${Buffer.from(signature).toString("base64url")}, k=${publicKey}`;
  }

  return {
    publicKey: async () => (await key()).publicKey,
    /** The `Authorization` header for one push service, its token reused until near expiry. */
    authorization(audience: string): Promise<string> {
      const now = clock.now().getTime();
      const current = tokens.get(audience);
      if (current && current.expires - now >= RENEW_MS && current.expires - now <= LIFETIME_MS) {
        return current.header;
      }
      for (const [other, value] of tokens) {
        if (value.expires <= now) {
          tokens.delete(other);
        }
      }
      const expires = Math.floor((now + LIFETIME_MS) / 1000) * 1000;
      // Stored before it is signed, so that callers arriving meanwhile share this signing.
      const token: Token = {
        signed: now,
        expires,
        accepted: false,
        header: sign(audience, expires).then(
          (value) => (token.value = value),
          (error: unknown) => {
            tokens.delete(audience);
            throw error;
          },
        ),
      };
      tokens.set(audience, token);
      return token.header;
    },
    accepted(audience: string, header: string) {
      const token = tokens.get(audience);
      if (token?.value === header) {
        token.accepted = true;
      }
    },
    /**
     * True when the fault is the device's: the push service has taken this very token for another
     * one. Otherwise the token is replaced, though not within an hour of its signing.
     */
    refused(audience: string, header: string): boolean {
      const token = tokens.get(audience);
      if (token?.value !== header) {
        return false;
      }
      if (!token.accepted && clock.now().getTime() - token.signed >= REPLACE_MS) {
        tokens.delete(audience);
      }
      return token.accepted;
    },
  };
}
export type Vapid = ReturnType<typeof createVapid>;
