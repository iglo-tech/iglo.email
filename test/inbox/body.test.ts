// B192c: what a client sends is counted as it arrives, so a body without a declared length, as a
// reverse proxy may pass it on, is taken like any other and has the same limits.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { MAX_WRITTEN, RENDER_WAIT_MS, SMALL_TEXT } from "@/inbox/renderer";
import type { Draft, Mailbox, Message, Thread } from "@/inbox/types";
import { mail, TEAM } from "@/test/inbox/mail";
import { draftOf, read, seenOf, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import { whileProgress } from "@/test/progress";
import { request } from "@/test/projects/fixture";
import { PRIMARY } from "@/test/projects/lifecycle-fixture";
import { asBody } from "@/test/read-body";
import { untilState } from "@/test/wait";

const MEBIBYTE = 2 ** 20;
/** An attachment of 25 MiB, and 64 KiB for the form around it. */
const MAX_UPLOAD = 25 * MEBIBYTE + 64 * 1024;
/** What the room for large text was asked for and has given, in bytes of bodies. */
const room = { asked: 0, given: 0 };
const rendering = await import("@/inbox/renderer");
const { createTextGate } = rendering;
const gate = spyOn(rendering, "createTextGate").mockImplementation((clock) => {
  const real = createTextGate(clock);
  return {
    async enter(bytes) {
      const entering = real.enter(bytes);
      room.asked++;
      const held = await entering;
      room.given += held ? bytes : 0;
      return (
        held && {
          grow(more) {
            const grown = held.grow(more);
            room.given += grown ? more : 0;
            return grown;
          },
          release: () => held.release(),
        }
      );
    },
  };
});
/** Bun cuts a body that stops arriving after 10 s of real time. Here a client may stop for longer. */
const { serve } = Bun;
const serving = spyOn(Bun, "serve").mockImplementation(
  asBody((options: Parameters<typeof serve>[0]) => {
    const server = serve(options);
    const timeout = server.timeout.bind(server);
    server.timeout = (seen) => timeout(seen, 0);
    return server;
  }),
);
let f: Wired;
let team: Mailbox;
beforeAll(async () => {
  f = await wired({ alone: true });
  team = await f.mailbox("main", TEAM);
});
afterAll(async () => {
  gate.mockRestore();
  serving.mockRestore();
  await f.close();
});

type Way = "declared" | "undeclared";
const WAYS: ReadonlyArray<Way> = ["declared", "undeclared"];
const JSON_TYPE = "application/json";
const eml = () =>
  `/import/eml?mailbox=${team.uuid}&direction=inbound&folder=archive&read=true&starred=false`;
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
    expect((await send(way, "POST", eml(), mail({ subject: way }), "message/rfc822")).status).toBe(
      200,
    );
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
      [413, "POST", eml(), Buffer.alloc(40 * MEBIBYTE + 1), "message/rfc822"],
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

test("a body that has not ended is refused with its first byte past the limit", async () => {
  const { data: draft } = await f.draft("main", team);
  for (const [method, path, type, limit] of [
    ["POST", "/drafts", JSON_TYPE, MAX_WRITTEN],
    ["POST", eml(), "message/rfc822", 40 * MEBIBYTE],
    ["PUT", newFile(draft.uuid), FORM, MAX_UPLOAD],
  ] as const) {
    // Nothing follows until the answer is there, so a server that waits for more never gives one.
    const { stream, finish } = stalled(limit + 1);
    const refusing = raw(method, path, stream, type);
    const { status } = await whileProgress(refusing, { label: `the answer to ${path}` }).finally(
      finish,
    );
    expect([path, status]).toEqual([path, 413]);
  }
});

test("a body takes the room it has filled, and ordinary drafts never wait for any", async () => {
  // Together they leave less room than any large text asks for; neither says how long it is.
  const sizes = [MAX_WRITTEN / 2, MAX_WRITTEN / 2 - SMALL_TEXT / 2];
  const filled = sizes.reduce((sum, size) => sum + size);
  Object.assign(room, { asked: 0, given: 0 });
  const slow = sizes.map(stalled);
  const saving = slow.map(({ stream }) => raw("POST", "/drafts", stream));
  const reached = (label: string, done: () => boolean) =>
    untilState(done, { label, progress: () => JSON.stringify(room), stallMs: 20_000 });
  await reached("the slow bodies fill the room", () => room.given >= filled);

  let done = 0;
  const large = WAYS.map(async (way) => {
    const { status } = await send(way, "POST", "/drafts", padded(2 * MEBIBYTE));
    done++;
    return status;
  });
  await reached("the large bodies ask for room", () => room.asked === 4);
  const small = await Promise.all(
    Array.from({ length: 40 }, (_, n) =>
      send(n % 2 ? "declared" : "undeclared", "POST", "/drafts", padded(64 * 1024)),
    ),
  );
  expect(small.map(({ status }) => status)).toEqual(small.map(() => 200));
  expect(done).toBe(0);
  f.clock.advance(RENDER_WAIT_MS);
  expect(await Promise.all(large)).toEqual([429, 429]);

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
