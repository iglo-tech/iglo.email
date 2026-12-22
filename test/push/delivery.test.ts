import { afterEach, beforeEach, expect, test } from "bun:test";
import { openDatabase } from "@/db/connection";
import { placeRestoreHold } from "@/settings/hold";
import {
  PRIVATE_HOST,
  answer,
  device,
  hang,
  payload,
  pushFixture,
  vapid,
} from "@/test/push/fixture";
import type { PushFixture } from "@/test/push/fixture";

const HOUR = 3_600_000;

let push: PushFixture;
beforeEach(async () => {
  push = await pushFixture();
});
afterEach(async () => {
  await push.close();
  expect(push.f.failures).toEqual([]);
});

test("one push per device and message, encrypted and signed, then the row is gone", async () => {
  const phone = device("phone");
  const laptop = device("laptop");
  await push.subscribe(phone);
  await push.subscribe(laptop);
  const message = payload();
  expect(push.queue(message)).toBe(2);
  expect(push.queue(message)).toBe(0);
  await push.until(() => push.service.received.length >= 2);
  await push.pass(5000);
  for (const target of [phone, laptop]) {
    const requests = push.service.at(target.name);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(target.payload(request)).toEqual(message);
    expect(request.body.length).toBeLessThanOrEqual(4096);
    expect(request.headers.get("content-encoding")).toBe("aes128gcm");
    expect(request.headers.get("urgency")).toBe("high");
    expect(request.headers.get("topic")).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const ttl = Number(request.headers.get("ttl"));
    expect(ttl).toBeGreaterThan(86_000);
    expect(ttl).toBeLessThanOrEqual(86_400);
    const { header, claims } = vapid(request);
    expect(header.alg).toBe("ES256");
    expect(claims.aud).toBe("https://push.example.net");
    expect(claims.sub).toBe("https://127.0.0.1");
    const left = claims.exp * 1000 - push.clock.now().getTime();
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(24 * HOUR);
  }
  // The request went to the address that was checked, under the endpoint's own name.
  expect(push.service.connected[0]).toEqual({ address: "93.184.216.34", host: "push.example.net" });
  const published = await push.f.call("GET", "/api/instance/push/key");
  expect(await published.json()).toEqual({
    data: { public_key: vapid(push.service.received[0]!).key },
  });
  const devices = await push.devices();
  expect(devices.map((item) => item.last_error)).toEqual([null, null]);
  expect(devices.every((item) => item.last_success_at !== null)).toBe(true);
  // Delivered rows are removed: the same message queued again is a new one.
  expect(push.queue(message)).toBe(2);
});

test("the token is reused until it nears its expiry", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  const send = async (count: number) => {
    push.queue(payload());
    await push.until(() => push.service.received.length === count);
  };
  await send(1);
  await send(2);
  push.clock.advance(11.5 * HOUR);
  await send(3);
  const [first, second, third] = push.service.received.map((request) => vapid(request));
  expect(second!.token).toBe(first!.token);
  expect(third!.token).not.toBe(first!.token);
  expect(third!.key).toBe(first!.key);
});

test("404 and 410 remove the device and its queue; the other device is untouched", async () => {
  const [gone, missing, kept] = [device("gone"), device("missing"), device("kept")];
  for (const target of [gone, missing, kept]) {
    await push.subscribe(target);
  }
  push.service.on("gone", answer(410));
  push.service.on("missing", answer(404));
  push.queue(payload());
  await push.until(() => push.service.received.length >= 3);
  await push.pass();
  expect((await push.devices()).map((item) => item.label)).toEqual(["kept"]);
  expect(push.queue(payload())).toBe(1);
});

test("429 waits as long as asked and 500 backs off until the message expires", async () => {
  const limited = device("limited");
  const broken = device("broken");
  await push.subscribe(limited);
  await push.subscribe(broken);
  push.service.on("limited", answer(429, { "Retry-After": "600" }));
  push.service.on("broken", answer(500));
  push.queue(payload());
  await push.until(() => push.service.received.length >= 2);
  await push.pass();
  expect((await push.devices()).map((item) => item.last_error)).toEqual([
    "The push service answered HTTP 429",
    "The push service answered HTTP 500",
  ]);
  // 500: 30 s, then a minute. 429: nothing before the ten minutes are over, for any message.
  await push.pass(20_000);
  expect(push.service.at("broken")).toHaveLength(1);
  await push.until(() => push.service.at("broken").length === 2);
  push.queue(payload());
  await push.pass(5000);
  await push.pass(300_000);
  expect(push.service.at("limited")).toHaveLength(1);
  push.service.on("limited", answer(201));
  push.clock.advance(300_000);
  await push.until(() => push.service.at("limited").length === 3);
  await push.pass();
  expect((await push.devices())[0]?.last_error).toBeNull();
  // Past the day nothing is sent any more.
  push.clock.advance(25 * HOUR);
  await push.pass();
  const count = push.service.at("broken").length;
  await push.pass(2 * HOUR);
  await push.pass(2 * HOUR);
  expect(push.service.at("broken")).toHaveLength(count);
});

