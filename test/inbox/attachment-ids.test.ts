// B192c: the client chooses an attachment's id, so an upload whose answer was lost can be repeated.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Attachment, Draft, Mailbox } from "@/inbox/types";
import { must } from "@/invariant";
import { projectDirectory } from "@/projects/layout";
import { TEAM } from "@/test/inbox/mail";
import { read, seenOf, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import { request } from "@/test/projects/fixture";
import { PRIMARY } from "@/test/projects/lifecycle-fixture";
import { asBody } from "@/test/read-body";
import { endsWithParent } from "@/test/ends-with-parent";

const MEBIBYTE = 2 ** 20;
let f: Wired;
let team: Mailbox;
let draft: Draft;
beforeAll(async () => {
  f = await wired({ alone: true });
  team = await f.mailbox("main", TEAM);
});
beforeEach(async () => {
  draft = (await f.draft("main", team)).data;
});
afterAll(() => f.close());

const put = (id: string, content: string | Uint8Array, name = "a.txt", to = draft.uuid) =>
  f.upload("main", to, name, "text/plain", Buffer.from(content), id);
const remove = (id: string, from = draft.uuid) =>
  f.app("main", "DELETE", `/drafts/${from}/attachments/${id}`);
const attachments = async () =>
  (await f.app<Draft>("main", "GET", `/drafts/${draft.uuid}`)).data.attachments;
const content = async (id: string) => (await f.app("main", "GET", `/attachments/${id}`)).text;
const stored = async () =>
  (await readdir(join(projectDirectory(f.dataDir, "main"), "inbox"))).length;
const staged = async () => {
  const names = await readdir(join(projectDirectory(f.dataDir, "main"), "stage"));
  return names.filter((name) => name.startsWith("inbox-")).length;
};

/** An upload whose last bytes wait for `finish`; `started` once the server has read its beginning. */
function slow(id: string, size = 1000) {
  const started = Promise.withResolvers<void>();
  const rest = Promise.withResolvers<void>();
  const stop = new AbortController();
  const head = `--b\r\nContent-Disposition: form-data; name="file"; filename="slow.txt"\r\nContent-Type: text/plain\r\n\r\n`;
  const answer = request(
    f.port,
    PRIMARY,
    `/api/instance/inbox/projects/main/drafts/${draft.uuid}/attachments/${id}`,
    {
      method: "PUT",
      headers: {
        cookie: f.operator.cookie,
        "x-csrf-token": f.operator.csrf,
        "content-type": "multipart/form-data; boundary=b",
      },
      signal: stop.signal,
      body: new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(Buffer.from(head + "s".repeat(size)));
          started.resolve();
          await rest.promise;
          if (!stop.signal.aborted) {
            controller.enqueue(Buffer.from("\r\n--b--\r\n"));
            controller.close();
          }
        },
      }),
    },
  ).then((response) => read<Attachment>(response));
  return {
    answer,
    started: started.promise.then(() => Bun.sleep(200)),
    finish: rest.resolve,
    stop() {
      stop.abort();
      rest.resolve();
    },
  };
}

test("the same id again answers the first file, without storing or reading another", async () => {
  const id = crypto.randomUUID();
  const first = await put(id, "first");
  expect([first.status, first.data.uuid, first.data.filename]).toEqual([200, id, "a.txt"]);
  const files = await stored();
  const second = await put(id, "second", "b.txt");
  expect([second.status, second.data]).toEqual([200, first.data]);
  // Also with a body that would be refused, and before it has arrived.
  expect((await put(id, new Uint8Array(26 * MEBIBYTE))).data).toEqual(first.data);
  const late = slow(id);
  expect((await late.answer).data).toMatchObject({ uuid: id, filename: "a.txt" });
  late.finish();
  expect((await attachments()).map(({ uuid }) => uuid)).toEqual([id]);
  expect(await content(id)).toBe("first");
  expect(await stored()).toBe(files);
});

