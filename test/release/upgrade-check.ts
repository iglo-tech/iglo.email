// The release gate's upgrade check (docs/briefs/B100.md step 11): the previous release fills a data
// directory with three projects and stops in the middle of a campaign and of each sequence. The new
// executable takes the directory over, and also the backup the previous release wrote of it. What
// both answer through the API is compared in full (upgrade-snapshot.ts), and so is every mail.
// Everything goes through the executables' own HTTP API, command line and SMTP.
//
// What it covers, by the tables that hold it. "Compared" is the held copy's API answers, old
// release against new.
// - Compared: address_rules, bounces, campaigns, campaign_deliveries, campaign_lists,
//   campaign_views, enrollments, events, link_clicks, lists, media, projects, roles, sends,
//   sequences, sequence_steps, ses_events, ses_messages, settings, subscriber_lists, subscribers,
//   templates, users, webhooks, webhook_deliveries, and the dashboard's and lists' counts.
// - Compared and used: campaign_media and the files (the bytes over HTTP, and in the campaign
//   mails), links (in the mails), sessions and API tokens, hostnames, admin_account, webhook secrets
//   (a signed delivery), suppressions and suppression_keys (someone who wiped themselves is created
//   again and joins no list), the idempotency keys of sends, campaigns due after the takeover.
// - Not covered: secrets the API only masks (SMTP, S3 and bounce passwords, two-factor secrets),
//   source_stream_* (needs an external database), disposable_* (downloaded lists), test_sends,
//   ses_alerts, bounce_receipts (repeated SES notices), admin_sessions, hostnames a project had
//   before, S3 uploads, public forms, rendered admin pages, a crash during the takeover. The inbox
//   and push tables did not exist in v2.5.2: only that they stay off is checked.
import { deepStrictEqual, equal, match, notDeepStrictEqual, ok } from "node:assert/strict";
import { createHmac } from "node:crypto";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { must } from "@/invariant";
import { envelope } from "@/test/bounces/ses-fixture";
import { startSnsTunnel } from "@/test/bounces/sns-tunnel";
import { asBody } from "@/test/read-body";
import { readyOnPortZero, stopChild } from "@/test/serve-port";
import { instanceClient } from "@/test/settings/instance-client";
import {
  parse,
  readPaths,
  sameInstanceSettings,
  sameSnapshot,
  snapshot,
} from "@/test/release/upgrade-snapshot";
import type { Allowed, Known, Snapshot } from "@/test/release/upgrade-snapshot";
import { startSink } from "@/test/tx/sink";
import { untilState } from "@/test/wait";

const PROJECTS = [
  { slug: "main", host: "127.0.0.1" },
  { slug: "shop", host: "shop.example.com" },
  { slug: "blog", host: "blog.example.com" },
] as const;
const READERS = 30;
/** Marketing mails a second across the projects: the campaign below takes at least 15 s. */
const RATE = 2;
/** Long enough to stop the server before the second step is due, short enough to wait for. */
const SECOND_STEP_SECONDS = 25;
/** Longer than the campaign runner's scan and every sending loop's poll. */
const QUIET_MS = 6500;
/** Long enough to stop the old release first; the takeover itself outlasts it. */
const DUE_MS = 15_000;
const HOLD = "x-iglo-email-hold";
const GRANTS = {
  reader: ["lists:get_all", "subscribers:get", "subscribers:get_all"],
  mailer: ["tx:send"],
  scoped: ["campaigns:get"],
} as const;
const USERS = ["owner", "reader", "mailer", "scoped"] as const;
type User = (typeof USERS)[number];

/** Everything a release may change in an existing install. Extend it with the release that does. */
const ALLOWED: Allowed = {
  superAdmin: ["inbox:get", "inbox:send", "inbox:manage"],
  settings: {
    "inbox.enabled": false,
    "inbox.ses_topic_arns": [],
    "inbox.s3_bucket": "",
    "inbox.s3_prefix": "inbound/",
    "inbox.s3_keep_days": 0,
    "inbox.s3_region": "",
    "inbox.s3_access_key": "",
    "inbox.s3_secret_key": "",
  },
};

/** Other than the defaults, so that a lost or reset value shows. None of them calls out. */
const INSTANCE_SETTINGS = {
  "bounce.enabled": true,
  "bounce.webhooks_enabled": true,
  "bounce.ses_enabled": true,
  "bounce.ses_topic_arns": ["arn:aws:sns:eu-west-1:123456789012:bounces"],
  "bounce.postmark": { enabled: false, username: "postmark", password: "synthetic-secret" },
  "ses.cost_per_1000": 0.12,
  "ses.warning_bounce_rate": 3.5,
  "ses.events_retention_days": 60,
  // The webhook receiver is on loopback.
  "webhooks.block_private_addresses": false,
  "sources.enabled": true,
  "sources.private_hosts": ["pocketbase"],
  "validation.disposable_lists": ["https://lists.example.com/disposable.txt"],
  "validation.known_providers": ["mail.example.com"],
  "validation.dns_servers": ["127.0.0.1:5353"],
  "security.trusted_proxies": ["10.0.0.1"],
  "security.session_duration": "5d",
  "appearance.admin.custom_css": "body { color: teal; }",
};
const sender = (slug: string) => `letters@${slug}.example.org`;
const projectSettings = (slug: string) => ({
  "app.site_name": `Letters ${slug}`,
  "app.site_url": `https://${slug}.example.org`,
  "app.from_email": [`Letters <${sender(slug)}>`],
  "app.max_send_errors": 50,
  "app.enable_public_archive": true,
  "app.send_optin_confirmation": false,
  "privacy.individual_tracking": true,
  // On, the default, in the other projects: a value lost or forced either way shows.
  "privacy.unsubscribe_header": slug !== "blog",
  "privacy.allow_wipe": true,
  "privacy.record_optin_ip": true,
  "privacy.exportable": ["profile"],
  "privacy.domain_blocklist": ["blocked.example"],
  "privacy.preference_fields": [
    {
      key: "plan",
      label: "Plan",
      type: "text",
      editable: true,
      required: false,
      min: null,
      max: null,
      options: [],
    },
  ],
  "marketing.min_interval": "P3D",
  "security.public_rate_limit": { subscribe: 5, optin: 6, unsubscribe: 7, privacy: 8 },
  "security.trusted_urls": [`https://${slug}.example.org`],
  "upload.extensions": ["png", "pdf"],
  "bounce.actions": {
    soft: { count: 3, action: "none" },
    hard: { count: 1, action: "blocklist" },
    complaint: { count: 1, action: "unsubscribe" },
  },
  "appearance.brand.accent": "#aa3300",
});

