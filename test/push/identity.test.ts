// Which answer, token and key belongs to which device.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { openDatabase } from "@/db/connection";
import type { PushTest } from "@/inbox/types";
import { answer, device, hang, held, payload, pushFixture, vapid } from "@/test/push/fixture";
import type { Device, PushFixture } from "@/test/push/fixture";
import { asBody } from "@/test/read-body";

const HOUR = 3_600_000;
const DEVICES = "/api/instance/push/subscriptions";
const OTHER_KEY = "This device was set up with another server key: turn notifications on again";

let push: PushFixture;
beforeEach(async () => {
  push = await pushFixture();
});
afterEach(async () => {
  await push.close();
  expect(push.f.failures).toEqual([]);
});

const save = (body: unknown) => push.f.call("POST", DEVICES, body);
const tokens = (target: Device) =>
  push.service.at(target.name).map((request) => vapid(request).token);
const INTERRUPTED = { data: { accepted: false, error: "The test was interrupted" } };
const deviceTest = (uuid: string) =>
  push.f
    .call("POST", `${DEVICES}/${uuid}/test`)
    .then((response) => response.json())
    .catch(() => "cut");
/** As the server stops: its loops and the listener together, then the databases. */
async function stopServer() {
  const { instance } = push.f;
  let stopped = false;
  void Promise.allSettled([...instance.stop(), instance.stopServer()]).then(() => {
    stopped = true;
  });
  await push.until(() => stopped);
  await instance.close();
}

test("a late answer settles nothing of a device added since", async () => {
  const first = device("first");
  const later = device("later");
  const slow = held();
  const { uuid } = await push.subscribe(first);
  push.service.on("first", slow.answer);
  push.queue(payload());
  await push.until(() => push.service.at("first").length === 1, 100);
  expect((await push.f.call("DELETE", `${DEVICES}/${uuid}`)).status).toBe(204);
  await push.subscribe(later);
  push.service.on("later", answer(503));
  const message = payload();
  push.queue(message);
  await push.until(() => push.service.at("later").length === 1, 100);
  await push.pass(100);
  slow.reply(201);
  await push.pass(100);
  push.service.on("later", answer(201));
  await push.until(() => push.service.at("later").length === 2);
  expect(later.payload(push.service.at("later")[1]!)).toEqual(message);
});

test("a device added after a removal is not held back by the removed one's 429", async () => {
  const limited = device("limited");
  const fresh = device("fresh");
  const { uuid } = await push.subscribe(limited);
  push.service.on("limited", answer(429, { "Retry-After": "600" }));
  push.queue(payload());
  await push.until(() => push.service.at("limited").length === 1);
  await push.pass();
  await push.f.call("DELETE", `${DEVICES}/${uuid}`);
  await push.subscribe(fresh);
  push.queue(payload());
  await push.pass();
  expect(push.service.at("fresh")).toHaveLength(1);
});

test("a row claimed again is not settled by the attempt that lost it", async () => {
  const phone = device("phone");
  const slow = held();
  await push.subscribe(phone);
  push.service.on("phone", slow.answer);
  push.queue(payload());
  await push.until(() => push.service.received.length === 1, 100);
  // The wall clock steps past the lease; the request's own deadline has not run out.
  push.clock.jump(61_000);
  await push.until(() => push.service.received.length === 2, 100);
  slow.reply(400);
  await push.pass(100);
  slow.reply(503);
  await push.pass(100);
  push.service.on("phone", answer(201));
  await push.until(() => push.service.received.length === 3);
});

test("the longest Retry-After still asked for wins", async () => {
  const phone = device("phone");
  const slow = held();
  await push.subscribe(phone);
  push.service.on("phone", slow.answer);
  for (let message = 0; message < 3; message++) {
    push.queue(payload());
  }
  await push.until(() => push.service.received.length === 2, 100);
  slow.reply(429, { "Retry-After": "600" });
  await push.pass(100);
  slow.reply(429, { "Retry-After": "60" });
  await push.pass(100);
  push.service.on("phone", answer(201));
  await push.pass(61_000);
  await push.pass(HOUR / 12);
  expect(push.service.received).toHaveLength(2);
  push.clock.advance(HOUR / 6);
  await push.until(() => push.service.received.length >= 5);
});

test("concurrent first requests to a push service share one token", async () => {
  const [phone, laptop] = [device("phone"), device("laptop")];
  await push.subscribe(phone);
  await push.subscribe(laptop);
  push.queue(payload());
  await push.until(() => push.service.received.length === 2);
  expect(tokens(phone)).toEqual(tokens(laptop));
});