test("a hanging device delays nobody and times out after ten seconds", async () => {
  const stuck = device("stuck");
  const phone = device("phone");
  await push.subscribe(stuck);
  await push.subscribe(phone);
  push.service.on("stuck", hang);
  for (let message = 0; message < 6; message++) {
    push.queue(payload());
  }
  await push.until(() => push.service.at("phone").length === 6, 100);
  // Two requests in flight at most: the rest of its queue waits for them.
  expect(push.service.at("stuck")).toHaveLength(2);
  expect((await push.devices())[0]?.last_error).toBeNull();
  await push.until(async () => (await push.devices())[0]?.last_error !== null);
  expect((await push.devices())[0]?.last_error).toBe("The push service did not answer in time");
});

test("redirects are not followed and refusals are reported without the endpoint", async () => {
  const moved = device("moved");
  const refused = device("refused");
  const bad = device("bad");
  await push.subscribe(moved);
  await push.subscribe(refused);
  await push.subscribe(bad);
  push.service.on("moved", answer(307, { Location: `https://${PRIVATE_HOST}/send/inside` }));
  push.service.on("refused", answer(403));
  push.service.on("bad", answer(400));
  const message = payload();
  push.queue(message);
  await push.until(() => push.service.received.length >= 3);
  await push.pass();
  expect(push.service.at("inside")).toHaveLength(0);
  expect((await push.devices()).map((item) => item.last_error)).toEqual([
    "The push service answered HTTP 307",
    "The push service answered HTTP 403",
    "The push service answered HTTP 400",
  ]);
  // A refused signature is tried again, a refused message is not.
  await push.until(() => push.service.at("refused").length === 2);
  expect(push.service.at("moved")).toHaveLength(1);
  expect(push.service.at("bad")).toHaveLength(1);
  const logs = await push.f.logs();
  expect(logs).toContain("A push service refused a notification for device");
  expect(logs).toContain("HTTP 403");
  for (const secret of ["/send/", "push.example.net", message.title, message.body]) {
    expect(logs).not.toContain(secret);
  }
});

test("a name that resolves to a private address is never connected to", async () => {
  const inside = device("inside", PRIVATE_HOST);
  await push.subscribe(inside);
  push.queue(payload());
  await push.until(async () => (await push.devices())[0]?.last_error !== null);
  expect((await push.devices())[0]?.last_error).toBe("The endpoint is not a public address");
  expect(push.service.connected).toHaveLength(0);
  expect(push.service.received).toHaveLength(0);
});

test("a crash before the answer is recorded sends the same message again under the same tag", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  push.service.on("phone", hang);
  const message = payload();
  push.queue(message);
  await push.until(() => push.service.received.length === 1, 100);
  push.service.on("phone", answer(201));
  push = await push.restart();
  await push.until(() => push.service.received.length === 2);
  await push.pass(5000);
  expect(push.service.received).toHaveLength(2);
  const [first, second] = push.service.received;
  expect(phone.payload(second!)).toEqual(message);
  expect(second!.headers.get("topic")).toBe(first!.headers.get("topic"));
  expect((await push.devices())[0]?.last_success_at).not.toBeNull();
});

test("a queued message and the key survive a restart", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  push.service.on("phone", answer(503));
  push.queue(payload());
  await push.until(() => push.service.received.length === 1);
  await push.pass();
  push.service.on("phone", answer(201));
  push = await push.restart();
  await push.until(() => push.service.received.length === 2);
  const [first, second] = push.service.received.map((request) => vapid(request));
  expect(second!.key).toBe(first!.key);
});

test("the loop goes on after a failed database read", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  const db = openDatabase(push.dataDir, "instance.db");
  try {
    db.run("ALTER TABLE push_outbox RENAME TO push_outbox_away");
    await push.pass(2000);
    db.run("ALTER TABLE push_outbox_away RENAME TO push_outbox");
  } finally {
    db.close();
  }
  push.queue(payload());
  await push.until(() => push.service.received.length === 1);
});

test("nothing is sent while the restore hold is on", async () => {
  const phone = device("phone");
  const { uuid } = await push.subscribe(phone);
  push = await push.restart((dataDir) => {
    const db = openDatabase(dataDir, "instance.db");
    placeRestoreHold(db, "2026-01-01T00:00:00.000Z");
    db.close();
  });
  push.queue(payload());
  await push.pass(5000);
  await push.pass(HOUR);
  const test = await push.f.call("POST", `/api/instance/push/subscriptions/${uuid}/test`);
  expect(test.status).toBe(503);
  expect(await test.json()).toMatchObject({ code: "held" });
  expect(push.service.received).toHaveLength(0);
});
