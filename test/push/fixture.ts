// A fake browser push service on a port of its own, the devices subscribed to it (which verify and
// decrypt what arrives with node:crypto, not with the sender's code) and an instance wired to it
// through its injected resolver and fetch. The public-address check runs as in production: the
// service's names resolve to public addresses, and only then does the fetch go to the local port.
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import type { PushTransport } from "@/push/client";
import { enqueuePush } from "@/push/store";
import { openDatabase } from "@/db/connection";
import { must } from "@/invariant";
import { writeTransaction } from "@/db/transaction";
import type { PushPayload, PushSubscriptionRecord } from "@/inbox/types";
import { InboxStore } from "@/inbox/store";
import { projectDirectory } from "@/projects/layout";
import { createProject, openLifecycle } from "@/test/projects/lifecycle-fixture";
import type { LifecycleFixture } from "@/test/projects/lifecycle-fixture";
import { TestClock } from "@/test/server/fixture";
import { asBody } from "@/test/read-body";

export const PUSH_HOST = "push.example.net";
/** Resolves to a private address. */
export const PRIVATE_HOST = "intranet.example.net";
export const PUBLIC_ADDRESS = "93.184.216.34";

export interface Received {
  readonly path: string;
  readonly headers: Headers;
  readonly body: Buffer;
}

export type Answer = () => Response | Promise<Response>;
export const answer =
  (status: number, headers: Record<string, string> = {}): Answer =>
  () =>
    new Response(null, { status, headers });
/** Accepts the request and never answers it. */
export const hang: Answer = () => new Promise<Response>(() => {});

/** An answer that keeps each request waiting until the test replies, oldest first. */
export function held() {
  const waiting: Array<(response: Response) => void> = [];
  return {
    answer: () =>
      new Promise<Response>((resolve) => {
        waiting.push(resolve);
      }),
    reply(status: number, headers: Record<string, string> = {}) {
      must(waiting.shift(), "waiting request")(new Response(null, { status, headers }));
    },
  };
}

export function pushService() {
  const received: Array<Received> = [];
  const answers = new Map<string, Answer>();
  const connected: Array<{ address: string; host: string | null }> = [];
  /** Requests on their way: not yet here, or answered and not yet back. One held here is not. */
  const moving = new Set<string>();
  let sent = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      received.push({
        path: pathname,
        headers: request.headers,
        body: Buffer.from(await request.arrayBuffer()),
      });
      const response = (answers.get(pathname) ?? answer(201))();
      if (!("then" in response)) {
        return response;
      }
      moving.delete(search);
      const held = await response;
      if (!request.signal.aborted) {
        moving.add(search);
      }
      return held;
    },
  });
  let resolved = Promise.resolve();
  const lookups = { waiting: 0 };
  const transport: PushTransport = {
    lookup: async (hostname) => {
      lookups.waiting++;
      await resolved;
      lookups.waiting--;
      return hostname === PRIVATE_HOST ? ["10.0.0.7"] : [PUBLIC_ADDRESS];
    },
    fetch: asBody<typeof fetch>(async (input: URL, init: RequestInit) => {
      connected.push({ address: input.hostname, host: new Headers(init.headers).get("host") });
      const id = `?${sent++}`;
      moving.add(id);
      try {
        return await fetch(`http://127.0.0.1:${server.port}${input.pathname}${id}`, init);
      } finally {
        moving.delete(id);
      }
    }),
  };
  return {
    transport,
    /**
     * Resolves once no request is on its way. The sender's timeout runs on the test's clock, so a
     * clock moved meanwhile would end a request that is only slow in real time and send it again.
     */
    async still() {
      while (moving.size) {
        await Bun.sleep(5);
      }
    },
    /** Name lookups under way. */
    lookups,
    /** Lookups started from now on wait until the returned function is called. */
    holdLookups() {
      const gate = Promise.withResolvers<void>();
      resolved = gate.promise;
      return () => gate.resolve();
    },
    received,
    connected,
    at: (name: string) => received.filter((request) => request.path === `/send/${name}`),
    on: (name: string, value: Answer) => answers.set(`/send/${name}`, value),
    close: () => server.stop(true),
  };
}
export type PushService = ReturnType<typeof pushService>;

/** A browser's subscription: its keys, and how it reads a message. */
export function device(name: string, host = PUSH_HOST) {
  const keys = createECDH("prime256v1");
  keys.generateKeys();
  const auth = randomBytes(16);
  const endpoint = `https://${host}/send/${name}`;
  const subscription = {
    endpoint,
    keys: {
      p256dh: keys.getPublicKey().toString("base64url"),
      auth: auth.toString("base64url"),
    },
    label: name,
  };
  return {
    name,
    endpoint,
    subscription,
    decrypt: (body: Buffer) => decrypt(body, keys, auth),
    payload: (request: Received) =>
      asBody<PushPayload>(JSON.parse(decrypt(request.body, keys, auth).toString())),
  };
}
export type Device = ReturnType<typeof device>;

const derive = (secret: Buffer, seed: Buffer, info: Buffer, bytes: number) =>
  Buffer.from(hkdfSync("sha256", secret, seed, info, bytes));

