// B192c: an instance with two projects in this process on a test clock, sending through a stand-in
// for an Amazon SES endpoint and taking signed SNS notices. Mail arrives through the project's own
// `deliver`; everything else goes over HTTP, on both mounts of the inbox API.
import { Database } from "bun:sqlite";
import { Socket } from "node:net";
import { join } from "node:path";
import { projectDirectory } from "@/projects/layout";
import { placeRestoreHold } from "@/settings/hold";
import { envelope, network } from "@/test/bounces/ses-fixture";
import { createApiUser, logIn, request, sessionHeaders } from "@/test/projects/fixture";
import type { Session } from "@/test/projects/fixture";
import { createProject, openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
import type { LifecycleFixture } from "@/test/projects/lifecycle-fixture";
import { device } from "@/test/push/fixture";
import { asBody } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { startSink } from "@/test/tx/sink";
import type { Captured } from "@/test/tx/sink";
import type { Cleanup } from "@/test/watch-test";
import type { DeliveryMeta } from "@/inbox/deliver";
import type {
  Draft,
  DraftCreate,
  DraftSend,
  Mailbox,
  MailboxInput,
  Message,
  PushPayload,
  Thread,
  ThreadPage,
} from "@/inbox/types";

export const SES_HOST = "email-smtp.eu-west-1.amazonaws.com";
export const OTHER = "other.example.test";
export const SHOP = "shop@example.org";

export interface Answer<T = any> {
  status: number;
  headers: Headers;
  text: string;
  data: T;
  message: string;
  code: string;
}
export async function read<T>(response: Response): Promise<Answer<T>> {
  const text = await response.text();
  let body: { data?: T; message?: string; code?: string } = {};
  if (response.headers.get("content-type")?.startsWith("application/json")) {
    body = asBody(JSON.parse(text));
  }
  return {
    status: response.status,
    headers: response.headers,
    text,
    data: asBody<T>(body.data),
    message: body.message ?? "",
    code: body.code ?? "",
  };
}

/**
 * For the life of this process a socket reaches loopback only: the SES endpoint is whatever sink the
 * open fixture has, and any other address fails, also when no fixture is open.
 */
let sesPort: number | undefined;
let keepsSocketLimit = false;
type Connect = (...args: Array<unknown>) => Socket;
const real: Connect = asBody(Socket.prototype.connect);
const guarded: Connect = function guarded(this: Socket, ...args) {
  const list = asBody<Array<unknown>>(Array.isArray(args[0]) ? args[0] : args);
  const target = asBody<{ host?: string; port?: number }>(list[0]);
  if (target.host === SES_HOST && sesPort) {
    list[0] = { ...target, host: "127.0.0.1", port: sesPort };
    if (!keepsSocketLimit) {
      // The SMTP client drops a silent connection after 30 s of real time. Here only the clock ends one.
      this.setTimeout = () => this;
    }
  } else if (!["127.0.0.1", "::1", "localhost"].includes(target.host ?? "")) {
    process.nextTick(() => this.destroy(new Error(`Tests never connect to ${target.host}`)));
    return this;
  }
  return real.apply(this, args);
};
Socket.prototype.connect = asBody(guarded);

export type Slug = "main" | "other";
const hosts: Record<Slug, string> = { main: PRIMARY, other: OTHER };

/** What the endpoint does with a message: SES's reply with a new id, unless told otherwise. */
export interface Endpoint {
  reply?: (message: Captured) => string | null;
  reject?: (to: string) => boolean | string;
  hold?: (to: Array<string>) => boolean;
  ignore?: (verb: string, to: Array<string>) => boolean;
  answer?: (verb: string) => string | undefined;
}

/**
 * `alone` leaves the instance with its first project, as most have it. `socketLimit` keeps the SMTP
 * client's own limit on a silent connection, which runs in real time.
 */
export async function wired(
  options: {
    dataDir?: string;
    clock?: TestClock;
    alone?: boolean;
    forBrowser?: boolean;
    cleanup?: Cleanup;
    socketLimit?: boolean;
  } = {},
) {
  const clock = options.clock ?? new TestClock();
  const endpoint: Endpoint = {};
  let sent = 0;
  const sink = await startSink({
    clock,
    reject: (to) => endpoint.reject?.(to) ?? false,
    hold: (to) => endpoint.hold?.(to) ?? false,
    ignore: (verb, to) => endpoint.ignore?.(verb, to) ?? false,
    answer: (verb) => endpoint.answer?.(verb),
    reply: (message) => (endpoint.reply ? endpoint.reply(message) : `250 Ok ${sesId((sent += 1))}`),
  });
  options.cleanup?.("the mail server", () => sink.close());
  sesPort = sink.port;
  keepsSocketLimit = !!options.socketLimit;
  let life: LifecycleFixture;
  try {
    life = await openLifecycle(clock, {
      snsFetch: network().fetch,
      // A push service that is always down: what is queued stays queued, and nothing goes out.
      pushTransport: {
        lookup: async () => ["93.184.216.34"],
        fetch: asBody<typeof fetch>(async () => new Response(null, { status: 503 })),
      },
      ...(options.dataDir ? { dataDir: options.dataDir } : undefined),
      ...(options.forBrowser ? { forBrowser: true } : undefined),
      ...(options.cleanup ? { cleanup: options.cleanup } : undefined),
    });
  } catch (error) {
    sesPort = undefined;
    await sink.close();
    throw error;
  }
  const { port, operator } = life;
  const settings = async (values: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(values)) {
      const answer = await read(await life.call("PUT", `/api/instance/settings/${key}`, value));
      if (answer.status !== 200) {
        throw new Error(`${key}: ${answer.status} ${answer.text}`);
      }
    }
  };
  if (!options.dataDir) {
    if (!options.alone) {
      await createProject(life, { slug: "other", name: "Other", hostname: OTHER });
    }
    const { data } = await read<Record<string, any>>(
      await life.call("GET", "/api/instance/settings"),
    );
    await settings({
      "inbox.enabled": true,
      "messaging.max_send_rate": 0,
      smtp: [
        {
          ...asBody<Record<string, unknown>>(data.smtp[0]),
          enabled: true,
          host: SES_HOST,
          // Nothing listens here.
          port: 9,
          auth_protocol: "none",
          username: "",
          password: "",
          tls_type: "none",
          email_headers: [{ "X-SES-CONFIGURATION-SET": "events" }],
          // For the greeting, in real time too. The longest there is: past it the default of 5 s applies.
          wait_timeout: "5m",
        },
      ],
      "bounce.enabled": true,
      "bounce.webhooks_enabled": true,
      "bounce.ses_enabled": true,
      "bounce.ses_topic_arns": ["arn:aws:sns:*:123456789012:*"],
    });
  }

  if (!options.dataDir) {
    const phone = device("phone").subscription;
    const db = new Database(join(life.dataDir, "instance.db"));
    db.run("PRAGMA busy_timeout = 5000");
    db.run(
      `INSERT INTO push_subscriptions(uuid,endpoint,p256dh,auth,label,created_at)
VALUES('device',?,?,?,'Phone',?)`,
      [phone.endpoint, phone.keys.p256dh, phone.keys.auth, clock.now().toISOString()],
    );
    db.close();
  }

  /** The app's mount: the instance session with its CSRF token. */
  const app = async <T = any>(slug: Slug, method: string, path: string, body?: unknown) =>
    read<T>(await life.call(method, `/api/instance/inbox/projects/${slug}${path}`, body));
  const sessions = new Map<Slug, Session>();
  for (const slug of options.alone ? (["main"] as const) : (["main", "other"] as const)) {
    sessions.set(slug, await logIn(port, hosts[slug], life.admin));
  }
  const sessionOf = (slug: Slug) => {
    const session = sessions.get(slug);
    if (!session) {
      throw new Error("No session");
    }
    return session;
  };
  /** The project's mount, by a project session or with `authorization`. */
  const project = async <T = any>(
    slug: Slug,
    method: string,
    path: string,
    body?: unknown,
    authorization?: string,
  ) => {
    const init: RequestInit = {
      method,
      headers: authorization
        ? { authorization, "content-type": "application/json" }
        : sessionHeaders(sessionOf(slug)),
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    return read<T>(await request(port, hosts[slug], path, init));
  };
  /** The Authorization header of a new API user of `slug` with exactly `permissions`. */
  const apiUser = async (slug: Slug, permissions: Array<string>) => {
    const name = `user-${crypto.randomUUID().slice(0, 8)}`;
    const role = await project<{ id: number }>(slug, "POST", "/api/roles/users", {
      name,
      permissions,
    });
    const user = await project<{ username: string; password: string }>(slug, "POST", "/api/users", {
      username: name,
      type: "api",
      status: "enabled",
      user_role_id: role.data.id,
    });
    if (user.status !== 200) {
      throw new Error(user.text);
    }
    return `Basic ${btoa(`${user.data.username}:${user.data.password}`)}`;
  };
  const upload = async (
    slug: Slug,
    draft: string,
    name: string,
    type: string,
    bytes: Uint8Array,
    id: string = crypto.randomUUID(),
  ) => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(bytes)], name, { type }));
    return read<{ uuid: string; filename: string; size: number }>(
      await request(
        port,
        PRIMARY,
        `/api/instance/inbox/projects/${slug}/drafts/${draft}/attachments/${id}`,
        {
          method: "PUT",
          headers: { cookie: operator.cookie, "x-csrf-token": operator.csrf },
          body: form,
        },
      ),
    );
  };
  return {
    ...life,
    clock,
    sink,
    endpoint,
    settings,
    app,
    project,
    apiUser,
    upload,
    async superUser(slug: Slug) {
      return createApiUser(port, hosts[slug], sessionOf(slug), `api-${crypto.randomUUID()}`);
    },
    async mailbox(slug: Slug, address: string, more: Partial<MailboxInput> = {}) {
      const answer = await app<Mailbox>(slug, "POST", "/mailboxes", {
        address,
        display_name: "Team",
        ...more,
      });
      if (answer.status !== 200) {
        throw new Error(answer.text);
      }
      return answer.data;
    },
    async deliver(
      slug: Slug,
      mailbox: string,
      raw: string | Uint8Array,
      meta: Partial<DeliveryMeta> = {},
    ) {
      const inbox = life.instance.inboxes().find((item) => item.slug === slug);
      if (!inbox) {
        throw new Error("No inbox");
      }
      return inbox.deliver(typeof raw === "string" ? Buffer.from(raw) : raw, { mailbox, ...meta });
    },
    async draft(slug: Slug, mailbox: Mailbox, more: Partial<DraftCreate> = {}) {
      return app<Draft>(slug, "POST", "/drafts", { ...draftOf(mailbox), ...more });
    },
    thread: async (slug: Slug, uuid: string) =>
      (await app<Thread>(slug, "GET", `/threads/${uuid}`)).data,
    threads: async (slug: Slug, query = "") =>
      (await app<ThreadPage>(slug, "GET", `/threads${query}`)).data.threads,
    /** Sends a draft as it is now, or as `seen` says the user saw it. */
    async send(slug: Slug, uuid: string, seen?: DraftSend) {
      let body = seen;
      if (!body) {
        const { data } = await app<Draft | undefined>(slug, "GET", `/drafts/${uuid}`);
        body = data ? seenOf(data) : { revision: 0, attachments: [] };
      }
      return app<Message>(slug, "POST", `/drafts/${uuid}/send`, body);
    },
    /** Places the restore hold in a project's database, as a restored backup carries it. */
    hold(slug: Slug) {
      const db = new Database(join(projectDirectory(life.dataDir, slug), "iglo-email.db"));
      db.run("PRAGMA busy_timeout = 5000");
      placeRestoreHold(db, clock.now().toISOString());
      db.close();
    },
    /** What was queued for the one device this fixture has, oldest first. */
    pushes() {
      const db = new Database(join(life.dataDir, "instance.db"), { readonly: true });
      try {
        return db
          .query<{ payload_json: string }, []>("SELECT payload_json FROM push_outbox ORDER BY id")
          .all()
          .map((row) => asBody<PushPayload>(JSON.parse(row.payload_json)));
      } finally {
        db.close();
      }
    },
    /** Posts one signed SNS notification to the instance's SES route. */
    async notify(message: string, id?: string) {
      const signed = envelope({ clock }, { Message: message, ...(id ? { MessageId: id } : {}) });
      return request(port, PRIMARY, "/webhooks/service/ses", {
        method: "POST",
        headers: { "x-amz-sns-message-type": "Notification" },
        body: JSON.stringify(signed),
      });
    },
    async close(keep = false) {
      await life.close(keep);
      sesPort = undefined;
      await sink.close();
    },
  };
}
export type Wired = Awaited<ReturnType<typeof wired>>;

export const sesId = (n: number) =>
  `0100019a0000000${n}-11111111-2222-3333-4444-555555555555-000000`;

/** A draft as the user saw it, for sending or deleting it. */
export const seenOf = (draft: Draft): DraftSend => ({
  revision: draft.revision,
  attachments: draft.attachments.map((file) => file.uuid),
});

export const draftOf = (mailbox: Mailbox) => ({
  mailbox: mailbox.uuid,
  from: mailbox.address,
  to: [{ name: "Ana", address: "ana@example.net" }],
  cc: [],
  bcc: [],
  subject: "Offer",
  html: "<p>Hello</p>",
});