test("a refusal brings a new token at most once an hour", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  push.service.on("phone", answer(403));
  push.queue(payload());
  await push.until(() => push.service.received.length === 1);
  await push.until(() => push.service.received.length === 3);
  expect(new Set(tokens(phone)).size).toBe(1);
  await push.pass(HOUR);
  await push.pass(HOUR);
  push.queue(payload());
  await push.until(() => new Set(tokens(phone)).size === 2);
  const distinct = new Set(tokens(phone)).size;
  await push.pass(60_000);
  expect(new Set(tokens(phone)).size).toBe(distinct);
});

test("a device the push service says has another key is set aside and the others keep their token", async () => {
  const phone = device("phone");
  const stale = device("stale");
  await push.subscribe(phone);
  await push.subscribe(stale);
  // Apple's words for it.
  push.service.on("stale", () => Response.json({ reason: "VapidPkHashMismatch" }, { status: 400 }));
  const messages = [payload(), payload(), payload()];
  push.queue(messages[0]!);
  await push.until(async () => (await push.devices())[1]?.last_error === OTHER_KEY);
  push.queue(messages[1]!);
  push.queue(messages[2]!);
  await push.until(() => push.service.at("phone").length === 3);
  await push.pass(HOUR);
  await push.pass(HOUR);
  expect(push.service.at("stale")).toHaveLength(1);
  expect(new Set(tokens(phone)).size).toBe(1);
  expect((await save({ ...stale.subscription, refresh: true })).status).toBe(404);
  // Set up again, it gets what waited for it.
  const renewed = device("renewed");
  expect((await save({ ...renewed.subscription, old_endpoint: stale.endpoint })).status).toBe(200);
  await push.until(() => push.service.at("renewed").length === 3);
  const received = push.service.at("renewed").map((request) => renewed.payload(request).id);
  expect(received.toSorted()).toEqual(messages.map((message) => message.id).toSorted());
});

test("only a complete, small answer whose reason is the mismatch sets a device aside", async () => {
  const named = '{"reason":"VapidPkHashMismatch"}';
  const answers = {
    listed: '{"reason":"Forbidden","possibleReasons":["VapidPkHashMismatch"]}',
    nested: `{"error":${named}}`,
    truncated: named.slice(0, -1),
    padded: " ".repeat(3000) + named,
    casing: '{"reason":"vapidpkhashmismatch"}',
  };
  const devices = Object.keys(answers).map((name) => device(name));
  for (const target of devices) {
    await push.subscribe(target);
  }
  for (const [name, body] of Object.entries(answers)) {
    push.service.on(name, () => new Response(body, { status: 403 }));
  }
  push.queue(payload());
  await push.until(() => push.service.received.length === devices.length);
  await push.pass();
  expect((await push.devices()).map((item) => [item.label, item.last_error])).toEqual(
    devices.map((target) => [target.name, "The push service answered HTTP 403"]),
  );
  for (const target of devices) {
    push.service.on(target.name, answer(201));
  }
  await push.until(() => push.service.received.length === 2 * devices.length);
  await push.pass();
  expect((await push.devices()).map((item) => item.last_error)).toEqual(devices.map(() => null));
});

test("a refresh leaves both records alone when either has another key", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  push = await push.restart((dataDir) => {
    const db = openDatabase(dataDir, "instance.db");
    db.run("DELETE FROM push_vapid_key");
    db.close();
  });
  const current = device("current");
  await push.subscribe(current);
  const message = payload();
  push.queue(message);
  await push.until(() => push.service.at("current").length === 1);
  const merge = { ...current.subscription, old_endpoint: phone.endpoint, refresh: true };
  expect((await save(merge)).status).toBe(404);
  expect(await push.devices()).toHaveLength(2);
  // The old record kept its mail for an explicit setup.
  const renewed = device("renewed");
  expect((await save({ ...renewed.subscription, old_endpoint: phone.endpoint })).status).toBe(200);
  await push.until(() => push.service.at("renewed").length === 1);
  expect(renewed.payload(push.service.at("renewed")[0]!)).toEqual(message);
});

test("a phone refused once is tried again and recovers, across a restart too", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  push.queue(payload());
  await push.until(() => push.service.received.length === 1);
  await push.pass();
  push.service.on("phone", answer(403));
  const message = payload();
  push.queue(message);
  await push.until(() => push.service.received.length === 2);
  await push.pass();
  push.service.on("phone", answer(201));
  push = await push.restart();
  await push.until(() => push.service.received.length === 3);
  expect(phone.payload(push.service.received[2]!)).toEqual(message);
  await push.pass();
  expect((await push.devices())[0]?.last_error).toBeNull();
  expect((await save({ ...phone.subscription, refresh: true })).status).toBe(200);
});

test("a clock stepping back a little does not bring a new token", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  push.queue(payload());
  await push.until(() => push.service.received.length === 1);
  await push.pass();
  push.clock.jump(-5000);
  push.queue(payload());
  await push.until(() => push.service.received.length === 2);
  expect(new Set(tokens(phone)).size).toBe(1);
});

