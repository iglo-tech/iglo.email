// B192: silence counts against a connection only while the client has to act. What is slow here is
// slower than another connection that opened later and stayed silent: the server has closed that one
// by then, so nothing depends on how fast the host is or on Bun's timer steps.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { StreamedResponse } from "@/server/response";
import { IDLE_SECONDS, serveRouted } from "@/server/server";
import type { RoutedServer } from "@/server/server";
import { LAST_RESORT_MS } from "@/test/progress";
import { watchEachTest } from "@/test/watch-test";

setDefaultTimeout(LAST_RESORT_MS);
/** What the clients have seen happen. Bun's timer is all they wait for, for 10 to 16 s at a time. */
let events = 0;
const watch = watchEachTest({ progress: () => events, idleMs: 30_000 });

/** Bun's timer moves in steps: it may close a connection this much before the full time. */
const STEP_MS = 4000;
/** More than the sockets of both sides take. */
const LARGE = 64 * 1024 * 1024;
const HOST = "Host: slow.example.test\r\n";
const encode = (text: string) => new TextEncoder().encode(text);

let server: RoutedServer;
/** The requests and answers whose connection has ended, by path. */
const cancelled = new Set<string>();
/** The requests whose connection had ended before their answer, by path. */
const lost = new Set<string>();
/** What a slow request waits for, by path. */
const waiting = new Map<string, () => Promise<unknown>>();

/** A client that says exactly what it is told to, and keeps what it hears. */
class Client {
  text = "";
  closed = false;
  readonly opened = performance.now();
  /** When it last heard something, and when its connection ended. */
  heardAt = 0;
  closedAt = 0;
  readonly socket: Socket;
  constructor() {
    this.socket = connect(server.port ?? 0, "127.0.0.1");
    this.socket.on("data", (chunk: Buffer) => {
      events++;
      this.heardAt = performance.now();
      this.text += chunk.toString("latin1");
    });
    // A reset is a close too.
    this.socket.on("error", () => {});
    this.socket.on("close", () => {
      events++;
      this.closed = true;
      this.closedAt = performance.now();
    });
  }
  say(text: string) {
    this.socket.write(text);
    return this;
  }
  get answers() {
    return this.text.split("HTTP/1.1 200 OK").length - 1;
  }
}

const poll = async (done: () => boolean) => {
  while (!done()) {
    await Bun.sleep(25);
  }
};

/** Resolves once the server has closed a connection that opened now and says nothing. */
async function outlasted() {
  const silent = new Client();
  await poll(() => silent.closed);
}

beforeAll(() => {
  server = serveRouted({ host: "127.0.0.1", port: 0 }, async (request) => {
    const { pathname } = new URL(request.url);
    const [, kind] = pathname.split("/");
    if (kind === "read-first") {
      await request.text();
    }
    if (kind === "stalled") {
      return new Response(await request.text().catch(() => "stalled"));
    }
    if (kind === "stream") {
      let hasBegun = false;
      return new StreamedResponse(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!hasBegun) {
              hasBegun = true;
              controller.enqueue(encode("begun"));
              return;
            }
            await outlasted();
            controller.enqueue(encode("ended"));
            controller.close();
          },
        }),
      );
    }
    if (kind === "forever") {
      return new StreamedResponse(
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(encode("begun")),
          cancel: () => void cancelled.add(pathname),
        }),
      );
    }
    if (kind === "endless") {
      return new StreamedResponse(
        new ReadableStream<Uint8Array>({
          pull: (controller) => controller.enqueue(new Uint8Array(65_536)),
          cancel: () => void cancelled.add(pathname),
        }),
      );
    }
    if (kind === "fast") {
      return new Response("fast");
    }
    const held = waiting.get(pathname) ?? outlasted;
    await held();
    if (kind === "large") {
      if (request.signal.aborted) {
        lost.add(pathname);
      }
      request.signal.addEventListener("abort", () => cancelled.add(pathname));
      return new Response(new Uint8Array(LARGE));
    }
    if (kind === "read-last") {
      await request.text();
    }
    return new Response(request.method === "HEAD" ? null : "slow");
  });
});
afterAll(() => server.stop(true));

/** Begins every case at once, and gives each to its own test. */
const cases: Array<{ name: string; run: () => Promise<void>; result?: Promise<unknown> }> = [];
function parallel(name: string, run: () => Promise<void>) {
  const entry: (typeof cases)[number] = { name, run };
  cases.push(entry);
  test(name, async () => {
    for (const other of cases) {
      other.result ??= other.run().then(
        () => undefined,
        (error: unknown) => error ?? new Error(other.name),
      );
    }
    const failure = await watch.named(name, async () => entry.result);
    if (failure !== undefined) {
      throw failure;
    }
  });
}

/** One slow request on a connection of its own, then the connection's own end. */
async function answeredThenClosed(message: string, before = "") {
  const client = new Client();
  if (before) {
    client.say(before);
    await poll(() => client.answers === 1 || client.closed);
  }
  const answers = client.answers + 1;
  client.say(message);
  await poll(() => client.answers === answers || client.closed);
  expect(client.answers).toBe(answers);
  await poll(() => client.closed);
  expect(client.closedAt - client.heardAt).toBeGreaterThan(IDLE_SECONDS * 1000 - STEP_MS);
}

