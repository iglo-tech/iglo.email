import { expect } from "bun:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { openDatabase } from "@/db/connection";
import { InboxStore } from "@/inbox/store";
import type { UnroutedMessage } from "@/inbox/types";
import { INSTANCE_DATABASE, projectDirectory } from "@/projects/layout";
import { envelope, network, TOPIC } from "@/test/bounces/ses-fixture";
import type { Clocked } from "@/test/bounces/ses-fixture";
import { createProject, openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
import type { LifecycleFixture } from "@/test/projects/lifecycle-fixture";
import { request } from "@/test/projects/fixture";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { closing, undoAll, watchTest } from "@/test/watch-test";
import type { Cleanup, TestWatch } from "@/test/watch-test";

export const inbound = "/webhooks/service/ses/inbound";
export const unrouted = "/api/instance/inbox/unrouted";
export const team = "team@example.com";
export const other = "help@example.com";
export const unknown = "new@example.org";
export const secret = "synthetic-inbox-secret";
export const bucket = "example-mail";
export const prefix = "inbound/";
export const minute = 60_000;

export function shuffle<T>(events: Array<T>, seed: number) {
  for (let i = events.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    const j = Math.floor((seed / 2 ** 32) * (i + 1));
    [events[i], events[j]] = [events[j]!, events[i]!];
  }
  return events;
}

export function message(id: string, headers = "") {
  return (
    headers +
    "From: Sender <sender@example.net>\r\nTo: Team <team@example.com>\r\nSubject: Private " +
    id +
    "\r\nMessage-ID: <" +
    id +
    "@example.net>\r\n\r\nBody"
  );
}

export async function fakeS3(clock: Clocked["clock"]) {
  const objects = new Map<
    string,
    { data: Uint8Array<ArrayBuffer>; time: string; headers: Record<string, string> }
  >();
  const calls: Array<string> = [];
  const ranges: Array<string> = [];
  let onDelete: (() => void) | undefined;
  const errors = new Map<string, string>();
  const stalled = new Map<string, () => void>();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (
      !req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 ") &&
      !url.searchParams.has("X-Amz-Signature")
    ) {
      res.writeHead(403);
      res.end();
      return;
    }
    const list = url.searchParams.has("list-type");
    const key = decodeURIComponent(url.pathname.split("/").slice(2).join("/"));
    const page = "list " + url.searchParams.get("continuation-token");
    const op = list ? (errors.has(page) ? page : "list") : req.method + " " + key;
    calls.push(op);
    if (req.method === "DELETE") {
      onDelete?.();
    }
    if (req.headers.range) {
      ranges.push(req.headers.range);
    }
    if (errors.get(op) === "stall") {
      stalled.set(op, respond);
      res.once("close", () => {
        if (stalled.get(op) === respond) {
          stalled.delete(op);
        }
      });
      return;
    }
    respond();

    function respond() {
      const error = errors.get(op);
      if (error === "truncate") {
        res.writeHead(200, { "content-length": 9000, connection: "close" });
        res.end("incomplete");
        return;
      }
      if (error) {
        res.writeHead(403);
        res.end("<Error><Code>" + error + "</Code><Message>" + secret + "</Message></Error>");
        return;
      }
      if (list) {
        const after = url.searchParams.get("continuation-token") ?? "";
        const keys = [...objects.keys()]
          .filter((k) => k > after && k.startsWith(url.searchParams.get("prefix") ?? ""))
          .sort();
        const page = keys.slice(0, 2);
        const more = keys.length > 2;
        res.end(
          "<ListBucketResult><IsTruncated>" +
            more +
            "</IsTruncated>" +
            (more ? "<NextContinuationToken>" + page[1] + "</NextContinuationToken>" : "") +
            page
              .map(
                (k) =>
                  "<Contents><Key>" +
                  k +
                  "</Key><LastModified>" +
                  objects.get(k)?.time +
                  "</LastModified></Contents>",
              )
              .join("") +
            "</ListBucketResult>",
        );
        return;
      }
      const object = objects.get(key);
      if (req.method === "DELETE") {
        objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }
      if (!object) {
        res.writeHead(404);
        res.end("<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      const sample = req.headers.range === "bytes=0-0";
      const bytes = sample ? object.data.subarray(0, 1) : object.data;
      res.writeHead(sample ? 206 : 200, { "content-length": bytes.length, ...object.headers });
      res.end(bytes);
    }
  });
  server.listen(0, PRIMARY);
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Missing HTTP address");
  }
  return {
    endpoint: "http://" + PRIMARY + ":" + addr.port,
    objects,
    calls,
    ranges,
    set onDelete(observe: () => void) {
      onDelete = observe;
    },
    errors,
    release(op: string) {
      const respond = stalled.get(op);
      if (!respond) {
        throw new Error("No stalled S3 request for " + op);
      }
      errors.delete(op);
      stalled.delete(op);
      respond();
    },
    put(
      id: string,
      body: string | Uint8Array<ArrayBuffer> = message(id),
      age = 0,
      headers: Record<string, string> = {},
    ) {
      objects.set(prefix + id, {
        headers,
        data: typeof body === "string" ? Buffer.from(body) : body,
        time: new Date(clock.now().getTime() - age * minute).toISOString(),
      });
    },
    has: (id: string) => objects.has(prefix + id),
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The product's limit for one S3 call (src/intake/s3.ts). `settled` fails when it is another. */
const S3_LIMIT_MS = 30_000;

/** Counts the sleeps behind work under way: the limit of an S3 call, and a loop's pause before more. */
export class IntakeClock extends TestClock {
  working = 0;
  hasLimitedS3 = false;
  override sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    const sleeping = super.sleep(milliseconds, signal);
    if (milliseconds === 0 || milliseconds === S3_LIMIT_MS) {
      this.working++;
      this.hasLimitedS3 ||= milliseconds === S3_LIMIT_MS;
      const done = () => {
        this.working--;
      };
      sleeping.then(done, done);
    }
    return sleeping;
  }
}

/** Nothing is under way that a step of the clock would cut: no S3 call, and no message claimed. */
export function isSettled(
  clock: IntakeClock,
  s3: Awaited<ReturnType<typeof fakeS3>>,
  dataDir: string,
): boolean {
  if (s3.calls.length > 0 && !clock.hasLimitedS3) {
    throw new Error(`S3 was called without a limit of ${S3_LIMIT_MS} ms: update S3_LIMIT_MS`);
  }
  if (clock.working > 0) {
    return false;
  }
  const db = openDatabase(dataDir, INSTANCE_DATABASE);
  try {
    return !db.query("SELECT 1 FROM inbox_intake WHERE lease_until IS NOT NULL").get();
  } finally {
    db.close();
  }
}

/** How often the bucket was listed. A sweep that is due has begun once this grows. */
export const sweeps = (s3: Awaited<ReturnType<typeof fakeS3>>) =>
  s3.calls.filter((call) => call === "list").length;

/**
 * An instance that takes in mail. A test that uses it needs no time limit: from here to the end of
 * `close` it is watched, and one that hangs or spins fails with what it was waiting for.
 */
export async function fixture(enabled = true) {
  const clock = new IntakeClock();
  clock.advance(3 * 1440 * minute);
  const s3 = await fakeS3(clock);
  let running: NodeJS.Timeout | undefined;
  const watch = watchTest({
    // An operation that is only repeated is no progress.
    progress: () => `${new Set(s3.calls).size} S3 operations, ${s3.objects.size} objects left`,
    describe: () => s3.calls.slice(-20).join(", "),
    // From here the time runs, so the product ends every parser that hangs, and the test closes.
    onStall: () => {
      running ??= setInterval(() => clock.advance(minute), 100);
    },
  });
  const cleanups: Array<{ label: string; undo: () => unknown }> = [];
  let over = false;
  const parts: Parts = {
    clock,
    s3,
    watch,
    cleanup(label, undo) {
      if (over) {
        // It came only after the watch had given it up.
        void undo();
      } else {
        cleanups.push({ label, undo });
      }
    },
    async end() {
      over = true;
      await undoAll(watch, cleanups).finally(() => {
        clearInterval(running);
        watch.stop();
      });
    },
  };
  parts.cleanup("the S3 server", s3.close);
  let ready = false;
  const opening = async () => {
    const f = await watch.named("the fixture", () => open(parts, enabled));
    ready = true;
    return f;
  };
  return closing(opening, async () => (ready ? undefined : parts.end()));
}

interface Parts {
  readonly clock: IntakeClock;
  readonly s3: Awaited<ReturnType<typeof fakeS3>>;
  readonly watch: TestWatch;
  readonly cleanup: Cleanup;
  /** Undoes all that is left and ends the watch. */
  end(): Promise<void>;
}

async function open({ clock, s3, watch, cleanup, end }: Parts, enabled: boolean) {
  const provisioned = new TestClock();
  const sns = network();
  const transports = { inboxEndpoint: s3.endpoint, snsFetch: sns.fetch };
  const start = async (options: { dataDir?: string } = {}): Promise<LifecycleFixture> => {
    const f = await openLifecycle(clock, { ...options, transports, cleanup });
    return {
      ...f,
      call: (method, path, body) =>
        watch.named(`${method} ${path}`, () => f.call(method, path, body)),
      logs: () => watch.named("the logs", f.logs),
      close: (keep) => watch.named("the stop", () => f.close(keep)),
    };
  };
  let live = await start();
  const dataDir = live.dataDir;
  await createProject(live, { slug: "alpha", name: "Alpha", hostname: "alpha.example.com" });
  const project = (slug = "main", at: TestClock = clock) => {
    const dir = projectDirectory(dataDir, slug);
    const db = openDatabase(dir);
    return new InboxStore(db, dir, at);
  };
  // The receiving addresses predate the aged objects used to exercise sweeps.
  const main = project("main", provisioned);
  main.saveMailbox({ address: team, catch_all_domain: "example.com" });
  main.db.close();
  const alpha = project("alpha", provisioned);
  alpha.saveMailbox({
    address: other,
    aliases: [{ address: "alias@example.com", display_name: "Alias" }],
  });
  alpha.db.close();
  const call = (method: string, path: string, body?: unknown) => live.call(method, path, body);
  const set = async (key: string, value: unknown) => {
    const answer = await call("PUT", "/api/instance/settings/inbox." + key, value);
    expect(answer.status, await answer.text()).toBe(200);
  };
  const settings = "/api/instance/settings";
  const { data } = await readJson<{ data: object }>(await call("GET", settings));
  const saved = await call("PUT", settings, {
    ...data,
    "inbox.ses_topic_arns": [TOPIC],
    "inbox.s3_bucket": bucket,
    "inbox.s3_prefix": prefix,
    "inbox.s3_region": "eu-west-1",
    "inbox.s3_access_key": "AKIASYNTHETIC0000000",
    "inbox.s3_secret_key": secret,
    "inbox.enabled": enabled,
  });
  expect(saved.status, await saved.text()).toBe(200);
  const post = async (fields: Record<string, string>, bad = false, host = PRIMARY) => {
    const body = envelope({ clock }, fields);
    if (bad) {
      body.Signature = "bad";
    }
    const response = await watch.named("a notification", () =>
      request(live.port, host, inbound, {
        method: "POST",
        headers: { "x-amz-sns-message-type": fields.Type ?? "Notification" },
        body: JSON.stringify(body),
      }),
    );
    return response.status;
  };
  const notify = (
    id: string,
    recipients = [team],
    extra: {
      timestamp?: string | null;
      mailTimestamp?: string | null;
      snsTimestamp?: string;
      source?: string;
      spamVerdict?: { status: string };
      virusVerdict?: { status: string };
      spfVerdict?: { status: string };
      dkimVerdict?: { status: string };
      dmarcVerdict?: { status: string };
      dmarcPolicy?: "quarantine" | "none" | "reject";
      action?: {
        type: string;
        bucketName: string | undefined;
        objectKey: string | undefined;
        kmsKeyArn?: string;
      };
    } = {},
    topic = TOPIC,
    bad = false,
    host = PRIMARY,
  ) => {
    const now = clock.now().toISOString();
    const {
      mailTimestamp = now,
      timestamp = now,
      snsTimestamp = now,
      source = "sender@example.net",
      ...receipt
    } = extra;
    return post(
      {
        TopicArn: topic,
        Timestamp: snsTimestamp,
        Message: JSON.stringify({
          notificationType: "Received",
          mail: {
            timestamp: mailTimestamp ?? undefined,
            messageId: id,
            source,
            destination: recipients,
          },
          receipt: {
            timestamp: timestamp ?? undefined,
            recipients,
            spamVerdict: { status: "PASS" },
            virusVerdict: { status: "PASS" },
            spfVerdict: { status: "PASS" },
            dkimVerdict: { status: "PASS" },
            dmarcVerdict: { status: "GRAY" },
            ...receipt,
            action: {
              type: "S3",
              topicArn: topic,
              bucketName: bucket,
              objectKey: prefix + id,
              ...extra.action,
            },
          },
        }),
      },
      bad,
      host,
    );
  };
  const list = async () =>
    (await readJson<{ data: Array<UnroutedMessage> }>(await call("GET", unrouted))).data;
  const wait = (done: () => boolean | Promise<boolean>) =>
    watch.until("the intake", () => {
      // Releases the loops' zero-length sleeps; no child process runs out of time by it.
      clock.advance(0);
      return done();
    });
  const instanceDb = () => openDatabase(dataDir, INSTANCE_DATABASE);
  const settled = () => wait(() => isSettled(clock, s3, dataDir));
  return {
    clock,
    s3,
    sns,
    notify,
    post,
    set,
    list,
    call,
    wait,
    settled,
    project,
    instanceDb,
    get live() {
      return live;
    },
    async restart(before?: () => void) {
      await live.close(true);
      expect(live.failures).toEqual([]);
      before?.();
      live = await watch.named("the start", () => start({ dataDir }));
    },
    close() {
      s3.close();
      return closing(async () => {
        await live.close();
        expect(live.failures).toEqual([]);
      }, end);
    },
  };
}
