// B192c: over real HTTP, a request that waits in line, for a mail server or for a push service gets
// its answer. Bun cuts a connection that is silent for 10 s unless the server asked for longer; Bun
// 1.5.0 spares requests with a body, which a send and a saved draft are.
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Draft, Mailbox } from "@/inbox/types";
import { hostileShapes } from "@/test/inbox/hostile-shapes";
import { TEAM } from "@/test/inbox/mail";
import { fixture as intake } from "@/test/intake/fixture";
import { LAST_RESORT_MS } from "@/test/progress";
import { draftOf, read, seenOf, wired } from "@/test/inbox/wired";
import { adminCredentials, prepareExecutable, startInstance } from "@/test/projects/fixture";
import { openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
import { device } from "@/test/push/fixture";
import { asBody } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { instanceClient } from "@/test/settings/instance-client";
import { watchTest } from "@/test/watch-test";

// What hangs or spins is ended by a watch, in each test.
setDefaultTimeout(LAST_RESORT_MS);
const LONG = 12_500;
const INBOX = "/api/instance/inbox/projects/main";
const timed = async <T>(work: Promise<T>) => {
  const start = performance.now();
  const answer = await work;
  return { answer, ms: performance.now() - start };
};

/** Everything the server says to one request before the connection ends. */
async function raw(port: number, message: string) {
  const socket = connect(port, PRIMARY);
  socket.write(message);
  const chunks: Array<Uint8Array> = [];
  for await (const chunk of socket) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

test("the executable answers all who wait behind messages that take as long as they may", async () => {
  const watch = watchTest();
  const build = await prepareExecutable();
  const dataDir = await mkdtemp(join(tmpdir(), "inbox-patience-"));
  const admin = await adminCredentials();
  const server = await watch.named("the start", () =>
    startInstance(build.executable, dataDir, admin),
  );
  try {
    const client = await instanceClient(`http://127.0.0.1:${server.port}`, admin);
    await client.put("inbox.enabled", true);
    const call = async <T>(method: string, path: string, body?: unknown) =>
      watch.named(`${method} ${path}`, async () =>
        read<T>(await client.call(INBOX + path, method, body)),
      );
    const { data: box } = await call<Mailbox>("POST", "/mailboxes", { address: TEAM });
    const { data: draft } = await call<Draft>("POST", "/drafts", draftOf(box));
    const html = hostileShapes(1_900_000).find(({ name }) => name === "many attributes")?.html;
    // Each takes a place for its whole 4 s, two at a time.
    const hostile = Array.from({ length: 8 }, () =>
      call("POST", "/drafts", { ...draftOf(box), html }),
    );
    // They are in line first.
    await Bun.sleep(1500);
    const [page, quote, saved] = await Promise.all([
      timed(call("GET", `/messages/${draft.uuid}/document`)),
      timed(call<{ html: string }>("GET", `/messages/${draft.uuid}/quote`)),
      timed(call<Draft>("POST", "/drafts", { ...draftOf(box), html: "<p>Late</p>" })),
    ]);
    expect((await Promise.all(hostile)).map(({ status }) => status)).toEqual(
      hostile.map(() => 422),
    );
    for (const { ms } of [page, quote, saved]) {
      expect(ms).toBeGreaterThan(LONG);
    }
    expect(page.answer.text).toMatch(/<p>Hello<\/p>|Reload to try again/);
    expect(quote.answer.data.html).toBe("<p>Hello</p>");
    expect(saved.answer.data.html).toBe("<p>Late</p>");
  } finally {
    await watch.named("the stop", () => server.stop());
    await rm(dataDir, { recursive: true, force: true });
    await build.cleanup();
    watch.stop();
  }
});

test("a send whose mail server takes its time is answered with what became of it", async () => {
  const watch = watchTest();
  const f = await watch.named("the fixture", () => wired({ alone: true }));
  try {
    const box = await f.mailbox("main", TEAM);
    const { data: draft } = await f.draft("main", box);
    f.endpoint.hold = () => true;
    // Over a socket of its own: fetch hides a cut by asking again.
    const body = JSON.stringify(seenOf(draft));
    const sending = timed(
      raw(
        f.port,
        [
          `POST ${INBOX}/drafts/${draft.uuid}/send HTTP/1.1`,
          `Host: ${PRIMARY}`,
          `Cookie: ${f.operator.cookie}`,
          `X-CSRF-Token: ${f.operator.csrf}`,
          "Content-Type: application/json",
          `Content-Length: ${body.length}`,
          "Connection: close",
          "",
          body,
        ].join("\r\n"),
      ),
    );
    await Bun.sleep(LONG + 500);
    f.sink.release();
    const { answer, ms } = await watch.named("the send", () => sending);
    expect(ms).toBeGreaterThan(LONG);
    expect(answer).toStartWith("HTTP/1.1 200");
    expect(answer).toContain('"status":"sent"');
    expect(f.sink.messages).toHaveLength(1);
  } finally {
    await watch.named("the close", () => f.close());
    watch.stop();
  }
});

test("a device's test is answered however late the push service is", async () => {
  const watch = watchTest();
  const f = await openLifecycle(new TestClock(), {
    pushTransport: {
      lookup: async () => ["93.184.216.34"],
      fetch: asBody<typeof fetch>(async () => {
        await Bun.sleep(LONG);
        return new Response(null, { status: 201 });
      }),
    },
  });
  try {
    await f.call("PUT", "/api/instance/settings/inbox.enabled", true);
    const added = await read<{ uuid: string }>(
      await f.call("POST", "/api/instance/push/subscriptions", device("phone").subscription),
    );
    const tested = await watch.named("the device's test", async () =>
      read(await f.call("POST", `/api/instance/push/subscriptions/${added.data.uuid}/test`)),
    );
    expect(tested.data).toEqual({ accepted: true, error: null });
  } finally {
    await watch.named("the close", () => f.close());
    watch.stop();
  }
});

test("a connection check is answered when S3 takes its time", async () => {
  const f = await intake(false);
  try {
    f.s3.errors.set("list", "stall");
    const checking = timed(f.call("POST", "/api/instance/inbox/check"));
    await Bun.sleep(LONG + 500);
    f.s3.errors.clear();
    f.s3.release("list");
    const { answer, ms } = await checking;
    expect(ms).toBeGreaterThan(LONG);
    expect(await answer.text()).toContain("empty");
  } finally {
    await f.close();
  }
});
