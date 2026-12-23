// B192c: with the inbox turned off no inbox route is there, on either mount, and nothing goes out.
// What was stored is back when it is turned on again.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { must } from "@/invariant";
import type { Draft, Mailbox } from "@/inbox/types";
import { mail, TEAM } from "@/test/inbox/mail";
import { read, seenOf, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import { asBody } from "@/test/read-body";
import { waitWall } from "@/test/wait";

setDefaultTimeout(60_000);
let f: Wired;
let team: Mailbox;
beforeEach(async () => {
  f = await wired({ alone: true });
  team = await f.mailbox("main", TEAM);
});
afterEach(() => f.close());
const turn = (on: boolean) => f.settings({ "inbox.enabled": on });
const UNKNOWN = "404 unknown endpoint";

test("off, every inbox route is unknown to credentials that worked; on, all is back", async () => {
  const token = await f.apiUser("main", ["inbox:get", "inbox:send", "inbox:manage"]);
  const received = await f.deliver("main", team.uuid, mail({ id: "a@example.net" }));
  const { data: draft } = await f.draft("main", team);
  const api = (method: string, path: string, body?: unknown) =>
    f.project("main", method, `/api/inbox${path}`, body, token);
  const state = async () => ({
    threads: (await api("GET", "/threads")).data,
    draft: (await api("GET", `/drafts/${draft.uuid}`)).data,
    thread: await f.thread("main", received.thread),
  });
  const before = await state();
  expect((await api("GET", "/threads")).status).toBe(200);

  await turn(false);
  const routes = must(f.instance.primaryRouter(), "router")
    .list()
    .filter(({ path }) => path.startsWith("/api/inbox"));
  expect(routes.length).toBeGreaterThan(20);
  const uuid = draft.uuid;
  const requests = routes.flatMap(({ method, path }) => {
    const filled = path.replaceAll(/:\w+/g, uuid);
    return [
      [method, filled],
      [method, filled.replace("/api/inbox", "/api/instance/inbox/projects/main")],
    ] as const;
  });
  for (const [method, path] of [
    ...requests,
    ["GET", "/api/%69nbox/threads"],
    ["POST", "/api/inbox/import/imap"],
    ["GET", "/api/instance/inbox/projects/main/import/imap"],
    ["GET", "/api/instance/inbox/projects/other/threads"],
    ["GET", "/api/instance/inbox/summary"],
    ["GET", "/api/instance/inbox/unrouted"],
    ["GET", "/api/instance/inbox/kept"],
    ["GET", "/api/instance/inbox/kept/progress"],
    ["POST", "/api/instance/inbox/kept/reingest"],
    ["POST", "/api/instance/inbox/kept/1/reingest"],
    ["GET", "/api/instance/inbox/waiting"],
    ["GET", "/api/instance/push/key"],
    ["GET", "/api/instance/push/subscriptions"],
    ["GET", "/inbox"],
    ["GET", "/inbox/main"],
    ["POST", "/webhooks/service/ses/inbound"],
  ] as const) {
    const body = ["POST", "PUT", "PATCH", "DELETE"].includes(method) ? seenOf(draft) : undefined;
    for (const answer of [
      await read(await f.call(method, path, body)),
      await f.project("main", method, path, body, token),
    ]) {
      expect([method, path, answer.status, answer.message]).toEqual([method, path, 404, UNKNOWN]);
    }
  }
  // The way to try the settings out before the inbox is turned on.
  const check = await read(await f.call("POST", "/api/instance/inbox/check", {}));
  expect(check.message).not.toBe(UNKNOWN);
  expect(f.sink.messages).toEqual([]);

  await turn(true);
  expect(await state()).toEqual(before);
  expect((await api("POST", `/drafts/${uuid}/send`, seenOf(draft))).data.status).toBe("sent");
  expect(f.sink.messages).toHaveLength(1);
});

test("a message already with the mail server finishes; one that waits for a connection does not go", async () => {
  const { data } = await read<{ smtp: Array<Record<string, unknown>> }>(
    await f.call("GET", "/api/instance/settings"),
  );
  await f.settings({ smtp: [{ ...data.smtp[0], password: "", max_conns: 1 }] });
  f.endpoint.hold = () => true;
  const drafts: Array<Draft> = [];
  while (drafts.length < 2) {
    drafts.push((await f.draft("main", team)).data);
  }
  const [first, second] = asBody<[Draft, Draft]>(drafts);
  const handed = f.send("main", first.uuid);
  await waitWall(() => f.sink.heldOpen() === 1);
  const waiting = f.send("main", second.uuid);
  const status = async (draft: Draft) =>
    (await f.thread("main", draft.thread_uuid)).messages[0]?.status;
  await waitWall(async () => (await status(second)) === "sending");

  await turn(false);
  f.endpoint.hold = () => false;
  f.sink.release();
  expect((await handed).data.status).toBe("sent");
  expect((await waiting).data).toMatchObject({
    status: "failed",
    status_detail: "The inbox was turned off before this went out.",
  });
  expect(f.sink.messages).toHaveLength(1);
  await turn(true);
  expect(await status(first)).toBe("sent");
});

test("a send that was still being prepared leaves its draft", async () => {
  const { data: draft } = await f.draft("main", team);
  const file = Buffer.alloc(20 * 1024 * 1024, "0123456789abcdef");
  expect((await f.upload("main", draft.uuid, "a.bin", "", file)).status).toBe(200);
  const pending = f.send("main", draft.uuid);
  let done = false;
  void pending.then(() => (done = true));
  await turn(false);
  await waitWall(() => done, { wallMs: 20_000 });
  expect([(await pending).status, (await pending).message]).toEqual([404, UNKNOWN]);
  expect(f.sink.messages).toEqual([]);
  await turn(true);
  expect((await f.app("main", "GET", `/drafts/${draft.uuid}`)).status).toBe(200);
});
