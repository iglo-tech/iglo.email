// What ends a queued notification: its project, the inbox switch, or the admin's password.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { openDatabase } from "@/db/connection";
import { projectDirectory } from "@/projects/layout";
import { instanceLogin } from "@/test/projects/admin-fixture";
import { request } from "@/test/projects/fixture";
import { createProject, deleteProject } from "@/test/projects/lifecycle-fixture";
import { answer, device, payload, pushFixture } from "@/test/push/fixture";
import type { Device, PushFixture } from "@/test/push/fixture";

const DEVICES = "/api/instance/push/subscriptions";

let push: PushFixture;
beforeEach(async () => {
  push = await pushFixture();
});
afterEach(async () => {
  await push.close();
  expect(push.f.failures).toEqual([]);
});

/** A device whose push service is down, so that what is queued for it stays. */
async function waiting(target: Device, project: string) {
  await push.subscribe(target);
  push.service.on(target.name, answer(503));
  push.queue(payload(), project);
  await push.until(() => push.service.at(target.name).length === 1);
  await push.pass();
  push.service.on(target.name, answer(201));
}

/** Queues one more for `main` and waits for it: the loop has been past anything due before. */
async function delivers(target: Device, expected: number) {
  const marker = payload();
  push.queue(marker);
  await push.pass(31_000);
  await push.until(() => push.service.at(target.name).length >= expected);
  await push.pass();
  expect(push.service.at(target.name)).toHaveLength(expected);
  expect(target.payload(push.service.at(target.name)[expected - 1]!)).toEqual(marker);
}

async function remove(slug: string) {
  let status = 0;
  void deleteProject(push.f, slug).then((response) => {
    status = response.status;
  });
  await push.until(() => status !== 0, 1);
  expect(status).toBe(200);
}

test("a deleted project's queued notifications are never sent", async () => {
  const phone = device("phone");
  await waiting(phone, "other");
  await remove("other");
  // Nor does a new project that takes the slug inherit them.
  await createProject(push.f, { slug: "other", name: "Again", hostname: "other.example.com" });
  await delivers(phone, 2);
});

test("a notification claimed while its project is deleted is not sent", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  const resolve = push.service.holdLookups();
  push.queue(payload(), "other");
  await push.until(() => push.service.lookups.waiting === 1, 1);
  await remove("other");
  resolve();
  await push.pass(100);
  expect(push.service.received).toHaveLength(0);
  await delivers(phone, 1);
});

test("turning the inbox off forgets what is queued, also once it is on again", async () => {
  const phone = device("phone");
  await waiting(phone, "main");
  for (const enabled of [false, true]) {
    await push.f.call("PUT", "/api/instance/settings/inbox.enabled", enabled);
  }
  await delivers(phone, 2);
});

test("a project that cannot be read for a while keeps its queue", async () => {
  const phone = device("phone");
  await waiting(phone, "other");
  const db = openDatabase(projectDirectory(push.dataDir, "other"));
  db.run("ALTER TABLE inbox_state RENAME TO inbox_state_away");
  try {
    await push.pass(31_000);
    await push.until(() => push.service.at("phone").length === 2);
  } finally {
    db.run("ALTER TABLE inbox_state_away RENAME TO inbox_state");
    db.close();
  }
});

test("a new admin password removes every device and what waits for it", async () => {
  const phone = device("phone");
  await waiting(phone, "main");
  const changed = await push.f.call("PUT", "/api/instance/account/password", {
    current: push.f.admin.password,
    password: "a-new-password",
  });
  expect(changed.status).toBe(200);
  // The session that changed it stays.
  expect(await push.devices()).toEqual([]);
  const refreshed = await push.f.call("POST", DEVICES, { ...phone.subscription, refresh: true });
  expect(refreshed.status).toBe(404);
  const tablet = device("tablet");
  await push.subscribe(tablet);
  await delivers(tablet, 1);
  expect(push.service.at("phone")).toHaveLength(1);
});

test("a notification claimed while the password changes is not sent to the phone", async () => {
  const phone = device("phone");
  await push.subscribe(phone);
  const resolve = push.service.holdLookups();
  push.queue(payload());
  await push.until(() => push.service.lookups.waiting === 1, 1);
  const changed = await push.f.call("PUT", "/api/instance/account/password", {
    current: push.f.admin.password,
    password: "a-new-password",
  });
  expect(changed.status).toBe(200);
  resolve();
  await push.pass(100);
  await push.pass();
  expect(push.service.received).toHaveLength(0);
});

test("a subscription held open across a password change is not saved", async () => {
  const { port, admin } = push.f;
  const other = (await instanceLogin(port, "127.0.0.1", admin)).session!;
  const phone = device("phone");
  const body = JSON.stringify(phone.subscription);
  let finish!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from(body.slice(0, 10)));
      finish = () => {
        controller.enqueue(Buffer.from(body.slice(10)));
        controller.close();
      };
    },
  });
  const held = request(port, "127.0.0.1", DEVICES, {
    method: "POST",
    headers: {
      cookie: other.cookie,
      "x-csrf-token": other.csrf,
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    },
    body: stream,
  });
  // The server has checked the session and waits for the rest of the body.
  await Bun.sleep(200);
  const changed = await push.f.call("PUT", "/api/instance/account/password", {
    current: admin.password,
    password: "a-new-password",
  });
  expect(changed.status).toBe(200);
  finish();
  expect((await held).status).toBe(401);
  expect(await push.devices()).toEqual([]);
});

test("the inbox is not turned off unless its queue goes with the setting", async () => {
  const phone = device("phone");
  await waiting(phone, "main");
  const turn = async (enabled: boolean) =>
    (await push.f.call("PUT", "/api/instance/settings/inbox.enabled", enabled)).status;
  const db = openDatabase(push.dataDir, "instance.db");
  try {
    db.run(
      "CREATE TRIGGER stuck BEFORE DELETE ON push_outbox BEGIN SELECT RAISE(ABORT, 'stuck'); END",
    );
    expect(await turn(false)).toBe(500);
    db.run("DROP TRIGGER stuck");
  } finally {
    db.close();
  }
  expect(await turn(false)).toBe(200);
  expect(await turn(true)).toBe(200);
  await delivers(phone, 2);
});
