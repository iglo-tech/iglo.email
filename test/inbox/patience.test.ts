// B192c: over real HTTP, a request that waits in line, for a mail server or for a push service gets
// its answer. Bun would cut a connection that is silent for 10 s; the server stops that clock while
// it works on a request (test/server/slow-request.test.ts has every kind of request).
import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_WRITTEN, SMALL_TEXT } from "@/inbox/renderer";
import type { Draft, Mailbox } from "@/inbox/types";
import { hostileShapes } from "@/test/inbox/hostile-shapes";
import { TEAM } from "@/test/inbox/mail";
import { fixture as intake } from "@/test/intake/fixture";
import { LAST_RESORT_MS } from "@/test/progress";
import { draftOf, read, seenOf, wired } from "@/test/inbox/wired";
import {
  adminCredentials,
  logIn,
  prepareExecutable,
  request,
  sessionHeaders,
  spawnInstance,
} from "@/test/projects/fixture";
import { openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
import { device } from "@/test/push/fixture";
import { asBody } from "@/test/read-body";
import { readyOnPortZero, stopChild } from "@/test/serve-port";
import { TestClock } from "@/test/server/fixture";
import { instanceClient } from "@/test/settings/instance-client";
import { watchEachTest } from "@/test/watch-test";

// What hangs or spins is ended by the watch.
setDefaultTimeout(LAST_RESORT_MS);
const watch = watchEachTest();
const LONG = 12_500;
const INBOX = "/api/instance/inbox/projects/main";
const timed = async <T>(work: Promise<T>) => {
  const start = performance.now();
  const answer = await work;
  return { answer, ms: performance.now() - start };
};

/** Everything the server says to one request before the connection ends. `written` runs once the whole request is on its way. */
async function raw(port: number, message: string, written = () => {}) {
  const socket = connect(port, PRIMARY);
  socket.write(message, written);
  const chunks: Array<Uint8Array> = [];
  for await (const chunk of socket) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

const post = (path: string, session: { cookie: string; csrf: string }, body: string) =>
  [
    `POST ${INBOX}${path} HTTP/1.1`,
    `Host: ${PRIMARY}`,
    `Cookie: ${session.cookie}`,
    `X-CSRF-Token: ${session.csrf}`,
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n");
/** Whether the kernel still holds something for either side of a connection to `port`. */
function inTransit(port: number) {
  const end = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  return readFileSync("/proc/net/tcp", "utf-8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .some(
      ([, local = "", remote = "", , queues]) =>
        (local.endsWith(end) || remote.endsWith(end)) && queues !== "00000000:00000000",
    );
}

test("the executable answers all who wait behind messages that take as long as they may", async () => {
  const build = await prepareExecutable();
  watch.cleanup("the executable", build.cleanup);
  const dataDir = await mkdtemp(join(tmpdir(), "inbox-patience-"));
  watch.cleanup("the data", () => rm(dataDir, { recursive: true, force: true }));
  const admin = await adminCredentials();
  const child = spawnInstance(build.executable, dataDir, admin);
  watch.cleanup("the stop", () => stopChild(child));
  const { port } = await watch.named("the start", () => readyOnPortZero(child));
  const client = await watch.named("the login", () =>
    instanceClient(`http://127.0.0.1:${port}`, admin),
  );
  await watch.named("the setting", () => client.put("inbox.enabled", true));
  const call = async <T>(method: string, path: string, body?: unknown) =>
    watch.named(`${method} ${path}`, async () =>
      read<T>(await client.call(INBOX + path, method, body)),
    );
  const { data: box } = await call<Mailbox>("POST", "/mailboxes", { address: TEAM });
  const { data: draft } = await call<Draft>("POST", "/drafts", draftOf(box));
  const html = hostileShapes(1_900_000).find(({ name }) => name === "many attributes")?.html;
  const project = await watch.named("the project's login", () => logIn(port, PRIMARY, admin));
  // Each takes a place for its whole 4 s, two at a time.
  let written = 0;
  const message = post("/drafts", client.credentials(), JSON.stringify({ ...draftOf(box), html }));
  const hostile = Array.from({ length: 8 }, () =>
    watch.named("a hostile draft", () => raw(port, message, () => written++)),
  );
  // They are in line first: the server has read them all, and answered something since.
  await watch.until("the hostile drafts to arrive", () => written === 8 && !inTransit(port));
  await call("GET", "/mailboxes");
  const [page, onProject, quote, saved] = await Promise.all([
    timed(call("GET", `/messages/${draft.uuid}/document`)),
    timed(
      watch.named("the page on the project's host", () =>
        request(port, PRIMARY, `/api/inbox/messages/${draft.uuid}/document`, {
          headers: sessionHeaders(project),
        }),
      ),
    ),
    timed(call<{ html: string }>("GET", `/messages/${draft.uuid}/quote`)),
    timed(call<Draft>("POST", "/drafts", { ...draftOf(box), html: "<p>Late</p>" })),
  ]);
  expect((await Promise.all(hostile)).map((answer) => answer.slice(9, 12))).toEqual(
    hostile.map(() => "422"),
  );
  for (const { ms } of [page, onProject, quote, saved]) {
    expect(ms).toBeGreaterThan(LONG);
  }
  expect(onProject.answer.status).toBe(200);
  expect(page.answer.text).toMatch(/<p>Hello<\/p>|Reload to try again/);
  expect(quote.answer.data.html).toBe("<p>Hello</p>");
  expect(saved.answer.data.html).toBe("<p>Late</p>");
});

test("a send that waits for room and then for its mail server is answered with what became of it", async () => {
  const f = await watch.named("the fixture", () => wired({ alone: true, cleanup: watch.cleanup }));
  const box = await f.mailbox("main", TEAM);
  const { data: draft } = await f.draft("main", box);
  f.endpoint.hold = () => true;
  // Over a socket of its own: fetch hides a cut by asking again.
  // Two drafts that have only begun hold all the room there is for large text.
  const begun = post("/drafts", f.operator, "{").replace(
    "Content-Length: 1",
    `Content-Length: ${MAX_WRITTEN}`,
  );
  const holding = [connect(f.port, PRIMARY), connect(f.port, PRIMARY)];
  let written = 0;
  holding.forEach((socket) => socket.on("error", () => {}).write(begun, () => written++));
  watch.cleanup("the drafts", () => holding.forEach((socket) => socket.destroy()));
  const arrived = async (count: number) => {
    await watch.until("the requests to arrive", () => written === count && !inTransit(f.port));
    await f.app("main", "GET", "/mailboxes");
  };
  await arrived(2);
  // Large enough to need room, and all of it is there before it gets any.
  const body = JSON.stringify(seenOf(draft)).padEnd(SMALL_TEXT + 1);
  const request = post(`/drafts/${draft.uuid}/send`, f.operator, body);
  const sending = raw(f.port, request, () => written++);
  await arrived(3);
  expect(f.sink.heldOpen()).toBe(0);
  holding.forEach((socket) => socket.destroy());
  await watch.until("the mail server to have it", () => f.sink.heldOpen() === 1);
  // As long as the server lets a connection that opened after that stay silent.
  await watch.named("a silent connection's end", () => raw(f.port, "GET /"));
  f.sink.release();
  const answer = await watch.named("the send", () => sending);
  expect(answer).toStartWith("HTTP/1.1 200");
  expect(answer).toContain('"status":"sent"');
  expect(f.sink.messages).toHaveLength(1);
});

test("a device's test is answered however late the push service is", async () => {
  const f = await watch.named("the fixture", () =>
    openLifecycle(new TestClock(), {
      cleanup: watch.cleanup,
      pushTransport: {
        lookup: async () => ["93.184.216.34"],
        fetch: asBody<typeof fetch>(async () => {
          await Bun.sleep(LONG);
          return new Response(null, { status: 201 });
        }),
      },
    }),
  );
  await f.call("PUT", "/api/instance/settings/inbox.enabled", true);
  const added = await read<{ uuid: string }>(
    await f.call("POST", "/api/instance/push/subscriptions", device("phone").subscription),
  );
  const tested = await watch.named("the device's test", async () =>
    read(await f.call("POST", `/api/instance/push/subscriptions/${added.data.uuid}/test`)),
  );
  expect(tested.data).toEqual({ accepted: true, error: null });
});

test("a connection check is answered when S3 takes its time", async () => {
  const f = await watch.named("the fixture", () => intake(false));
  watch.cleanup("the close", () => f.close());
  f.s3.errors.set("list", "stall");
  const checking = timed(f.call("POST", "/api/instance/inbox/check"));
  await watch.until("S3 to have it", () => f.s3.calls.includes("list"));
  await Bun.sleep(LONG + 500);
  f.s3.errors.clear();
  f.s3.release("list");
  const { answer, ms } = await checking;
  expect(ms).toBeGreaterThan(LONG);
  expect(await answer.text()).toContain("empty");
});
