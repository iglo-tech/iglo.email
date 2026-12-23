// B192c: what a client sends is counted as it arrives, so a body without a declared length, as a
// reverse proxy may pass it on, is taken like any other and has the same limits.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { Draft, Mailbox, Message, Thread } from "@/inbox/types";
import { mail, TEAM } from "@/test/inbox/mail";
import { draftOf, read, seenOf, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import { request } from "@/test/projects/fixture";
import { PRIMARY } from "@/test/projects/lifecycle-fixture";
import { waitWall } from "@/test/wait";

setDefaultTimeout(60_000);
const MEBIBYTE = 2 ** 20;
let f: Wired;
let team: Mailbox;
beforeAll(async () => {
  f = await wired({ alone: true });
  team = await f.mailbox("main", TEAM);
});
afterAll(() => f.close());

type Way = "declared" | "undeclared";
const WAYS: ReadonlyArray<Way> = ["declared", "undeclared"];
const JSON_TYPE = "application/json";
/** One request with `body`, as a stream when its length is not declared. */
async function send<T>(
  way: Way,
  method: string,
  path: string,
  body: string | Uint8Array,
  type = JSON_TYPE,
) {
  const blob = new Blob([new Uint8Array(Buffer.from(body))]);
  return raw<T>(method, path, way === "undeclared" ? unmeasured(blob) : blob, type);
}
/** Bun still declares the length of a blob's own stream. */
const unmeasured = (blob: Blob) => blob.stream().pipeThrough(new TransformStream());
async function raw<T>(
  method: string,
  path: string,
  body: Blob | ReadableStream<Uint8Array>,
  type = JSON_TYPE,
) {
  return read<T>(
    await request(f.port, PRIMARY, `/api/instance/inbox/projects/main${path}`, {
      method,
      headers: {
        cookie: f.operator.cookie,
        "x-csrf-token": f.operator.csrf,
        "content-type": type,
      },
      body,
    }),
  );
}
const upload = (size: number) => {
  const head =
    '--b\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\nContent-Type: application/zip\r\n\r\n';
  return Buffer.concat([Buffer.from(head), Buffer.alloc(size, "x"), Buffer.from("\r\n--b--\r\n")]);
};
const newFile = (draft: string) => `/drafts/${draft}/attachments/${crypto.randomUUID()}`;
const FORM = "multipart/form-data; boundary=b";
/** A draft's JSON, padded to `size` bytes. */
const padded = (size: number) => JSON.stringify(draftOf(team)).padEnd(size);
/** A body that never ends by itself, and how much of it was asked for. */
function endless() {
  const state = { sent: 0 };
  const part = Buffer.alloc(MEBIBYTE, " ");
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.sent += part.length;
      controller.enqueue(part);
    },
  });
  return { state, stream };
}
/** A body that sends `size` bytes and then waits. */
function stalled(size: number) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(Buffer.from(padded(size)));
      await promise;
      controller.close();
    },
  });
  return { stream, finish: resolve };
}

