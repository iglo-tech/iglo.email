import { expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { encrypt, fitPayload } from "@/push/encrypt";
import type { PushPayload } from "@/inbox/types";
import { decrypt, payload } from "@/test/push/fixture";
import { asBody } from "@/test/read-body";

const bytes = (value: string) => new Uint8Array(Buffer.from(value, "base64url"));

test("the RFC 8291 appendix example", async () => {
  const sender = {
    publicKey: bytes(
      "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    ),
    salt: bytes("DGv6ra1nlYgDCS1FRnbzlw"),
  };
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
      x: Buffer.from(sender.publicKey.subarray(1, 33)).toString("base64url"),
      y: Buffer.from(sender.publicKey.subarray(33)).toString("base64url"),
    },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const body = await encrypt(
    Buffer.from("When I grow up, I want to be a watermelon"),
    {
      p256dh: bytes(
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      ),
      auth: bytes("BTBZMqHH6r4Tts7J_aSIgg"),
    },
    { ...sender, privateKey },
  );
  expect(Buffer.from(body).toString("base64url")).toBe(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

test("a payload of any size fits in 4096 bytes and a receiver can read it", async () => {
  const keys = createECDH("prime256v1");
  keys.generateKeys();
  const auth = randomBytes(16);
  const receiver = { p256dh: new Uint8Array(keys.getPublicKey()), auth: new Uint8Array(auth) };
  const short = payload();
  expect(JSON.parse(Buffer.from(fitPayload(short)).toString())).toEqual(short);
  for (const long of [
    payload({ body: "a".repeat(20_000) }),
    payload({ body: "zażółć 🚀".repeat(3000) }),
    payload({ body: '"\\\u0001'.repeat(3000) }),
    payload({ title: "ü".repeat(6000), body: "preview" }),
  ]) {
    const body = await encrypt(fitPayload(long), receiver);
    expect(body.length).toBeLessThanOrEqual(4096);
    // Shortened, not emptied: the message is nearly full.
    expect(body.length).toBeGreaterThan(4000);
    const read = asBody<PushPayload>(JSON.parse(decrypt(Buffer.from(body), keys, auth).toString()));
    expect(read).toMatchObject({ id: long.id, url: long.url, tag: long.tag, badge: 1 });
    expect(long.body.startsWith(read.body.replace(/…$/, ""))).toBe(true);
    expect(read.body.isWellFormed() && read.title.isWellFormed()).toBe(true);
  }
});