test("a repeat is answered when the draft has no room for another file", async () => {
  const id = crypto.randomUUID();
  const first = await put(id, new Uint8Array(24 * MEBIBYTE));
  expect((await put(crypto.randomUUID(), new Uint8Array(2 * MEBIBYTE))).status).toBe(413);
  expect((await put(id, new Uint8Array(24 * MEBIBYTE))).data).toEqual(first.data);
});

test("uploads with one id that run together leave one file", async () => {
  const id = crypto.randomUUID();
  const files = await stored();
  const running = slow(id);
  await running.started;
  const answers = await Promise.all(["1", "2", "3", "4"].map((text) => put(id, text)));
  running.finish();
  const all = [...answers, await running.answer];
  expect(all.map(({ status }) => status)).toEqual(all.map(() => 200));
  expect(new Set(all.map(({ text }) => text)).size).toBe(1);
  expect(await attachments()).toHaveLength(1);
  expect(["1", "2", "3", "4"]).toContain(await content(id));
  expect([await stored(), await staged()]).toEqual([files + 1, 0]);
});

test("an id of another draft or message is refused and that file stays", async () => {
  const id = crypto.randomUUID();
  await put(id, "mine");
  const other = (await f.draft("main", team)).data.uuid;
  expect((await put(id, "theirs", "b.txt", other)).status).toBe(409);
  expect((await remove(id, other)).status).toBe(204);
  expect(await content(id)).toBe("mine");
  expect((await f.send("main", draft.uuid)).data.status).toBe("sent");
  expect((await put(id, "theirs", "b.txt", other)).status).toBe(409);
  expect((await put(id, "again")).status).toBe(404);

  const raw = [
    "From: Ana <ana@example.net>",
    `To: ${TEAM}`,
    "Subject: File",
    "MIME-Version: 1.0",
    'Content-Type: application/zip; name="a.zip"',
    "Content-Disposition: attachment; filename=a.zip",
    "",
    "zip",
  ].join("\r\n");
  const received = await f.deliver("main", team.uuid, raw);
  const [message] = (await f.thread("main", received.thread)).messages;
  const theirs = must(message?.attachments[0], "file").uuid;
  expect((await put(theirs, "x", "b.txt", other)).status).toBe(409);
});

test("an id is a lowercase UUID", async () => {
  const id = crypto.randomUUID();
  for (const bad of ["x", id.toUpperCase().replace(/^./, "A"), `${id}0`, "%2e%2e%2fetc"]) {
    expect([bad, (await put(bad, "x")).status]).toEqual([bad, 400]);
    expect([bad, (await remove(bad)).status]).toEqual([bad, 400]);
  }
  expect(await attachments()).toEqual([]);
});

test("a removed file does not come back, whenever its upload arrives", async () => {
  const files = await stored();
  const kept = crypto.randomUUID();
  const before = crypto.randomUUID();
  const running = crypto.randomUUID();
  await put(kept, "kept");
  for (const status of [204, 204]) {
    expect((await remove(kept)).status).toBe(status);
  }
  expect((await put(kept, "again")).status).toBe(409);

  expect((await remove(before)).status).toBe(204);
  expect((await put(before, "late")).status).toBe(409);

  const upload = slow(running);
  await upload.started;
  expect((await remove(running)).status).toBe(204);
  upload.finish();
  expect((await upload.answer).status).toBe(409);

  expect(await attachments()).toEqual([]);
  expect([await stored(), await staged()]).toEqual([files, 0]);
  expect((await put(crypto.randomUUID(), "new")).status).toBe(200);
  const seen = (await f.app<Draft>("main", "GET", `/drafts/${draft.uuid}`)).data;
  expect((await f.app("main", "DELETE", `/drafts/${draft.uuid}`, seenOf(seen))).status).toBe(204);
  expect((await put(kept, "again")).status).toBe(404);
  expect((await remove(kept)).status).toBe(404);
  expect(await stored()).toBe(files);
});

