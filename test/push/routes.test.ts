import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PushSubscriptionRecord, PushTest } from "@/inbox/types";
import { answer, device, pushFixture } from "@/test/push/fixture";
import type { PushFixture } from "@/test/push/fixture";
import { request } from "@/test/projects/fixture";
import { asBody } from "@/test/read-body";

const DEVICES = "/api/instance/push/subscriptions";

let push: PushFixture;
beforeAll(async () => {
  push = await pushFixture();
});
afterAll(async () => {
  await push.close();
});

const save = async (body: unknown) => {
  const response = await push.f.call("POST", DEVICES, body);
  const text = await response.text();
  return { status: response.status, text };
};
const record = (text: string) => asBody<{ data: PushSubscriptionRecord }>(JSON.parse(text)).data;
const run = async (uuid: string) => {
  const response = await push.f.call("POST", `${DEVICES}/${uuid}/test`);
  return asBody<{ data: PushTest }>(await response.json()).data;
};
const clear = async () => {
  for (const item of await push.devices()) {
    await push.f.call("DELETE", `${DEVICES}/${item.uuid}`);
  }
};

test("subscribing is an upsert by endpoint and never returns the endpoint or keys", async () => {
  const phone = device("phone");
  const first = await save(phone.subscription);
  expect(first.status).toBe(200);
  const again = await save({ ...phone.subscription, label: "Safari\u202e on iPhone" });
  expect(record(again.text)).toEqual({ ...record(first.text), label: "Safari on iPhone" });
  // The browser replaced the endpoint: the record moves to the new one.
  const rotated = device("rotated");
  const moved = await save({ ...rotated.subscription, old_endpoint: phone.endpoint });
  expect(record(moved.text).uuid).toBe(record(first.text).uuid);
  const listed = await (await push.f.call("GET", DEVICES)).text();
  expect(await push.devices()).toHaveLength(1);
  for (const text of [first.text, again.text, moved.text, listed]) {
    expect(text).not.toContain("push.example.net");
    expect(text).not.toContain(rotated.subscription.keys.auth);
    expect(text).not.toContain(rotated.subscription.keys.p256dh);
  }
  const removed = await push.f.call("DELETE", `${DEVICES}/${record(first.text).uuid}`);
  expect(removed.status).toBe(204);
  expect((await push.f.call("DELETE", `${DEVICES}/${record(first.text).uuid}`)).status).toBe(404);
  expect(await push.devices()).toEqual([]);
});

test("a refresh updates a record the server has and never brings one back", async () => {
  const phone = device("phone");
  const sync = { ...phone.subscription, refresh: true };
  expect((await save(sync)).status).toBe(404);
  expect(await push.devices()).toEqual([]);
  const { uuid } = record((await save(phone.subscription)).text);
  expect(record((await save({ ...sync, label: "Renamed" })).text)).toMatchObject({
    uuid,
    label: "Renamed",
  });
  // The browser replaced the endpoint since the last start.
  const rotated = device("rotated");
  const moved = await save({
    ...rotated.subscription,
    old_endpoint: phone.endpoint,
    refresh: true,
  });
  expect(record(moved.text).uuid).toBe(uuid);
  expect(await push.devices()).toHaveLength(1);
  // The new endpoint is known by now: the same call again changes nothing.
  const repeated = await save({
    ...rotated.subscription,
    old_endpoint: phone.endpoint,
    refresh: true,
  });
  expect(record(repeated.text).uuid).toBe(uuid);
  // Both known: the old one goes.
  await save(phone.subscription);
  expect(await push.devices()).toHaveLength(2);
  const merged = await save({
    ...rotated.subscription,
    old_endpoint: phone.endpoint,
    refresh: true,
  });
  expect(record(merged.text).uuid).toBe(uuid);
  expect((await push.devices()).map((item) => item.uuid)).toEqual([uuid]);
  expect((await push.f.call("DELETE", `${DEVICES}/${uuid}`)).status).toBe(204);
  for (const body of [
    { ...rotated.subscription, refresh: true },
    { ...device("third").subscription, old_endpoint: rotated.endpoint, refresh: true },
  ]) {
    expect((await save(body)).status).toBe(404);
  }
  expect(await push.devices()).toEqual([]);
  expect((await save({ ...phone.subscription, refresh: "yes" })).status).toBe(400);
});