for (const way of WAYS) {
  test(`every route with a body takes one of ${way} length`, async () => {
    const json = async <T>(method: string, path: string, body: unknown) => {
      const answer = await send<T>(way, method, path, JSON.stringify(body));
      expect([method, path, answer.status]).toEqual([
        method,
        path,
        method === "DELETE" && path !== "/threads" ? 204 : 200,
      ]);
      return answer.data;
    };
    const input = JSON.stringify({
      mailbox: crypto.randomUUID(),
      host: "127.0.0.1",
      username: "test",
      password: "fixture-secret",
    });
    const missing = await send(way, "POST", "/import/imap", input);
    expect(missing.status).toBe(404);
    expect(missing.message).toBe("Mailbox not found");
    expect((await send(way, "POST", "/import/imap", input, "text/plain")).status).toBe(415);
    const address = `${way}@example.com`;
    const box = await json<Mailbox>("POST", "/mailboxes", { address });
    const named = await json<Mailbox>("PUT", `/mailboxes/${box.uuid}`, { display_name: "Żółw" });
    expect(named.display_name).toBe("Żółw");

    const received = await f.deliver("main", team.uuid, mail({ id: `${way}@example.net` }));
    const uuids = [received.thread];
    await json("PATCH", "/threads", { uuids, folder: "trash" });
    expect(await json<object>("DELETE", "/threads", { uuids })).toEqual({ changed: 1 });

    const draft = await json<Draft>("POST", "/drafts", draftOf(team));
    const { uuid, revision } = draft;
    const saved = await json<Draft>("PUT", `/drafts/${uuid}`, { ...draftOf(team), revision });
    const file = upload(3 * MEBIBYTE);
    const added = await send<object>(way, "PUT", newFile(uuid), file, FORM);
    expect(added.data).toMatchObject({ filename: "a.bin", size: 3 * MEBIBYTE });
    const full = await f.app<Draft>("main", "GET", `/drafts/${uuid}`);
    expect(full.data.revision).toBe(saved.revision);
    const sent = await json<Message>("POST", `/drafts/${uuid}/send`, seenOf(full.data));
    expect(sent.status).toBe("sent");
    const gone = await json<Draft>("POST", "/drafts", draftOf(team));
    await json("DELETE", `/drafts/${gone.uuid}`, seenOf(gone));
  });

  test(`a body of ${way} length is taken up to its limit and refused past it`, async () => {
    const { data: draft } = await f.draft("main", team);
    const file = newFile(draft.uuid);
    for (const [status, method, path, body, type] of [
      [200, "POST", "/drafts", padded(16 * MEBIBYTE), JSON_TYPE],
      [413, "POST", "/drafts", padded(16 * MEBIBYTE + 1), JSON_TYPE],
      [413, "POST", "/import/imap", padded(16 * MEBIBYTE + 1), JSON_TYPE],
      [413, "POST", `/drafts/${draft.uuid}/send`, padded(17 * MEBIBYTE), JSON_TYPE],
      [413, "PUT", file, upload(26 * MEBIBYTE), FORM],
      [200, "PUT", file, upload(24 * MEBIBYTE), FORM],
    ] as const) {
      expect([path, (await send(way, method, path, body, type)).status]).toEqual([path, status]);
    }
  });
}

test("the undeclared bodies here have no length", async () => {
  using server = Bun.serve({
    port: 0,
    fetch: (seen) => Response.json(seen.headers.get("content-length")),
  });
  const body = new Blob(["x".repeat(100_000)]);
  const lengths = [body, unmeasured(body)].map(async (sent) =>
    (await fetch(server.url, { method: "POST", body: sent })).text(),
  );
  expect(await Promise.all(lengths)).toEqual(['"100000"', "null"]);
});

test("a body that never ends is stopped as soon as it passes the limit", async () => {
  const { data: draft } = await f.draft("main", team);
  for (const [method, path, type] of [
    ["POST", "/drafts", JSON_TYPE],
    ["PUT", newFile(draft.uuid), FORM],
  ] as const) {
    const { state, stream } = endless();
    expect((await raw(method, path, stream, type)).status).toBe(413);
    expect(state.sent).toBeLessThan(100 * MEBIBYTE);
  }
});

test("a body takes the room it has filled, and ordinary drafts never wait for any", async () => {
  // Together they fill the room for large text; neither says how long it is.
  const slow = [stalled(8 * MEBIBYTE), stalled(7.9 * MEBIBYTE)];
  const saving = slow.map(({ stream }) => raw("POST", "/drafts", stream));
  await Bun.sleep(500);
  const large = WAYS.map((way) => send(way, "POST", "/drafts", padded(2 * MEBIBYTE)));
  const small = await Promise.all(
    Array.from({ length: 40 }, (_, n) =>
      send(n % 2 ? "declared" : "undeclared", "POST", "/drafts", padded(64 * 1024)),
    ),
  );
  expect(small.map(({ status }) => status)).toEqual(small.map(() => 200));
  let done = 0;
  const waited = large.map(async (answer) => {
    const { status } = await answer;
    done++;
    return status;
  });
  expect(done).toBe(0);
  await waitWall(() => {
    f.clock.advance(1000);
    return done === 2;
  });
  expect(await Promise.all(waited)).toEqual([429, 429]);

  slow.forEach(({ finish }) => finish());
  expect((await Promise.all(saving)).map(({ status }) => status)).toEqual([200, 200]);
  // The room is free again.
  for (const way of WAYS) {
    expect((await send(way, "POST", "/drafts", padded(2 * MEBIBYTE))).status).toBe(200);
  }
});

test("many ordinary files of undeclared length fit at once", async () => {
  const drafts = await Promise.all(Array.from({ length: 12 }, () => f.draft("main", team)));
  const answers = await Promise.all(
    drafts.map(({ data }) => send("undeclared", "PUT", newFile(data.uuid), upload(200_000), FORM)),
  );
  expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 200));
  const thread = await f.app<Thread>("main", "GET", `/threads/${drafts[0]?.data.thread_uuid}`);
  expect(thread.data.messages[0]?.attachments).toHaveLength(1);
});