/** RFC 8291 section 3 from the receiving side. */
export function decrypt(body: Buffer, keys: ReturnType<typeof createECDH>, auth: Buffer) {
  const salt = body.subarray(0, 16);
  const length = body.readUInt8(20);
  const sender = body.subarray(21, 21 + length);
  const sealed = body.subarray(21 + length);
  const material = derive(
    keys.computeSecret(sender),
    auth,
    Buffer.concat([Buffer.from("WebPush: info\0"), keys.getPublicKey(), sender]),
    32,
  );
  const cipher = createDecipheriv(
    "aes-128-gcm",
    derive(material, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
    derive(material, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
  );
  cipher.setAuthTag(sealed.subarray(-16));
  const record = Buffer.concat([cipher.update(sealed.subarray(0, -16)), cipher.final()]);
  if (record.at(-1) !== 2) {
    throw new Error("Not a last record");
  }
  return record.subarray(0, -1);
}

/** The verified claims of a request's VAPID header and the key that signed them. */
export function vapid(request: Received) {
  const [, token, key] =
    /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(request.headers.get("authorization") ?? "") ?? [];
  if (!token || !key) {
    throw new Error("No VAPID header");
  }
  const point = Buffer.from(key, "base64url");
  const publicKey = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
  });
  const [header = "", claims = "", signature = ""] = token.split(".");
  const valid = verify(
    "sha256",
    Buffer.from(`${header}.${claims}`),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
  if (!valid) {
    throw new Error("Bad VAPID signature");
  }
  return {
    token,
    key,
    header: asBody<{ alg: string }>(JSON.parse(Buffer.from(header, "base64url").toString())),
    claims: asBody<{ aud: string; exp: number; sub: string }>(
      JSON.parse(Buffer.from(claims, "base64url").toString()),
    ),
  };
}

export function payload(overrides: Partial<PushPayload> = {}): PushPayload {
  const id = crypto.randomUUID();
  return {
    id,
    title: "Ada Example",
    body: "Can we move the call?",
    url: `/inbox/main/t/${crypto.randomUUID()}`,
    tag: id,
    badge: 1,
    ...overrides,
  };
}

export interface PushFixture {
  readonly clock: TestClock;
  readonly service: PushService;
  readonly f: LifecycleFixture;
  readonly dataDir: string;
  /** The mailbox of each project, by slug. */
  readonly mailboxes: Map<string, string>;
  subscribe(target: Device): Promise<PushSubscriptionRecord>;
  devices(): Promise<Array<PushSubscriptionRecord>>;
  /** Queues a notification as intake does: in a transaction on instance.db. */
  queue(value: PushPayload, project?: string): number | bigint;
  /** Moves the clock a second at a time until `done`. */
  until(done: () => boolean | Promise<boolean>, step?: number): Promise<void>;
  /** Moves the clock once and lets the requests it started arrive. */
  pass(milliseconds?: number): Promise<void>;
  /** Stops the instance, moving the clock past its shutdown's wait. */
  stop(): Promise<void>;
  /** Stops the instance and opens it again on the same data directory. */
  restart(between?: (dataDir: string) => void): Promise<PushFixture>;
  close(): Promise<void>;
}

async function open(
  clock: TestClock,
  service: PushService,
  mailboxes: Map<string, string>,
  dataDir: string,
): Promise<PushFixture> {
  const f = await openLifecycle(clock, { dataDir, pushTransport: service.transport });
  async function until(done: () => boolean | Promise<boolean>, step = 1000) {
    const started = performance.now();
    while (!(await done())) {
      // Real time: generous for a busy machine, and short of the 30 s test timeout.
      if (performance.now() - started > 25_000) {
        throw new Error("The expected state was not reached");
      }
      await service.still();
      clock.advance(step);
      await Bun.sleep(20);
    }
    await service.still();
  }
  async function stop() {
    let stopped = false;
    const closing = f.close(true).then(() => {
      stopped = true;
    });
    await until(() => stopped);
    await closing;
  }
  const fixture: PushFixture = {
    clock,
    service,
    f,
    dataDir,
    mailboxes,
    until,
    stop,
    async subscribe(target) {
      const response = await f.call(
        "POST",
        "/api/instance/push/subscriptions",
        target.subscription,
      );
      if (response.status !== 200) {
        throw new Error(`subscribe: ${response.status} ${await response.text()}`);
      }
      return asBody<{ data: PushSubscriptionRecord }>(await response.json()).data;
    },
    async devices() {
      const response = await f.call("GET", "/api/instance/push/subscriptions");
      return asBody<{ data: Array<PushSubscriptionRecord> }>(await response.json()).data;
    },
    queue(value, project = "main") {
      const db = openDatabase(dataDir, "instance.db");
      try {
        return writeTransaction(db, () => enqueuePush(db, project, value, clock.now()));
      } finally {
        db.close();
      }
    },
    async pass(milliseconds = 1000) {
      await service.still();
      clock.advance(milliseconds);
      await Bun.sleep(150);
      await service.still();
    },
    async restart(between) {
      await stop();
      between?.(dataDir);
      return open(clock, service, mailboxes, dataDir);
    },
    async close() {
      await stop();
      await f.close();
      await service.close();
    },
  };
  return fixture;
}

/** An instance with the inbox on and the projects `main` and `other`, each with one mailbox. */
export async function pushFixture(): Promise<PushFixture> {
  const clock = new TestClock();
  const setup = await openLifecycle(clock);
  await createProject(setup, { slug: "other", name: "Other", hostname: "other.example.com" });
  await setup.call("PUT", "/api/instance/settings/inbox.enabled", true);
  await setup.close(true);
  const mailboxes = new Map<string, string>();
  for (const slug of ["main", "other"]) {
    const directory = projectDirectory(setup.dataDir, slug);
    const db = openDatabase(directory);
    mailboxes.set(
      slug,
      new InboxStore(db, directory, clock).saveMailbox({ address: `team@${slug}.example.com` })
        .uuid,
    );
    db.close();
  }
  return open(clock, pushService(), mailboxes, setup.dataDir);
}