test("endpoints and keys that could not work are refused", async () => {
  const phone = device("phone");
  const { subscription } = phone;
  for (const endpoint of [
    "http://push.example.net/send/x",
    "https://127.0.0.1/send/x",
    "https://10.0.0.7/send/x",
    "https://[::1]/send/x",
    "https://user:secret@push.example.net/send/x",
    "not a url",
    `https://push.example.net/${"x".repeat(2100)}`,
    7,
  ]) {
    expect((await save({ ...subscription, endpoint })).status).toBe(400);
  }
  for (const keys of [
    { ...subscription.keys, auth: "short" },
    { ...subscription.keys, p256dh: Buffer.alloc(65, 4).toString("base64url") },
    {},
  ]) {
    expect((await save({ ...subscription, keys })).status).toBe(400);
  }
  expect((await save({ ...subscription, old_endpoint: "http://example.com/" })).status).toBe(400);
  expect((await save([])).status).toBe(400);
  expect(await push.devices()).toEqual([]);
});

test("the number of devices is bounded", async () => {
  for (let i = 0; i < 20; i++) {
    expect((await save(device(`device-${i}`).subscription)).status).toBe(200);
  }
  expect((await save(device("one-more").subscription)).status).toBe(409);
  // A known one still updates.
  expect((await save(device("device-3").subscription)).status).toBe(200);
  await clear();
});

test("only the instance session with its CSRF token is accepted", async () => {
  const { port, operator } = push.f;
  const call = (method: string, path: string, headers: Record<string, string>) =>
    request(port, "127.0.0.1", path, { method, headers });
  for (const path of [DEVICES, "/api/instance/push/key", "/api/instance/inbox/summary"]) {
    expect((await call("GET", path, {})).status).toBe(401);
    expect(
      (await call("GET", path, { cookie: operator.cookie, authorization: "token a:b" })).status,
    ).toBe(401);
    const answered = await call("GET", path, { cookie: operator.cookie });
    expect(answered.status).toBe(200);
    expect(answered.headers.get("cache-control")).toBe("no-store");
  }
  for (const [method, path] of [
    ["POST", DEVICES],
    ["DELETE", `${DEVICES}/${crypto.randomUUID()}`],
    ["POST", `${DEVICES}/${crypto.randomUUID()}/test`],
  ] as const) {
    expect((await call(method, path, { cookie: operator.cookie })).status).toBe(403);
    expect((await call(method, path, {})).status).toBe(401);
  }
});

test("a test says whether the push service took the message", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  const [{ uuid } = { uuid: "" }] = await push.devices();
  expect(await run(uuid)).toEqual({ accepted: true, error: null });
  expect(phone.payload(push.service.at("phone")[0]!)).toMatchObject({
    title: "iglo.email",
    body: "Notifications work on this device.",
    url: "/_/inbox/",
    badge: 0,
  });
  for (const status of [500, 302]) {
    push.service.on("phone", answer(status, { Location: "https://example.com/" }));
    expect(await run(uuid)).toEqual({
      accepted: false,
      error: `The push service answered HTTP ${status}`,
    });
    expect((await push.devices())[0]?.last_error).toBe(`The push service answered HTTP ${status}`);
  }
  push.service.on("phone", answer(410));
  expect(await run(uuid)).toEqual({
    accepted: false,
    error: "The push service no longer knows this device",
  });
  expect(await push.devices()).toEqual([]);
  expect((await push.f.call("POST", `${DEVICES}/${uuid}/test`)).status).toBe(404);
});