for (const [name, message] of [
  ["GET", `GET /slow/get HTTP/1.1\r\n${HOST}\r\n`],
  ["HEAD", `HEAD /slow/head HTTP/1.1\r\n${HOST}\r\n`],
  ["DELETE without a body", `DELETE /slow/delete HTTP/1.1\r\n${HOST}\r\n`],
  ["PUT without a body", `PUT /slow/put HTTP/1.1\r\n${HOST}\r\n`],
  ["POST without a body or a length", `POST /slow/post HTTP/1.1\r\n${HOST}\r\n`],
  ["POST with a length of 0", `POST /slow/zero HTTP/1.1\r\n${HOST}Content-Length: 0\r\n\r\n`],
  ["POST with an unread body", `POST /slow/body HTTP/1.1\r\n${HOST}Content-Length: 4\r\n\r\nbody`],
  ["POST read after the work", `POST /read-last HTTP/1.1\r\n${HOST}Content-Length: 4\r\n\r\nbody`],
  [
    "POST read before the work",
    `POST /read-first HTTP/1.1\r\n${HOST}Content-Length: 4\r\n\r\nbody`,
  ],
  [
    "chunked POST read before the work",
    `POST /read-first HTTP/1.1\r\n${HOST}Transfer-Encoding: chunked\r\n\r\n4\r\nbody\r\n0\r\n\r\n`,
  ],
] as const) {
  parallel(`a slow ${name} is answered, and the connection closed once it is silent`, () =>
    answeredThenClosed(message),
  );
}

parallel("a slow request on a used connection is answered", () =>
  answeredThenClosed(`GET /slow/used HTTP/1.1\r\n${HOST}\r\n`, `GET /fast HTTP/1.1\r\n${HOST}\r\n`),
);

parallel("a pause of the source doesn't cut a streamed answer", async () => {
  const client = new Client().say(`GET /stream HTTP/1.1\r\n${HOST}\r\n`);
  await poll(() => client.text.endsWith("\r\n0\r\n\r\n") || client.closed);
  expect(client.text).toContain("begun");
  expect(client.text).toContain("ended");
  expect(client.text).toEndWith("\r\n0\r\n\r\n");
  await poll(() => client.closed);
});

parallel("a connection that says nothing is closed", async () => {
  const client = new Client();
  await poll(() => client.closed);
  expect(client.closedAt - client.opened).toBeGreaterThan(IDLE_SECONDS * 1000 - STEP_MS);
});

for (const [name, message] of [
  ["its headers", `GET /slow/cut HTTP/1.1\r\nHos`],
  ["its body", `POST /stalled HTTP/1.1\r\n${HOST}Content-Length: 9\r\n\r\nbody`],
  ["its body, before the first byte", `POST /stalled HTTP/1.1\r\n${HOST}Content-Length: 9\r\n\r\n`],
  [
    "a chunked body",
    `POST /stalled HTTP/1.1\r\n${HOST}Transfer-Encoding: chunked\r\n\r\n4\r\nbody\r\n`,
  ],
] as const) {
  parallel(`a request that stops in ${name} is closed`, async () => {
    const client = new Client().say(message);
    await poll(() => client.closed);
    expect(client.answers).toBe(0);
  });
  parallel(`one that stops in ${name} right after a slow request is closed`, async () => {
    const client = new Client().say(`GET /slow/first HTTP/1.1\r\n${HOST}\r\n`);
    await poll(() => client.answers === 1 || client.closed);
    client.say(message);
    await poll(() => client.closed);
    expect(client.answers).toBe(1);
  });
}

for (const [name, path] of [
  ["a streamed answer", "/endless"],
  ["the answer to a slow request", "/large"],
] as const) {
  parallel(`a client that stops reading ${name} is cut off`, async () => {
    const client = new Client().say(`GET ${path} HTTP/1.1\r\n${HOST}\r\n`);
    client.socket.pause();
    await poll(() => cancelled.has(path) || lost.has(path));
    expect([...lost]).toEqual([]);
    client.socket.destroy();
  });
}

parallel("a client that leaves during a pause of the source ends the answer", async () => {
  const client = new Client().say(`GET /forever HTTP/1.1\r\n${HOST}\r\n`);
  await poll(() => client.text.includes("begun"));
  client.socket.destroy();
  await poll(() => cancelled.has("/forever"));
});

parallel("a client that leaves during the work harms nothing", async () => {
  const left = Promise.withResolvers<void>();
  const begun = Promise.withResolvers<void>();
  waiting.set("/slow/left", () => {
    begun.resolve();
    return left.promise;
  });
  const client = new Client().say(`GET /slow/left HTTP/1.1\r\n${HOST}\r\n`);
  await begun.promise;
  client.socket.destroy();
  await poll(() => client.closed);
  left.resolve();
  const next = new Client().say(`GET /fast HTTP/1.1\r\n${HOST}\r\n`);
  await poll(() => next.answers === 1);
  next.socket.destroy();
});