export interface UpgradeCheck {
  /** The earlier release's executable, and the one that takes over. */
  readonly previous: string;
  readonly current: string;
  /** Gets a directory of its own in here, left behind when the check fails. */
  readonly directory: string;
  readonly log: (line: string) => void;
}

interface Admin {
  readonly user: string;
  readonly password: string;
}
interface Server {
  readonly port: number;
  /** Stops it in order; it must exit 0 and have written nothing to stderr. */
  stop(): Promise<void>;
  kill(): Promise<void>;
}
/** What the previous release stored in one project, and what its API said about it. */
interface Filled {
  readonly slug: string;
  readonly host: string;
  readonly tokens: Record<User, string>;
  readonly session: string;
  readonly list: number;
  readonly staff: number;
  /** A campaign to the staff list, the only one the scoped token may read. */
  readonly scoped: number;
  readonly template: number;
  readonly draft: number;
  readonly finished: number;
  readonly scheduled: number;
  readonly paced: number;
  readonly sequence: number;
  /** The second reader, who is in the sequence. */
  readonly enrolled: number;
  readonly key: string;
  /** What the first call with `key` answered. */
  readonly receipt: unknown;
  readonly media: number;
  /** Signs what the webhook receiver gets. */
  readonly secret: string;
  readonly known: Known;
}