test("a device set up with a key the server no longer has is told so and not tried", async () => {
  const phone = device("phone");
  const { uuid } = await push.subscribe(phone);
  const publicKey = async () =>
    asBody<{ data: { public_key: string } }>(
      await (await push.f.call("GET", "/api/instance/push/key")).json(),
    ).data.public_key;
  const before = await publicKey();
  push = await push.restart((dataDir) => {
    const db = openDatabase(dataDir, "instance.db");
    db.run("DELETE FROM push_vapid_key");
    db.close();
  });
  const message = payload();
  push.queue(message);
  await push.pass(5000);
  expect((await save({ ...phone.subscription, refresh: true })).status).toBe(404);
  expect((await push.devices()).map((item) => item.last_error)).toEqual([OTHER_KEY]);
  const tested = await push.f.call("POST", `${DEVICES}/${uuid}/test`);
  expect(asBody<{ data: PushTest }>(await tested.json()).data).toEqual({
    accepted: false,
    error: OTHER_KEY,
  });
  expect(push.service.received).toHaveLength(0);
  expect(await publicKey()).not.toBe(before);
  // Nor does a browser's new endpoint carry the record over to the new key on a refresh.
  const rotated = device("rotated");
  const sync = { ...rotated.subscription, old_endpoint: phone.endpoint, refresh: true };
  expect((await save(sync)).status).toBe(404);
  expect((await push.devices()).map((item) => [item.uuid, item.last_error])).toEqual([
    [uuid, OTHER_KEY],
  ]);
  await push.pass(5000);
  expect(push.service.received).toHaveLength(0);
  const renewed = device("renewed");
  expect((await save({ ...renewed.subscription, old_endpoint: phone.endpoint })).status).toBe(200);
  await push.until(() => push.service.at("renewed").length === 1);
  expect(renewed.payload(push.service.at("renewed")[0]!)).toEqual(message);
  expect(vapid(push.service.at("renewed")[0]!).key).toBe(await publicKey());
  expect((await save({ ...renewed.subscription, refresh: true })).status).toBe(200);
});

test("notifications that expire unsent stay on the device until one gets through", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  push.service.on("phone", answer(500));
  push.queue(payload());
  push.queue(payload());
  await push.until(() => push.service.received.length === 2);
  await push.pass();
  await push.pass(25 * HOUR);
  expect((await push.devices())[0]?.last_error).toBe(
    "2 notifications expired unsent. The push service answered HTTP 500",
  );
  // A later failure does not hide them.
  push.queue(payload());
  await push.until(() => push.service.received.length === 3);
  await push.pass();
  expect((await push.devices())[0]?.last_error).toStartWith("2 notifications expired unsent");
  push.service.on("phone", answer(201));
  await push.until(() => push.service.received.length === 4);
  await push.pass();
  expect((await push.devices())[0]?.last_error).toBeNull();
});

test("a late 404 for an endpoint the browser replaced leaves the device", async () => {
  const phone = device("phone");
  const rotated = device("rotated");
  const slow = held();
  const { uuid } = await push.subscribe(phone);
  push.service.on("phone", slow.answer);
  const message = payload();
  push.queue(message);
  await push.until(() => push.service.received.length === 1, 100);
  await save({ ...rotated.subscription, old_endpoint: phone.endpoint });
  slow.reply(404);
  await push.pass(100);
  expect((await push.devices()).map((item) => item.uuid)).toEqual([uuid]);
  await push.until(() => push.service.at("rotated").length === 1);
  expect(rotated.payload(push.service.at("rotated")[0]!)).toEqual(message);
});

test("a shutdown answers a device test at once and leaves the closed database alone", async () => {
  const phone = device("phone");
  const { uuid } = await push.subscribe(phone);
  push.service.on("phone", hang);
  const errors = spyOn(console, "error");
  try {
    const tested = deviceTest(uuid);
    await push.until(() => push.service.received.length === 1, 10);
    await stopServer();
    expect(await tested).toEqual(INTERRUPTED);
    expect(errors.mock.calls.map(String).join("\n")).not.toContain("Database has closed");
  } finally {
    errors.mockRestore();
  }
});

test("a device test cut while its refusal is still arriving records nothing", async () => {
  const phone = device("phone");
  const { uuid } = await push.subscribe(phone);
  // A status and the start of a body that never ends.
  push.service.on(
    "phone",
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(" ".repeat(10)));
          },
        }),
        { status: 403 },
      ),
  );
  const tested = deviceTest(uuid);
  await push.until(() => push.service.received.length === 1, 10);
  await Bun.sleep(200);
  await stopServer();
  expect(await tested).toEqual(INTERRUPTED);
  push = await push.restart();
  expect((await push.devices())[0]?.last_error).toBeNull();
});