test("an upload does not land on a new draft with the id of the one it began on", async () => {
  const files = await stored();
  const id = crypto.randomUUID();
  const upload = slow(id);
  await upload.started;
  expect((await f.app("main", "DELETE", `/drafts/${draft.uuid}`, seenOf(draft))).status).toBe(204);
  const again = await f.draft("main", team, { uuid: draft.uuid });
  expect([again.status, again.data.uuid]).toEqual([200, draft.uuid]);
  upload.finish();
  expect((await upload.answer).status).toBe(404);
  expect(await attachments()).toEqual([]);
  expect([await stored(), await staged()]).toEqual([files, 0]);
  expect((await put(id, "new")).status).toBe(200);
});

test("a forward or an answer is of the message that was there when it was asked for", async () => {
  const files = await stored();
  const spawn = Bun.spawn;
  const open = join(f.dataDir, "open");
  for (const kind of ["forward_message", "reply_to_message"] as const) {
    const { data: source } = await f.draft("main", team);
    // The process that cleans the next text waits for the file `open`.
    const cleaning = Promise.withResolvers<void>();
    const child = spyOn(Bun, "spawn").mockImplementationOnce(
      asBody<typeof Bun.spawn>(
        (command: Array<string>, options: Parameters<typeof Bun.spawn>[1]) => {
          cleaning.resolve();
          const wait = `until [ -e "$0" ]; do /bin/sleep 0.02; done; exec "$@"`;
          return spawn(endsWithParent("/bin/sh", "-c", wait, open, ...command), options);
        },
      ),
    );
    const uuid = crypto.randomUUID();
    const answer = f.draft("main", team, { uuid, [kind]: source.uuid });
    await cleaning.promise;
    child.mockRestore();
    const path = `/drafts/${source.uuid}`;
    expect((await f.app("main", "DELETE", path, seenOf(source))).status).toBe(204);
    expect((await f.draft("main", team, { uuid: source.uuid })).status).toBe(200);
    await put(crypto.randomUUID(), "new", "a.txt", source.uuid);
    await writeFile(open, "");
    expect([kind, (await answer).status]).toEqual([kind, 404]);
    expect((await f.app("main", "GET", `/drafts/${uuid}`)).status).toBe(404);
    await rm(open);
  }
  expect(await stored()).toBe(files + 2);
});

test("a repeated forward answers its draft also when the source is gone", async () => {
  const { data: source } = await f.draft("main", team);
  const uuid = crypto.randomUUID();
  const forward = () => f.draft("main", team, { uuid, forward_message: source.uuid });
  const first = await forward();
  const path = `/drafts/${source.uuid}`;
  expect((await f.app("main", "DELETE", path, seenOf(source))).status).toBe(204);
  const again = await forward();
  expect([again.status, again.data.uuid]).toEqual([200, first.data.uuid]);
});

test("a stopped or refused upload leaves nothing and its id can be used again", async () => {
  const id = crypto.randomUUID();
  const files = await stored();
  const upload = slow(id, 5 * MEBIBYTE);
  await upload.started;
  upload.stop();
  expect(await upload.answer.catch(() => null)).toBeNull();
  expect((await put(id, new Uint8Array(26 * MEBIBYTE))).status).toBe(413);
  expect(await attachments()).toEqual([]);
  expect([await stored(), await staged()]).toEqual([files, 0]);
  expect((await put(id, "whole")).status).toBe(200);
  expect(await content(id)).toBe("whole");
});

test("the project's mount has the same route", async () => {
  const id = crypto.randomUUID();
  const authorization = await f.apiUser("main", ["inbox:get", "inbox:send"]);
  const path = `/api/inbox/drafts/${draft.uuid}/attachments/${id}`;
  const send = async () => {
    const body = new FormData();
    body.append("file", new File(["x"], "a.txt", { type: "text/plain" }));
    return read<Attachment>(
      await request(f.port, PRIMARY, path, { method: "PUT", headers: { authorization }, body }),
    );
  };
  const first = await send();
  expect([first.status, first.data.uuid]).toEqual([200, id]);
  expect((await send()).data).toEqual(first.data);
  const deleted = () => f.project("main", "DELETE", path, undefined, authorization);
  expect([(await deleted()).status, (await deleted()).status]).toEqual([204, 204]);
  expect((await send()).status).toBe(409);
});
