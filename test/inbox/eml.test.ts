import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { projectDirectory } from "@/projects/layout";
import { mail, TEAM } from "@/test/inbox/mail";
import { read, SHOP, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import { request } from "@/test/projects/fixture";
import { deleteProject, PRIMARY } from "@/test/projects/lifecycle-fixture";
import { untilState } from "@/test/wait";

let f: Wired;
let mailbox: string;
let authorization: string;
beforeEach(async () => {
  f = await wired();
  mailbox = (await f.mailbox("main", TEAM)).uuid;
  authorization = await f.apiUser("main", ["inbox:manage"]);
});
afterEach(() => f.close());

const params = () => `mailbox=${mailbox}&direction=inbound&folder=inbox&read=false&starred=true`;
const mount = "/api/instance/inbox/projects/main";
const session = () => ({ cookie: f.operator.cookie, "x-csrf-token": f.operator.csrf });
const upload = async (
  body: BodyInit,
  query = params(),
  headers: Record<string, string> = { authorization },
  base = "/api/inbox",
) =>
  read<{ message: string; thread: string; duplicate: boolean }>(
    await request(f.port, PRIMARY, `${base}/import/eml?${query}`, {
      method: "POST",
      headers: { "content-type": "message/rfc822", ...headers },
      body,
    }),
  );

test("a selected original and its attachment survive import, retry and deletion in just one mailbox", async () => {
  const raw = Buffer.from(
    [
      "From: Sender <sender@example.test>",
      "To: undisclosed-recipients:;",
      "Authentication-Results: example.test; dkim=pass; spf=pass",
      "Subject: Original",
      "Date: Wed, 10 Jan 2024 10:00:00 +0100",
      "Message-ID: <original@example.test>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="part"',
      "",
      "--part",
      "Content-Type: text/plain",
      "",
      "Hello",
      "--part",
      "Content-Type: application/octet-stream",
      "Content-Disposition: attachment; filename=bytes.bin",
      "Content-Transfer-Encoding: base64",
      "",
      "AP+A",
      "--part--",
      "",
    ].join("\r\n"),
  );
  const first = await upload(raw, params() + "&received_at=2024-01-11T00:00:00Z");
  expect(first.status).toBe(200);
  expect(first.data.duplicate).toBe(false);
  const { thread, message } = first.data;
  const retry = await upload(raw, params().replace("read=false", "read=true"), session(), mount);
  expect(retry.data).toEqual({ thread, message, duplicate: true });
  const stored = await f.thread("main", thread);
  expect(stored).toMatchObject({
    folder: "inbox",
    mailbox_uuid: mailbox,
    is_starred: true,
    message_count: 1,
    unread_count: 1,
  });
  const item = stored.messages[0]!;
  expect(item).toMatchObject({
    uuid: message,
    status: "received",
    direction: "inbound",
    is_read: false,
    sender: { level: "unchecked" },
    delivered_to: TEAM,
    message_at: "2024-01-10T09:00:00.000Z",
  });
  const download = async (path: string) => {
    const response = await f.call("GET", mount + path);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  };
  expect(await download(`/messages/${message}/raw`)).toEqual(raw);
  expect(item.attachments[0]?.filename).toBe("bytes.bin");
  expect(await download(`/attachments/${item.attachments[0]!.uuid}`)).toEqual(
    Buffer.from([0, 255, 128]),
  );
  expect(f.pushes()).toEqual([]);
  const uuids = [thread];
  expect((await f.app("main", "PATCH", "/threads", { uuids, folder: "trash" })).status).toBe(200);
  expect((await f.app("main", "DELETE", "/threads", { uuids })).status).toBe(200);
  expect((await upload(raw)).status).toBe(409);
  expect(await f.threads("main")).toHaveLength(0);
  const second = await f.mailbox("main", SHOP);
  expect((await upload(raw, params().replace(mailbox, second.uuid))).data.duplicate).toBe(false);
  expect((await f.threads("main")).map((t) => t.mailbox_uuid)).toEqual([second.uuid]);
});

test("outbound history records Sent at the original receipt time without sending", async () => {
  const received = "2021-08-03T11:03:40.123Z";
  const raw = mail({
    from: TEAM,
    to: "guest@example.test",
    headers: ["Date: 1 Jan 2099 00:00:00 +0000"],
  });
  const result = await upload(
    raw,
    `mailbox=${mailbox}&direction=outbound&folder=archive&read=true&starred=false&received_at=${received}`,
    session(),
    mount,
  );
  expect(result.status).toBe(200);
  const thread = await f.thread("main", result.data.thread);
  expect(thread).toMatchObject({ folder: "archive", is_starred: false, unread_count: 0 });
  expect(thread.messages[0]).toMatchObject({
    status: "sent",
    direction: "outbound",
    is_read: true,
    delivered_to: "",
    from: { address: TEAM },
    message_at: received,
  });
  expect((await f.threads("main", "?view=sent")).map((t) => t.uuid)).toEqual([thread.uuid]);
  expect(f.sink.messages).toEqual([]);
  expect(f.pushes()).toEqual([]);
});

test("only authorized, explicit imports for this project are accepted", async () => {
  const raw = mail();
  const reader = await f.apiUser("main", ["inbox:get", "inbox:send"]);
  for (const headers of [{}, { authorization: reader }]) {
    expect((await upload(raw, params(), headers)).status).toBe(403);
  }
  expect((await upload(raw, params(), { authorization }, mount)).status).toBe(401);
  expect((await upload(raw, params(), { cookie: f.operator.cookie }, mount)).status).toBe(403);
  const other = await f.mailbox("other", SHOP);
  expect((await upload(raw, params().replace(mailbox, other.uuid))).status).toBe(404);
  expect(
    (await upload(raw, params(), { authorization, "content-type": "application/zip" })).status,
  ).toBe(415);
  expect((await upload("")).status).toBe(400);
  for (const query of [
    params().replace(mailbox, TEAM),
    params().replace("inbound", "sent"),
    params().replace("folder=inbox", "folder=trash"),
    params().replace("read=false", "read=0"),
    params().replace("&starred=true", ""),
    params() + "&received_at=2024-02-31T12:00:00Z",
    params() + "&received_at=yesterday",
    params() + "&mailbox=" + other.uuid,
    params() + "&delivered_to=" + SHOP,
    params() + "&from=" + TEAM,
    params() + "&verdicts=PASS",
  ]) {
    expect((await upload(raw, query)).status).toBe(400);
  }
  expect(await f.threads("main")).toHaveLength(0);
  expect(await f.threads("other")).toHaveLength(0);
});

async function slowUpload(during: () => Promise<void>, via: "project" | "instance" = "project") {
  const end = Promise.withResolvers<void>();
  const body = new ReadableStream({
    async start(controller) {
      const raw = Buffer.from(mail());
      controller.enqueue(raw.subarray(0, -1));
      await end.promise;
      controller.enqueue(raw.subarray(-1));
      controller.close();
    },
  });
  const pending = via === "project" ? upload(body) : upload(body, params(), session(), mount);
  try {
    // An unknown mailbox can never start a connection, even if this probe arrives first.
    const probe = {
      mailbox: crypto.randomUUID(),
      host: "127.0.0.1",
      username: "test",
      password: "fixture",
    };
    await untilState(
      async () => (await f.app("main", "POST", "/import/imap", probe)).status === 429,
      { label: "upload has the project import slot" },
    );
    await during();
  } finally {
    end.resolve();
  }
  return pending;
}

test("a slow upload holds the project import slot and rechecks the switch before delivery", async () => {
  const result = await slowUpload(async () => {
    expect((await upload(mail())).status).toBe(429);
    await f.settings({ "inbox.enabled": false });
  });
  expect(result.status).toBe(404);
  await f.settings({ "inbox.enabled": true });
  expect(await f.threads("main")).toHaveLength(0);
  expect((await upload(mail())).data.duplicate).toBe(false);
});

test("revoking a project token during an upload prevents delivery", async () => {
  const user = await f.project<{ id: number }>(
    "main",
    "GET",
    "/api/profile",
    undefined,
    authorization,
  );
  const result = await slowUpload(async () => {
    expect((await f.project("main", "DELETE", `/api/users/${user.data.id}`)).status).toBe(200);
  });
  expect(result.status).toBe(403);
  expect(await f.threads("main")).toHaveLength(0);
});

for (const via of ["project", "instance"] as const) {
  test(`a late ${via} upload returns 503 after project deletion drains and closes the inbox`, async () => {
    const result = await slowUpload(async () => {
      const removal = deleteProject(f, "main");
      await untilState(async () => (await f.app("main", "GET", "/threads")).status === 404, {
        label: "main off the routing table",
      });
      f.clock.advance(5000);
      expect((await removal).status).toBe(200);
      expect(await f.logs()).toContain(
        "Deleting project main: 1 request still running after 5 s was cut",
      );
    }, via);
    expect(result).toMatchObject({ status: 503, message: "Project stopped" });
    expect(existsSync(projectDirectory(f.dataDir, "main"))).toBe(false);
    expect((await f.app("main", "GET", "/threads")).status).toBe(404);
    expect(await f.threads("other")).toHaveLength(0);
  });
}
