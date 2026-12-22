// Native: Web Push message encryption (RFC 8291) in one `aes128gcm` record (RFC 8188), with Web
// Crypto only.
import type { PushPayload } from "@/inbox/types";

/** The largest body every push service takes (RFC 8030). */
const MAX_BODY = 4096;
/** Salt, record size, key id length and the sender's 65-byte key. */
const HEADER = 16 + 4 + 1 + 65;
/** The last record's delimiter and the GCM tag. */
export const MAX_PLAINTEXT = MAX_BODY - HEADER - 1 - 16;

const ECDH = { name: "ECDH", namedCurve: "P-256" };
type Bytes = Uint8Array<ArrayBuffer>;

export interface Sender {
  readonly salt: Bytes;
  readonly privateKey: CryptoKey;
  /** Uncompressed, 65 bytes. */
  readonly publicKey: Bytes;
}

/** A browser's key as a point on the curve; rejects anything else. */
export function importReceiverKey(p256dh: Bytes) {
  return crypto.subtle.importKey("raw", p256dh, ECDH, false, []);
}

async function newSender(): Promise<Sender> {
  const pair = await crypto.subtle.generateKey(ECDH, false, ["deriveBits"]);
  return {
    salt: crypto.getRandomValues(new Uint8Array(16)),
    privateKey: pair.privateKey,
    publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
  };
}

async function hkdf(secret: ArrayBuffer, salt: Bytes, info: Bytes, bytes: number) {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8);
}

/** The request body for one message. `sender` is fresh for every message. */
export async function encrypt(
  plaintext: Uint8Array,
  receiver: { p256dh: Bytes; auth: Bytes },
  sender?: Sender,
): Promise<Bytes> {
  if (plaintext.length > MAX_PLAINTEXT) {
    throw new RangeError("Push message too large");
  }
  const { salt, privateKey, publicKey } = sender ?? (await newSender());
  const secret = await crypto.subtle.deriveBits(
    { name: "ECDH", public: await importReceiverKey(receiver.p256dh) },
    privateKey,
    256,
  );
  const material = await hkdf(
    secret,
    receiver.auth,
    Buffer.concat([Buffer.from("WebPush: info\0"), receiver.p256dh, publicKey]),
    32,
  );
  const contentKey = await crypto.subtle.importKey(
    "raw",
    await hkdf(material, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const nonce = await hkdf(material, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    contentKey,
    Buffer.concat([plaintext, Buffer.from([2])]),
  );
  const header = Buffer.alloc(HEADER);
  header.set(salt, 0);
  header.writeUInt32BE(MAX_BODY, 16);
  header.writeUInt8(publicKey.length, 20);
  header.set(publicKey, 21);
  return Buffer.concat([header, Buffer.from(sealed)]);
}

/** The payload as sent: the preview, then the title, shortened until it fits. */
export function fitPayload(payload: PushPayload): Bytes {
  let fitted = payload;
  let bytes = Buffer.from(JSON.stringify(fitted));
  for (const field of ["body", "title"] as const) {
    const characters = Array.from(fitted[field]);
    let kept = characters.length;
    while (bytes.length > MAX_PLAINTEXT && kept > 0) {
      // A character takes at most six bytes as JSON, so this never cuts more than it must.
      kept = Math.max(0, kept - Math.max(1, Math.ceil((bytes.length - MAX_PLAINTEXT) / 6)));
      const shortened = kept ? `${characters.slice(0, kept).join("")}…` : "";
      fitted = Object.assign({}, fitted, { [field]: shortened });
      bytes = Buffer.from(JSON.stringify(fitted));
    }
  }
  return bytes;
}