async function serve(
  executable: string,
  dataDir: string,
  admin?: Admin,
  environment: Record<string, string> = {},
): Promise<Server> {
  const child = Bun.spawn([executable, "serve", "--port", "0", "--root-url", "http://127.0.0.1"], {
    cwd: dataDir,
    env: {
      PATH: "",
      IGLO_EMAIL_DATA_DIR: dataDir,
      ...environment,
      ...(admin
        ? { IGLO_EMAIL_ADMIN_USER: admin.user, IGLO_EMAIL_ADMIN_PASSWORD: admin.password }
        : {}),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const { port } = await readyOnPortZero(child);
  return {
    port,
    async stop() {
      const code = await stopChild(child, "SIGTERM", 20_000);
      deepStrictEqual(
        { code, stderr: await new Response(child.stderr).text() },
        { code: 0, stderr: "" },
        `${executable}: stop`,
      );
    },
    async kill() {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}

async function command(executable: string, args: Array<string>) {
  const child = Bun.spawn([executable, ...args], {
    env: { PATH: "" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 120_000,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  equal(stderr, "", args.join(" "));
  return { code, stdout };
}

function send(
  server: Server,
  host: string,
  headers: Record<string, string>,
  method: string,
  path: string,
  body?: unknown,
) {
  return fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    redirect: "manual",
    headers: { ...headers, host, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The `data` of a call that must succeed. */
async function call<T = any>(...args: Parameters<typeof send>): Promise<T> {
  const response = await send(...args);
  const text = await response.text();
  equal(response.status, 200, `${args[1]} ${args[3]} ${args[4]}: ${text}`);
  return asBody<{ data: T }>(JSON.parse(text)).data;
}

const status = async (...args: Parameters<typeof send>) => (await send(...args)).status;
const token = (authorization: string) => ({ authorization });

async function logIn(server: Server, host: string, user: string, password: string) {
  const url = `http://127.0.0.1:${server.port}/admin/login`;
  const page = await fetch(url, { headers: { host } });
  const nonce = /name="nonce"\s+value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
  const login = await fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: {
      host,
      "content-type": "application/x-www-form-urlencoded",
      cookie: page.headers.getSetCookie()[0]?.split(";")[0] ?? "",
    },
    body: new URLSearchParams({ username: user, password, nonce, next: "/admin" }).toString(),
  });
  equal(login.status, 302, `login of ${user} on ${host}`);
  return login.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

/** What sending changes. */
const MOVES = /campaigns|sends|sequences|enrollments|dashboard|deliverability|activity|export/;
const MAIL_COUNTS = new Set(["sent_24h", "running_campaigns", "queued_marketing"]);
const standingStill = (all: Snapshot): Snapshot =>
  Object.fromEntries(Object.entries(all).filter(([path]) => !MOVES.test(path)));

const sha256 = (bytes: string | ArrayBuffer | Uint8Array<ArrayBuffer>) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** Every answer of a project's API, its files, and what each credential says about itself. */
async function answers(server: Server, project: Filled, paths: Paths) {
  const { host, tokens } = project;
  const all = await snapshot(
    (path) => send(server, host, token(tokens.owner), "GET", path),
    paths,
    project.known,
  );
  const profile = async (headers: Record<string, string>) =>
    parse(JSON.stringify(await call(server, host, headers, "GET", "/api/profile")));
  const files = await call<{ results: Array<{ url: string; thumb_url: string | null }> }>(
    server,
    host,
    token(tokens.owner),
    "GET",
    "/api/media",
  );
  for (const { url, thumb_url: thumbnail } of files.results) {
    for (const file of [url, ...(thumbnail ? [thumbnail] : [])]) {
      const { pathname } = new URL(file, "http://127.0.0.1");
      const response = await send(server, host, {}, "GET", pathname);
      equal(response.status, 200, `${project.slug}: the file ${pathname}`);
      all[`file ${pathname}`] = sha256(await response.arrayBuffer());
    }
  }
  all.session = await profile({ cookie: project.session });
  for (const user of USERS) {
    all[user] = await profile(token(tokens[user]));
  }
  return all;
}

type Paths = Awaited<ReturnType<typeof readPaths>>;
type Sink = Awaited<ReturnType<typeof startSink>>;
/** Loaded with the first mail: the gate imports this module where no package is installed. */
async function parseMail(data: string) {
  const { default: PostalMime } = await import("postal-mime");
  return PostalMime.parse(data);
}
const subject = (text: string) => /^Subject: (.*)$/m.exec(text)?.[1]?.trim() ?? "";
/** Everyone who got a mail with this subject, once for each copy, sorted. */
const got = (sink: Sink, title: string, from = 0) =>
  sink.messages
    .slice(from)
    .filter((message) => subject(message.data) === title)
    .flatMap((message) => message.to)
    .sort();
const line = (slug: string, to: string, name: string) =>
  `${name} ${slug} from ${sender(slug)} to ${to}`;
/** The previous release's mail that each kind of mail must look like. */
const MODELS: Record<string, string> = {
  Finished: "Finished",
  Paced: "Finished",
  Draft: "Finished",
  Fresh: "Finished",
  Due: "Finished",
  Scheduled: "Finished",
  Receipt: "Receipt",
  First: "First",
  Second: "First",
};
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

/** A header without the values that each mail has its own of. */
function varying(key: string, value: string, names: ReadonlyMap<string, string>) {
  if (key === "message-id") {
    return value.replaceAll(UUID, (uuid) => names.get(uuid) ?? "<own uuid>");
  }
  return value.replace(/boundary="[^"]+"/, "boundary");
}

/** What a uuid in a mail stands for. Never the bare address or title: those may stand there too. */
export const uuidOf = (what: string) => `uuid of ${what}`;

/**
 * A whole mail, decoded: envelope sender, headers in order, every part. Only what must differ
 * between two mails of a kind is replaced: the title, the reader's address, the date, the part
 * boundary, and each uuid by what it names, so another reader's link shows, and so does an address
 * where a uuid belongs. `names` holds that for the uuids; an unknown one may only be a Message-ID.
 */
export async function whole(
  message: Pick<Sink["messages"][number], "from" | "to" | "data">,
  names: ReadonlyMap<string, string>,
) {
  const { headers, text, html, attachments } = await parseMail(message.data);
  return JSON.stringify(
    {
      from: message.from,
      headers: headers.map(({ key, value }) => [
        key,
        key === "date" ? "<date>" : varying(key, value, names),
      ]),
      text,
      html,
      attachments: attachments.map(({ filename, mimeType, content: bytes }) => [
        filename,
        mimeType,
        sha256(typeof bytes === "string" ? bytes : new Uint8Array(bytes)),
      ]),
    },
    null,
    1,
  )
    .replaceAll(UUID, (uuid) => names.get(uuid) ?? uuid)
    .replaceAll(subject(message.data), "<title>")
    .replaceAll(message.to.join(), "<reader>");
}

/** Every mail since `from`, one line for each copy, sorted; each must look like its model. */
async function mails(sink: Sink, from: number, names: ReadonlyMap<string, string>) {
  const lines: Array<string> = [];
  for (const message of sink.messages.slice(from)) {
    const title = subject(message.data);
    const [kind = "", slug] = title.split(" ");
    const model = sink.messages.find(({ data }) => subject(data) === `${MODELS[kind]} ${slug}`);
    const text = await whole(message, names);
    ok(text.includes("Text of <title>"), `the text of "${title}"`);
    equal(
      text,
      await whole(must(model, `model of "${title}"`), names),
      `"${title}" to ${message.to.join()}`,
    );
    lines.push(`${title} from ${message.from} to ${message.to.join()}`);
  }
  return lines.sort();
}
/** More than the whole check sends: a release that never stops sending must not look busy. */
const MOST_MAILS = 2000;
const progress = (sink: Sink) => String(Math.min(sink.messages.length, MOST_MAILS));
const reached = (sink: Sink, title: string, count: number, from = 0) =>
  untilState(() => got(sink, title, from).length >= count, {
    label: `"${title}" to ${count}`,
    progress: () => progress(sink),
    stallMs: 60_000,
  });
const campaignStatus = async (server: Server, project: Filled, id: number) =>
  (
    await call<{ status: string }>(
      server,
      project.host,
      token(project.tokens.owner),
      "GET",
      `/api/campaigns/${id}`,
    )
  ).status;
async function finishes(server: Server, sink: Sink, project: Filled, id: number) {
  await untilState(async () => (await campaignStatus(server, project, id)) === "finished", {
    label: `Campaign ${id} of ${project.slug}`,
    progress: () => progress(sink),
    stallMs: 60_000,
  });
}

const readers = (slug: string) =>
  Array.from(
    { length: READERS },
    (_, index) => `${slug}-${String(index).padStart(2, "0")}@example.net`,
  );

const content = (name: string, slug: string, list: number, file: number) => ({
  name,
  subject: `${name} ${slug}`,
  lists: [list],
  content_type: "html",
  type: "regular",
  messenger: "email",
  media: [file],
  body: `<p>Text of ${name} ${slug} <a href="{{ "https://www.example.org/${slug}" | track_link }}">more</a> {{ track_view }}</p>`,
});

async function media(server: Server, host: string, session: Record<string, string>) {
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const form = new FormData();
  form.append("file", new File([Buffer.from(png, "base64")], "logo.png", { type: "image/png" }));
  const response = await fetch(`http://127.0.0.1:${server.port}/api/media`, {
    method: "POST",
    headers: { ...session, host },
    body: form,
  });
  const text = await response.text();
  equal(response.status, 200, `media on ${host}: ${text}`);
  return asBody<{ data: { id: number } }>(JSON.parse(text)).data.id;
}

/** Who opted out, was blocked, or bounced before the upgrade: no campaign may reach them again. */
const OPTED_OUT = { unsubscribed: 3, blocklisted: 4, bounced: 5 } as const;
const audience = (slug: string) =>
  readers(slug).filter((_, index) => !Object.values<number>(OPTED_OUT).includes(index));

/** Gets the first campaign, then deletes themselves, which must keep them off every list. */
const gone = (slug: string) => `${slug}-gone@example.net`;

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const mailOf = (sink: Sink, title: string) =>
  must(
    sink.messages.find(({ data }) => subject(data) === title),
    title,
  );

/** The reader of a finished campaign's mail opens it and follows its link, so analytics have rows. */
async function reads(
  server: Server,
  host: string,
  sink: Sink,
  slug: string,
  names: Map<string, string>,
) {
  const { html = "" } = await parseMail(mailOf(sink, `Finished ${slug}`).data);
  const pixel = must(/\/campaign\/\S+\/px\.png/.exec(html)?.[0], "tracking pixel");
  const link = must(/\/link\/([^/\s]+)\/[^"\s]+/.exec(html), "tracked link");
  names.set(must(link[1], "link uuid"), uuidOf(`the link of ${slug}`));
  equal(await status(server, host, {}, "GET", pixel), 200, "pixel");
  equal(await status(server, host, {}, "GET", link[0]), 307, "link");
}

/** The reader `gone` follows their own link to delete everything about them. */
async function wipes(server: Server, host: string, sink: Sink, slug: string) {
  const own = sink.messages.find(
    ({ data, to }) => subject(data) === `Finished ${slug}` && to.includes(gone(slug)),
  );
  const { html = "" } = await parseMail(must(own, "their mail").data);
  const [, campaign, reader] = must(
    /\/subscription\/([^/"]+)\/([^/"?]+)/.exec(html),
    "unsubscribe link",
  );
  const path = `/subscription/${campaign}/wipe/${reader}?confirm=true`;
  equal(await status(server, host, {}, "POST", path), 200, "wipe");
}

interface Hook {
  readonly slug: string;
  readonly signature: string;
  readonly body: string;
}
/** Receives the webhooks of every project, by its slug in the path. */
function hookReceiver() {
  const got: Array<Hook> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      got.push({
        slug: new URL(request.url).pathname.slice(1),
        signature: request.headers.get("x-iglo-email-signature") ?? "",
        body: await request.text(),
      });
      return new Response("ok");
    },
  });
  return { got, url: `http://127.0.0.1:${server.port}`, close: () => server.stop(true) };
}
type Hooks = ReturnType<typeof hookReceiver>;
/** The next webhook names `gone`, by the external id, as deleted, signed with the secret from before the upgrade. */
async function deletionReported(
  hooks: Hooks,
  from: number,
  slug: string,
  secret: string,
): Promise<void> {
  const mine = () => hooks.got.slice(from).filter((hook) => hook.slug === slug);
  await untilState(() => mine().length > 0, {
    label: `Webhook of ${slug}`,
    progress: () => String(hooks.got.length),
    stallMs: 60_000,
  });
  const [hook] = mine();
  const { signature, body } = must(hook, "webhook");
  const time = /^t=(\d+),/.exec(signature)?.[1];
  const expected = createHmac("sha256", secret).update(`${time}.${body}`).digest("hex");
  equal(signature, `t=${time},v1=${expected}`, `the webhook signature of ${slug}`);
  match(body, /subscriber\.deleted/);
  ok(body.includes(gone(slug)), `the webhook of ${slug} names the reader`);
}

/** Whoever wiped themselves joins no list when an app adds them again. Then they are deleted. */
async function staysGone(server: Server, project: Filled, hooks: Hooks) {
  const { host, slug, list } = project;
  const owner = token(project.tokens.owner);
  const { id } = await call<{ id: number }>(server, host, owner, "POST", "/api/subscribers", {
    email: gone(slug),
    external_id: `app-${gone(slug)}`,
    name: "Back",
    status: "enabled",
    lists: [list],
    preconfirm_subscriptions: true,
  });
  const path = `/api/subscribers/${id}`;
  const back = await call<{ lists: Array<unknown> }>(server, host, owner, "GET", path);
  deepStrictEqual(back.lists, [], `lists of a reader of ${slug} who had wiped themselves`);
  const from = hooks.got.length;
  await call(server, host, owner, "DELETE", path);
  await deletionReported(hooks, from, slug, project.secret);
}

/** SES reports the receipt as delivered, so the deliverability log has a message. */
async function delivered(server: Server, sink: Sink, slug: string) {
  const { data, to, from } = mailOf(sink, `Receipt ${slug}`);
  const { messageId } = await parseMail(data);
  const now = new Date();
  const event = {
    eventType: "Delivery",
    mail: {
      timestamp: now.toISOString(),
      source: from,
      messageId: `ses-${slug}`,
      destination: to,
      headersTruncated: false,
      headers: [{ name: "Message-ID", value: messageId }],
      commonHeaders: { messageId, subject: `Receipt ${slug}`, to },
    },
    delivery: { timestamp: now.toISOString(), recipients: to },
  };
  const notice = envelope({ clock: { now: () => now } }, { Message: JSON.stringify(event) });
  const response = await send(
    server,
    must(PROJECTS[0], "instance host").host,
    { "x-amz-sns-message-type": "Notification" },
    "POST",
    "/webhooks/service/ses",
    notice,
  );
  equal(response.status, 200, `SES event: ${await response.text()}`);
}

async function fill(
  server: Server,
  { slug, host }: (typeof PROJECTS)[number],
  admin: Admin,
  sink: Sink,
  names: Map<string, string>,
  hooks: Hooks,
): Promise<Filled> {
  const cookie = await logIn(server, host, admin.user, admin.password);
  const session = { cookie, "x-csrf-token": /csrf=([^;]+)/.exec(cookie)?.[1] ?? "" };
  const post = <T = { id: number; uuid: string }>(path: string, body: unknown) =>
    call<T>(server, host, session, "POST", path, body);
  const settings = await call<Record<string, unknown>>(
    server,
    host,
    session,
    "GET",
    "/api/settings",
  );
  await call(server, host, session, "PUT", "/api/settings", {
    ...settings,
    ...projectSettings(slug),
  });
  const list = await post("/api/lists", { name: "News", type: "public", optin: "single" });
  const other = await post("/api/lists", { name: "Staff", type: "private", optin: "single" });
  const emails = readers(slug);
  const subscribers: Array<number> = [];
  for (const email of [...emails, gone(slug)]) {
    const { id, uuid } = await post("/api/subscribers", {
      email,
      external_id: `app-${email}`,
      name: email.split("@")[0],
      status: "enabled",
      lists: [list.id],
      attribs: { plan: "free" },
      preconfirm_subscriptions: true,
    });
    subscribers.push(id);
    names.set(uuid, uuidOf(email));
  }
  const out = (index: number) => must(subscribers[index], "opted-out reader");
  await call(server, host, session, "PUT", "/api/subscribers/lists", {
    ids: [out(OPTED_OUT.unsubscribed)],
    action: "unsubscribe",
    target_list_ids: [list.id],
  });
  await call(server, host, session, "PUT", "/api/subscribers/blocklist", {
    ids: [out(OPTED_OUT.blocklisted)],
  });
  await post("/webhooks/bounce", {
    email: emails[OPTED_OUT.bounced],
    type: "hard",
    source: "api",
    meta: { reason: "no such user" },
  });
  await post("/api/webhooks", {
    url: `https://hooks.${slug}.example.org/events`,
    events: ["reputation.warning"],
    enabled: true,
  });
  const { secret } = await post<{ secret: string }>("/api/webhooks", {
    url: `${hooks.url}/${slug}`,
    events: ["subscriber.deleted"],
    enabled: true,
  });
  const file = await media(server, host, session);
  await post("/api/subscriber-events", {
    name: "visited",
    subscriber: { email: emails[0] },
    data: { page: "pricing" },
  });
  // The instance's own list, so one rule serves every project.
  await post("/api/address-rules", { value: "rule@example.net", action: "allow", note: "ours" });
  const role = async (name: keyof typeof GRANTS) =>
    (await post("/api/roles/users", { name, permissions: GRANTS[name] })).id;
  const ids = {
    owner: 1,
    reader: await role("reader"),
    mailer: await role("mailer"),
    scoped: await role("scoped"),
  };
  const lists = await post("/api/roles/lists", {
    name: "staff only",
    lists: [{ id: other.id, permissions: ["list:get"] }],
  });
  const account = async (user: User) => {
    const { password } = await post<{ password: string }>("/api/users", {
      username: `${user}-api`,
      type: "api",
      status: "enabled",
      user_role_id: ids[user],
      ...(user === "scoped" ? { list_role_id: lists.id } : {}),
    });
    return `Basic ${btoa(`${user}-api:${password}`)}`;
  };
  const tokens = {
    owner: await account("owner"),
    reader: await account("reader"),
    mailer: await account("mailer"),
    scoped: await account("scoped"),
  };
  await post("/api/users", {
    username: "reader",
    name: "Reader",
    email: `reader@${slug}.example.org`,
    type: "user",
    status: "enabled",
    password_login: true,
    password: admin.password,
    user_role_id: ids.reader,
  });
  const template = async (name: string) =>
    (
      await post("/api/templates", {
        name,
        type: "tx",
        subject: name,
        body: `<p>Text of ${name}</p>`,
      })
    ).id;
  const receipt = await template(`Receipt ${slug}`);
  const campaign = async (name: string, at?: string) => {
    const { id, uuid } = await post("/api/campaigns", {
      ...content(name, slug, list.id, file),
      archive: true,
      ...(at ? { send_at: at } : {}),
    });
    names.set(uuid, uuidOf(`${name} ${slug}`));
    return id;
  };
  const change = (id: number, next: string) =>
    call(server, host, session, "PUT", `/api/campaigns/${id}/status`, { status: next });
  const finished = await campaign("Finished");
  await change(finished, "running");
  const scheduled = await campaign("Scheduled", new Date(Date.now() + 86_400_000).toISOString());
  await change(scheduled, "scheduled");
  const key = `order-${slug}`;
  const answer = await call(server, host, token(tokens.mailer), "POST", "/api/tx", {
    subscriber_email: emails[0],
    template_id: receipt,
    idempotency_key: key,
  });
  await reached(sink, `Finished ${slug}`, audience(slug).length + 1);
  await reached(sink, `Receipt ${slug}`, 1);
  await reads(server, host, sink, slug, names);
  await delivered(server, sink, slug);
  const from = hooks.got.length;
  await wipes(server, host, sink, slug);
  await deletionReported(hooks, from, slug, secret);
  const sequence = await post("/api/sequences", {
    name: "Welcome",
    status: "active",
    reentry: "never",
    trigger: { event: "signed_up" },
    steps: [
      { wait: "PT0S", kind: "transactional", template_id: await template(`First ${slug}`) },
      {
        wait: `PT${SECOND_STEP_SECONDS}S`,
        kind: "transactional",
        template_id: await template(`Second ${slug}`),
      },
    ],
  });
  return {
    slug,
    host,
    tokens,
    session: await logIn(server, host, "reader", admin.password),
    list: list.id,
    staff: other.id,
    scoped: (await post("/api/campaigns", content("Staff", slug, other.id, file))).id,
    template: receipt,
    draft: await campaign("Draft"),
    finished,
    scheduled,
    paced: await campaign("Paced"),
    sequence: sequence.id,
    enrolled: must(subscribers[1], "second reader"),
    key,
    receipt: answer,
    media: file,
    secret,
    known: {
      from: day(-1),
      to: day(1),
      email: must(emails[0], "first reader"),
      externalId: `app-${emails[0]}`,
    },
  };
}

const start = (server: Server, project: Filled, id: number) =>
  call(server, project.host, token(project.tokens.owner), "PUT", `/api/campaigns/${id}/status`, {
    status: "running",
  });
/** Scheduled now, due once the next release has taken over. */
async function schedule(server: Server, project: Filled, names: Map<string, string>) {
  const { host, slug, list, media: file } = project;
  const owner = token(project.tokens.owner);
  const { id, uuid } = await call<{ id: number; uuid: string }>(
    server,
    host,
    owner,
    "POST",
    "/api/campaigns",
    {
      ...content("Due", slug, list, file),
      archive: true,
      send_at: new Date(Date.now() + DUE_MS).toISOString(),
    },
  );
  names.set(uuid, uuidOf(`Due ${slug}`));
  await call(server, host, owner, "PUT", `/api/campaigns/${id}/status`, { status: "scheduled" });
  return id;
}
const enroll = (server: Server, project: Filled) =>
  call(server, project.host, token(project.tokens.owner), "POST", "/api/enrollments", {
    sequence_id: project.sequence,
    subscriber_id: project.enrolled,
  });
const receipt = (project: Filled, key: string, reader = 0) =>
  [
    project.host,
    token(project.tokens.mailer),
    "POST",
    "/api/tx",
    {
      subscriber_email: readers(project.slug)[reader],
      template_id: project.template,
      idempotency_key: key,
    },
  ] as const;

/** Every credential opens what its role allows, and nothing else. */
async function permissions(server: Server, project: Filled) {
  const { host, tokens } = project;
  const get = (user: User, path: string) => status(server, host, token(tokens[user]), "GET", path);
  deepStrictEqual(
    {
      readerSubscribers: (
        await call<{ total: number }>(server, host, token(tokens.reader), "GET", "/api/subscribers")
      ).total,
      readerLists: await get("reader", "/api/lists"),
      readerSession: await status(
        server,
        host,
        { cookie: project.session },
        "GET",
        "/api/subscribers",
      ),
      readerCampaigns: await get("reader", "/api/campaigns"),
      readerWrites: await status(server, host, token(tokens.reader), "POST", "/api/lists", {
        name: "No",
        type: "private",
        optin: "single",
      }),
      mailer: await get("mailer", "/api/subscribers"),
      scopedOwn: await get("scoped", `/api/campaigns/${project.scoped}`),
      scopedOther: await get("scoped", `/api/campaigns/${project.draft}`),
      wrong: await status(
        server,
        host,
        token(`Basic ${btoa("owner-api:wrong")}`),
        "GET",
        "/api/lists",
      ),
      foreign: await status(
        server,
        must(
          PROJECTS.find((other) => other.slug !== project.slug),
          "another project",
        ).host,
        token(tokens.owner),
        "GET",
        "/api/lists",
      ),
    },
    {
      readerSubscribers: READERS,
      readerLists: 200,
      readerSession: 200,
      readerCampaigns: 403,
      readerWrites: 403,
      mailer: 403,
      scopedOwn: 200,
      scopedOther: 403,
      wrong: 403,
      foreign: 403,
    },
    `permissions in ${project.slug}`,
  );
}

/** Off until someone configures it, also for a Super Admin. */
async function inboxIsOff(server: Server, admin: Admin, projects: Array<Filled>) {
  const instance = await instanceClient(`http://127.0.0.1:${server.port}`, admin);
  equal((await instance.read())["inbox.enabled"], false, "inbox.enabled");
  for (const project of projects) {
    const owner = token(project.tokens.owner);
    equal(await status(server, project.host, owner, "GET", "/api/inbox/mailboxes"), 404, "inbox");
  }
}

/** Every project and its custom styles. */
async function instanceProjects(server: Server, admin: Admin) {
  const instance = await instanceClient(`http://127.0.0.1:${server.port}`, admin);
  const read = async (path: string) => {
    const response = await instance.call(path);
    equal(response.status, 200, path);
    return asBody<unknown>(await response.json());
  };
  const answers = [await read("/api/instance/projects")];
  for (const { slug } of PROJECTS) {
    answers.push(await read(`/api/instance/projects/${slug}/appearance`));
  }
  return answers;
}

export async function checkUpgrade({ previous, current, directory: parent, log }: UpgradeCheck) {
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "upgrade-"));
  const dataDir = join(directory, "data");
  const restored = join(directory, "restored");
  const backup = join(directory, "backup");
  await mkdir(dataDir, { recursive: true });
  const admin = { user: "upgrade-admin", password: crypto.randomUUID() };
  const sink = await startSink();
  /** Serves the certificate the SES events are signed with; nothing else is reachable through it. */
  const sns = await startSnsTunnel();
  const names = new Map<string, string>();
  const hooks = hookReceiver();
  let server: Server | undefined;
  try {
    server = await serve(previous, dataDir, admin, sns.environment);
    const old = await instanceClient(`http://127.0.0.1:${server.port}`, admin);
    await old.useSink(sink.port, { username: "", password: "", email_headers: [] });
    await old.update((current) => ({
      ...current,
      ...INSTANCE_SETTINGS,
      "messaging.max_send_rate": 0,
    }));
    const projects: Array<Filled> = [];
    for (const place of PROJECTS) {
      if (place.slug !== "main") {
        const { slug, host: hostname } = place;
        const made = await old.call("/api/instance/projects", "POST", {
          name: slug,
          slug,
          hostname,
        });
        equal(made.status, 200, `project ${slug}: ${await made.text()}`);
      }
      const css = await old.call(`/api/instance/projects/${place.slug}/appearance`, "PUT", {
        custom_css: "body { color: navy; }",
      });
      equal(css.status, 200, `appearance: ${await css.text()}`);
      projects.push(await fill(server, place, admin, sink, names, hooks));
    }
    const main = must(projects[0], "main project");
    for (const project of projects) {
      await finishes(server, sink, project, project.finished);
      await permissions(server, project);
    }
    await old.put("messaging.max_send_rate", RATE);
    await start(server, main, main.paced);
    await reached(sink, "Paced main", 3);
    for (const project of projects) {
      await enroll(server, project);
    }
    for (const { slug } of projects) {
      await reached(sink, `First ${slug}`, 1);
    }
    const due = new Map<Filled, number>();
    for (const project of projects) {
      due.set(project, await schedule(server, project, names));
    }
    await server.stop();
    server = undefined;
    const before = sink.messages.length;
    const pacedBefore = got(sink, "Paced main");
    ok(pacedBefore.length < audience("main").length, "the campaign ended before the upgrade");
    deepStrictEqual(
      pacedBefore,
      audience("main").filter((email) => pacedBefore.includes(email)),
      "readers of the campaign before the upgrade",
    );
    const rest = audience("main").filter((email) => !pacedBefore.includes(email));
    /** One mail to each of `to` in every project. */
    const each = (name: string, to = audience) =>
      projects.flatMap(({ slug }) => to(slug).map((email) => line(slug, email, name)));
    const only = (reader: number) => (slug: string) => readers(slug).slice(reader, reader + 1);
    const paced = (to: Array<string>) => to.map((email) => line("main", email, "Paced"));
    deepStrictEqual(
      await mails(sink, 0, names),
      [
        ...each("Finished"),
        ...each("Finished", (slug) => [gone(slug)]),
        ...each("Receipt", only(0)),
        ...each("First", only(1)),
        ...paced(pacedBefore),
      ].sort(),
      "mails of the previous release",
    );
    log(
      `previous release: 3 projects, stopped after ${pacedBefore.length} of ${audience("main").length} mails`,
    );

    equal((await command(previous, ["backup", "--data-dir", dataDir, "--output", backup])).code, 0);
    // A restored backup is held, so two copies of it stand still: one answers as the previous
    // release, the other as the new one, however long either takes.
    const reference = join(directory, "reference");
    await cp(backup, reference, { recursive: true, preserveTimestamps: true });
    server = await serve(previous, reference);
    const port = server;
    const paths = await readPaths((path) =>
      send(port, main.host, token(main.tokens.owner), "GET", path),
    );
    const stored = new Map<string, Snapshot>();
    for (const project of projects) {
      const all = await answers(server, project, paths);
      stored.set(project.slug, all);
    }
    const settings = await (await instanceClient(`http://127.0.0.1:${server.port}`, admin)).read();
    for (const [key, value] of Object.entries(INSTANCE_SETTINGS)) {
      if (key !== "bounce.postmark") {
        deepStrictEqual(settings[key], value, `the previous release's ${key}`);
      }
    }
    const registry = await instanceProjects(server, admin);
    await server.stop();
    server = undefined;
    /** `moving`: this install sends meanwhile, so what counts or lists mail is left out. */
    const kept = async (now: Server, moving = false) => {
      for (const project of projects) {
        const before = must(stored.get(project.slug), "snapshot");
        sameSnapshot(
          moving ? standingStill(before) : before,
          await answers(now, project, moving ? paths.filter(([path]) => !MOVES.test(path)) : paths),
          ALLOWED,
          project.slug,
        );
      }
      const instance = await instanceClient(`http://127.0.0.1:${now.port}`, admin);
      sameInstanceSettings(settings, await instance.read(), ALLOWED);
      const count = (value: unknown): unknown =>
        moving
          ? JSON.parse(JSON.stringify(value), (key, item: unknown) =>
              MAIL_COUNTS.has(key) ? undefined : item,
            )
          : value;
      deepStrictEqual(count(await instanceProjects(now, admin)), count(registry), "projects");
    };

    server = await serve(current, dataDir);
    for (const project of projects) {
      await permissions(server, project);
      await logIn(server, project.host, "reader", admin.password);
    }
    await inboxIsOff(server, admin, projects);
    const instance = await instanceClient(`http://127.0.0.1:${server.port}`, admin);
    equal((await instance.read())["messaging.max_send_rate"], RATE, "send rate");
    await kept(server, true);
    await instance.put("messaging.max_send_rate", 0);
    await finishes(server, sink, main, main.paced);
    for (const project of projects) {
      await staysGone(server, project, hooks);
      await finishes(server, sink, project, must(due.get(project), "due campaign"));
      const { slug, host } = project;
      const owner = token(project.tokens.owner);
      const fresh = await call<{ id: number; uuid: string }>(
        server,
        host,
        owner,
        "POST",
        "/api/campaigns",
        content("Fresh", slug, project.list, project.media),
      );
      names.set(fresh.uuid, uuidOf(`Fresh ${slug}`));
      for (const id of [project.draft, fresh.id]) {
        await start(server, project, id);
        await finishes(server, sink, project, id);
      }
      deepStrictEqual(
        await call(server, ...receipt(project, project.key)),
        project.receipt,
        "the answer to a repeated send",
      );
      notDeepStrictEqual(
        await call(server, ...receipt(project, `new-${slug}`, 2)),
        project.receipt,
        "the answer to a new send",
      );
      await reached(sink, `Second ${slug}`, 1);
      equal(await campaignStatus(server, project, project.scheduled), "scheduled");
    }
    await Bun.sleep(QUIET_MS);
    await server.stop();
    server = undefined;
    deepStrictEqual(
      await mails(sink, before, names),
      [
        ...paced(rest),
        ...each("Due"),
        ...each("Draft"),
        ...each("Fresh"),
        ...each("Receipt", only(2)),
        ...each("Second", only(1)),
      ].sort(),
      "mails after the upgrade",
    );
    log(`upgraded: data, users and tokens kept, ${sink.messages.length - before} mails, inbox off`);

    const verified = await command(current, ["backup", "--verify", backup]);
    equal(verified.code, 0, "verify");
    match(verified.stdout, /^Integrity: ok/m);
    await cp(backup, restored, { recursive: true, preserveTimestamps: true });
    const held = sink.messages.length;
    server = await serve(current, restored);
    for (const project of projects) {
      const health = await send(server, project.host, {}, "GET", "/health");
      ok(health.headers.get(HOLD), `${project.slug} is not held`);
      await permissions(server, project);
      equal(await status(server, ...receipt(project, "held")), 503, "a send while held");
    }
    // Before the comparison, which would only name an extra send.
    await Bun.sleep(QUIET_MS);
    deepStrictEqual(await mails(sink, held, names), [], "a held restore sent mail");
    await kept(server);
    await inboxIsOff(server, admin, projects);
    await server.stop();
    server = undefined;
    deepStrictEqual(await mails(sink, held, names), [], "a held restore sent mail");
    const release = (...args: Array<string>) =>
      command(current, [
        "backup",
        "--release-hold",
        "--consent-reconciled",
        "--data-dir",
        restored,
        ...args,
      ]);
    for (const { slug } of projects) {
      equal((await release("--project", slug)).code, 3, `release of ${slug}`);
    }
    equal((await release()).code, 0, "release of instance.db");
    server = await serve(current, restored);
    await (
      await instanceClient(`http://127.0.0.1:${server.port}`, admin)
    ).put("messaging.max_send_rate", 0);
    await finishes(server, sink, main, main.paced);
    for (const project of projects) {
      await staysGone(server, project, hooks);
      await finishes(server, sink, project, must(due.get(project), "due campaign"));
      await reached(sink, `Second ${project.slug}`, 1, held);
      deepStrictEqual(
        await call(server, ...receipt(project, project.key)),
        project.receipt,
        "the answer to a send repeated after the restore",
      );
    }
    await Bun.sleep(QUIET_MS);
    await server.stop();
    server = undefined;
    deepStrictEqual(
      await mails(sink, held, names),
      [...paced(rest), ...each("Due"), ...each("Second", only(1))].sort(),
      "mails after the release of the hold",
    );
    log(`backup: held until released, then ${sink.messages.length - held} mails left`);
    await rm(directory, { recursive: true, force: true });
  } finally {
    await server?.kill();
    await sink.close();
    await sns.close();
    await hooks.close();
  }
}

if (import.meta.main) {
  const [previous = "", current = "", directory = ""] = process.argv.slice(2);
  if (!previous || !current || !directory) {
    throw new Error("Usage: bun test/release/upgrade-check.ts <previous> <current> <directory>");
  }
  await checkUpgrade({ previous, current, directory, log: console.log });
}
