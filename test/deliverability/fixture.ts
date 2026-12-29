// B191 (D207): an instance in this process on a test clock, with two projects, whose SES route
// fetches SNS certificates from a stand-in (test/bounces/ses-fixture.ts). Sends and campaigns are
// seeded into a project's database, as test/projects/capacity.test.ts seeds them; everything else
// goes through the HTTP API.
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInstance } from "@/projects/instance";
import type { Instance } from "@/projects/instance";
import { serveRouted } from "@/server/server";
import { envelope, network } from "@/test/bounces/ses-fixture";
import { instanceCall, instanceLogin } from "@/test/projects/admin-fixture";
import type { InstanceSession } from "@/test/projects/admin-fixture";
import { adminCredentials, api, createApiUser, logIn, request } from "@/test/projects/fixture";
import { TestClock } from "@/test/server/fixture";

export const PRIMARY = "127.0.0.1";
export const ALPHA = "alpha.example.test";

export interface SesFixture {
  clock: TestClock;
  port: number;
  dataDir: string;
  operator: InstanceSession;
  /** A project API call by host; JSON bodies are parsed. */
  call(
    host: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: any; text: string }>;
  /** An instance settings key, by the instance session. */
  instanceKey(key: string, value: unknown): Promise<number>;
  /** Posts one signed SNS notification carrying `message` to the instance's SES route. */
  notify(message: string, messageId?: string): Promise<{ status: number; text: string }>;
  /** Writes into a project's database, as a fixture does. */
  write(
    slug: string,
    statements: ReadonlyArray<string>,
    values?: Array<Array<string | null>>,
  ): void;
  /** Loop failures the instance reported. */
  failures: Array<unknown>;
  close(): Promise<void>;
}

export async function sesFixture(): Promise<SesFixture> {
  const clock = new TestClock();
  const net = network();
  const admin = await adminCredentials();
  const dataDir = await mkdtemp(join(tmpdir(), "iglo-email-b191-"));
  registerLegacyPrimary(dataDir);
  const instance: Instance = await openInstance(
    {
      dataDir,
      rootUrl: "http://127.0.0.1",
      listen: { host: "127.0.0.1", port: 0 },
      seed: { admin: { user: admin.user, password: admin.password } },
      snsFetch: net.fetch,
    },
    clock,
  );
  await instance.add({ slug: "alpha", name: "Alpha", hostname: ALPHA });
  const server = serveRouted({ host: "127.0.0.1", port: 0 }, (incoming, peer) =>
    instance.dispatch(incoming, peer),
  );
  instance.attach(server);
  // The loops: the webhook delivery and the retention pass run on the test clock.
  const failures: Array<unknown> = [];
  instance.start((failure) => failures.push(failure));
  const port = server.port!;
  const operator = must((await instanceLogin(port, PRIMARY, admin)).session);
  const keys = new Map<string, string>();
  for (const host of [PRIMARY, ALPHA]) {
    keys.set(host, await createApiUser(port, host, await logIn(port, host, admin), "ses"));
  }
  const instanceKey = async (key: string, value: unknown) =>
    (await instanceCall(port, PRIMARY, operator, "PUT", `/api/instance/settings/${key}`, value))
      .status;
  for (const [key, value] of Object.entries({
    "bounce.enabled": true,
    "bounce.webhooks_enabled": true,
    "bounce.ses_enabled": true,
    "bounce.ses_topic_arns": ["arn:aws:sns:*:123456789012:*"],
    "webhooks.block_private_addresses": false,
  })) {
    const status = await instanceKey(key, value);
    if (status !== 200) {
      throw new Error(`${key}: ${status}`);
    }
  }
  return {
    clock,
    port,
    dataDir,
    operator,
    async call(host, method, path, body) {
      const answer = await api(port, host, must(keys.get(host)), method, path, body);
      let parsed: unknown;
      try {
        parsed = JSON.parse(answer.text);
      } catch {
        parsed = undefined;
      }
      return { status: answer.status, body: parsed, text: answer.text };
    },
    instanceKey,
    async notify(message, messageId) {
      const body = envelope(
        { clock },
        { Message: message, ...(messageId ? { MessageId: messageId } : {}) },
      );
      const response = await request(port, PRIMARY, "/webhooks/service/ses", {
        method: "POST",
        headers: { "x-amz-sns-message-type": "Notification" },
        body: JSON.stringify(body),
      });
      return { status: response.status, text: await response.text() };
    },
    write(slug, statements, values = []) {
      const db = new Database(join(dataDir, "projects", slug, "iglo-email.db"));
      try {
        db.run("PRAGMA busy_timeout = 5000");
        statements.forEach((statement, i) => db.run(statement, values[i] ?? []));
      } finally {
        db.close();
      }
    },
    failures,
    async close() {
      await server.stop(true);
      await instance.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function must<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("missing");
  }
  return value;
}

/** A tx send row in `slug`'s database; returns its UUID (its Message-ID is `<uuid@host>`). */
export function seedSend(
  f: SesFixture,
  slug: string,
  email: string,
  source = "tx",
  subscriberId: number | null = null,
): string {
  const uuid = crypto.randomUUID();
  const at = f.clock.now().toISOString();
  f.write(
    slug,
    [
      `INSERT INTO sends (uuid, source, kind, subscriber_id, to_email, status, created_at, attempted_at, sent_at)
       VALUES (?, ?, 'transactional', ?, ?, 'sent', ?, ?, ?)`,
    ],
    [[uuid, source, subscriberId === null ? null : String(subscriberId), email, at, at, at]],
  );
  return uuid;
}

/** A finished campaign in `slug`'s database; returns its UUID. */
export function seedCampaign(f: SesFixture, slug: string): string {
  const uuid = crypto.randomUUID();
  const at = f.clock.now().toISOString();
  f.write(
    slug,
    [
      `INSERT INTO campaigns (uuid, name, subject, from_email, body, messenger, status, created_at, updated_at)
       VALUES (?, 'C', 's', 'news@example.test', 'b', 'email', 'finished', ?, ?)`,
    ],
    [[uuid, at, at]],
  );
  return uuid;
}

export interface EventOptions {
  sesId: string;
  messageId: string;
  to: string;
  subject?: string;
  source?: string;
  /** The event's own object, such as `{ bounce: {...} }`. */
  extra?: Record<string, unknown>;
  /** Fields of `mail` to replace. */
  mail?: Record<string, unknown>;
}

/** An SES event-publishing message of `type`, as SNS carries it. */
export function sesEvent(f: { clock: TestClock }, type: string, options: EventOptions): string {
  const at = f.clock.now().toISOString();
  return JSON.stringify({
    eventType: type,
    mail: {
      timestamp: at,
      source: options.source ?? "News <news@send.example.test>",
      messageId: options.sesId,
      destination: [options.to],
      headersTruncated: false,
      headers: [
        { name: "Message-ID", value: options.messageId },
        { name: "Subject", value: options.subject ?? "Hello" },
      ],
      commonHeaders: {
        messageId: options.messageId,
        subject: options.subject ?? "Hello",
        to: [options.to],
      },
      ...options.mail,
    },
    ...options.extra,
  });
}

export const hardBounce = (to: string, timestamp: string) => ({
  bounce: {
    bounceType: "Permanent",
    bounceSubType: "General",
    timestamp,
    bouncedRecipients: [
      {
        emailAddress: to,
        status: "5.1.1",
        action: "failed",
        diagnosticCode: `smtp; 550 5.1.1 <${to}>: Recipient address rejected`,
      },
    ],
  },
});
