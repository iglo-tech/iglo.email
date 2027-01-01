// The release gate's upgrade check (docs/briefs/B100.md, `upgrade`): the previous release fills a data
// directory with three projects, two of them with an inbox, and stops in the middle of a campaign
// and of each sequence. The new executable takes the directory over, and also the backup the
// previous release wrote of it. The gate uses the latest published release as its starting point.
// Both executables run with only loopback, with a local SMTP sink, webhook receiver and stand-ins
// for S3, SNS, IMAP and push. The previous executable must have the inbox API (v2.6.0 or later).
//
// "Compared" means comparing API answers on a held backup, old release against new.
// upgrade-snapshot.ts reads the previous release's project GET operations except LIVE,
// normalizes volatile fields and checks the expected HTTP statuses. ALLOWED lists deliberate
// additions. On the live directory and after releasing the hold we compare again before using the
// inbox, excluding data that changes as sending resumes (standingStill, MAIL_COUNTS, instanceInbox).
// The SMTP check compares the recipients and normalized contents of non-inbox mail to the previous
// release's models. Inbox mail has separate envelope and subject checks. For the saved reply and
// forward we also check the delivered HTML, text, sender name and ordinary attachments.
// A setting left at its default can be reset undetected. In particular, the archive and wipe stay
// enabled, and only blog disables the unsubscribe header. The inbox uses a custom S3 prefix.
//
// What it covers, by the tables that hold it:
// - Compared: address_rules, bounces, campaigns, campaign_deliveries, campaign_lists,
//   campaign_views, enrollments, events, link_clicks, lists, media, projects, roles, sends,
//   sequences, sequence_steps, ses_events, ses_messages, settings, subscriber_lists, subscribers,
//   templates, users, webhooks, webhook_deliveries, and the dashboard's and lists' counts. A row of
//   each status and kind in the schema's CHECK ... IN lists must be stored somewhere in the backup
//   or accounted for in UNSTORED (upgrade-states.ts).
// - Compared and used: campaign_media and the files (the bytes over HTTP, and in the campaign
//   mails), links (in the mails), sessions and API tokens, a disabled user and token, a second
//   factor, hostnames, admin_account, webhook secrets (a signed delivery), a switched-off webhook,
//   suppressions and suppression_keys (someone who wiped themselves is created again and joins no
//   list), the idempotency keys of sends, a queued send, campaigns due after the takeover, paused
//   and cancelled ones (no more mail), and links from the previous release's mail:
//   view pixel and tracked link (counted, for a campaign, a sequence and a transactional mail),
//   view in browser, archive, unsubscribe, opt-in confirmation.
// - The inbox (upgrade-inbox.ts), compared and used: inbox_mailboxes with aliases and a catch-all,
//   inbox_threads in every folder and view and one merged into another, inbox_messages with their
//   documents, drafts, inbox_contacts and searches including draft text. Draft sources return 404
//   and virus-blocked sources and attachments return 403. Only downloadable bytes are hashed. Also
//   inbox_import_jobs, inbox_intake, inbox_repair_report, push_vapid_key, push_subscriptions and
//   push_outbox, and the settings with the S3 secret (it signs requests that the stand-in verifies).
//   After the takeover mail that S3 refused or lost arrives, undelivered mail gets a mailbox, an
//   answer finds its old conversation (inbox_refs), old drafts go out with their files, an old mail
//   bounces, known and deleted mail does not come back, an import finds only what is new, and queued
//   notifications arrive once with the thread URLs the previous release queued.
// - The inbox switch is one for the whole instance. So the third project has no mailbox and stays
//   empty (empty collections, 404 for unknown UUIDs). A copy with the inbox switched off returns
//   404 on the tested inbox routes and matches the held backup after re-enabling it.
// - The held backup, as docs/design/16-inbox.md has it (sections 4.3, 6 and 8): reading works, a
//   notice, a retry, a repair, the connection check, a test notification and an answer are 503, the
//   draft stays, and the stand-ins see no requests, including ones they would reject. After the
//   release it goes on as above.
// - Not covered: secrets the API only masks (SMTP, media S3 and bounce passwords), source_stream_*
//   (needs an external database), disposable_* (downloaded lists), test_sends, ses_alerts,
//   bounce_receipts (repeated SES notices), admin_sessions, the instance admin's second factor,
//   hostnames a project had before, S3 uploads, the public subscription form, the preferences and
//   export pages, rendered admin pages, a crash during the takeover. Of the inbox: the id SES gives
//   in its SMTP reply (only a real SES host is read for it; the ids come from SES's notices),
//   inbox_retired_addresses (needs a deleted project), inbox_sweep_failure and a failed repair,
//   encrypted originals, and the app in a browser.
import {
  deepStrictEqual,
  equal,
  match,
  notDeepStrictEqual,
  notEqual,
  ok,
} from "node:assert/strict";
import { createHmac } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import PostalMime from "postal-mime";
import { fileSha256 } from "@/projects/generation";
import { must } from "@/invariant";
import { envelope } from "@/test/bounces/ses-fixture";
import { totp } from "@/test/e2e/totp";
import { endsWithParent } from "@/test/ends-with-parent";
import { isLoopbackOnly, loopbackOnly } from "@/test/loopback-only";
import { asBody } from "@/test/read-body";
import { defaults } from "@/settings/defaults";
import { readyOnPortZero, stopChild } from "@/test/serve-port";
import { instanceClient } from "@/test/settings/instance-client";
import type { InstanceClient } from "@/test/settings/instance-client";
import {
  attention,
  fillInbox,
  heldInbox,
  inboxIsOff,
  inboxMail,
  instanceInbox,
  isInboxSender,
  leaveInbox,
  openInbox,
  queuedPushes,
  sentAfter,
  sentBefore,
  startInbox,
  useInbox,
  WITH_INBOX,
  WORD,
} from "@/test/release/upgrade-inbox";
import type { FilledInbox, Inbox } from "@/test/release/upgrade-inbox";
import { startOutside } from "@/test/release/upgrade-outside";
import {
  parse,
  readPaths,
  sameInstanceSettings,
  sameSnapshot,
  snapshot,
} from "@/test/release/upgrade-snapshot";
import type { Allowed, Known, Snapshot } from "@/test/release/upgrade-snapshot";
import {
  addContent,
  addPeople,
  addSequences,
  everyStateStored,
  mailServers,
  otherThan,
  PEOPLE,
  person,
  switchOff,
} from "@/test/release/upgrade-states";
import type { Person, Request } from "@/test/release/upgrade-states";
import { startSink } from "@/test/tx/sink";
import { untilState } from "@/test/wait";

const PROJECTS = [
  { slug: "main", host: "127.0.0.1" },
  { slug: "shop", host: "shop.example.com" },
  { slug: "blog", host: "blog.example.com" },
] as const;
/** A second name of a project other than the main one. */
const extraHost = (host: string) => `mail.${host}`;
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
type User = (typeof USERS)[number] | "disabled";

const SEEDED_DOMAINS = new Map([
  ["PayPal", ["paypal.com"]],
  ["Microsoft", ["microsoft.com", "microsoftonline.com"]],
]);
/** Everything a release may change in an existing install. Extend it with the release that does. */
const ALLOWED: Allowed = {
  superAdmin: [],
  settings: {
    "inbox.owner_senders": [],
    "inbox.filter.rules": {},
    "inbox.filter.brands": defaults["inbox.filter.brands"],
    "inbox.filter.volume_address_24h": defaults["inbox.filter.volume_address_24h"],
    "inbox.filter.volume_domain_24h": defaults["inbox.filter.volume_domain_24h"],
  },
  // v2.14.0 completes the domains of brands still as v2.13.0 seeded them.
  migrated: {
    "inbox.filter.brands": {
      from: defaults["inbox.filter.brands"].map((brand) => ({
        ...brand,
        domains: SEEDED_DOMAINS.get(brand.name) ?? brand.domains,
      })),
      to: defaults["inbox.filter.brands"],
    },
  },
  message: { filter_hits: [], has_dangerous_attachment: false },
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
  "ses.warning_complaint_rate": 0.07,
  "ses.events_stale_hours": 12,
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
/** Of the project settings below, those the check itself needs at their default. */
const USED = new Set([
  "app.enable_public_archive",
  "privacy.allow_wipe",
  "privacy.unsubscribe_header",
]);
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
  adminPath: "/admin" | "/_/admin";
  readonly port: number;
  /** Stops it in order; it must exit 0 and have written just these lines to stderr. */
  stop(expected?: ReadonlyArray<string>): Promise<void>;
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
  readonly paused: number;
  readonly cancelled: number;
  readonly sequence: number;
  /** The second reader, who is in the sequence. */
  readonly enrolled: number;
  readonly key: string;
  /** What the first call with `key` answered. */
  readonly receipt: unknown;
  readonly media: number;
  /** Signs what the webhook receiver gets. */
  readonly secret: string;
  /** Of the user who logs in with a second factor. */
  readonly factor: string;
  /** The double opt-in list. */
  readonly club: number;
  /** The people whose mail servers fail, and the webhook that was switched off. */
  readonly refused: number;
  readonly lost: number;
  readonly down: number;
  readonly known: Known;
}

async function serve(
  executable: string,
  dataDir: string,
  environment: Record<string, string>,
  admin?: Admin,
): Promise<Server> {
  const command = [executable, "serve", "--port", "0", "--root-url", "http://127.0.0.1"];
  const child = Bun.spawn(endsWithParent(...command), {
    cwd: dataDir,
    env: {
      PATH: "",
      TMPDIR: tmpdir(),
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
    adminPath: "/_/admin",
    async stop(expected = []) {
      const code = await stopChild(child, "SIGTERM", 20_000);
      const stderr = await new Response(child.stderr).text();
      deepStrictEqual(
        { code, stderr: stderr.split("\n").filter(Boolean).sort() },
        { code: 0, stderr: [...expected].sort() },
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
  const child = Bun.spawn(endsWithParent(executable, ...args), {
    env: { PATH: "", TMPDIR: tmpdir() },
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

function submit(
  server: Server,
  host: string,
  path: string,
  fields: Record<string, string>,
  cookie = "",
) {
  return fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { host, "content-type": "application/x-www-form-urlencoded", cookie },
    body: new URLSearchParams(fields).toString(),
  });
}

/** Opens a login page and sends its form with `fields` and what the page itself holds. */
async function form(server: Server, host: string, path: string, fields: Record<string, string>) {
  const page = await send(server, host, {}, "GET", path);
  const html = await page.text();
  const own = (name: string) =>
    new RegExp(`name="${name}"\\s+value="([^"]+)"`).exec(html)?.[1] ?? "";
  const cookie = page.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  const { pathname } = new URL(path, "http://127.0.0.1");
  return submit(
    server,
    host,
    pathname,
    { nonce: own("nonce"), token: own("token"), next: server.adminPath, ...fields },
    cookie,
  );
}

/** With `factor`, the secret of a second one, which the login must ask for. */
async function logIn(
  server: Server,
  host: string,
  user: string,
  password: string,
  factor?: string,
) {
  let login = await form(server, host, `${server.adminPath}/login`, { username: user, password });
  equal(login.status, 302, `login of ${user} on ${host}`);
  if (factor) {
    const next = login.headers.get("location") ?? "";
    ok(
      next.startsWith(`${server.adminPath}/login/twofa?`),
      `the second factor of ${user} on ${host}`,
    );
    login = await form(server, host, next, { totp_code: totp(factor) });
    equal(login.status, 302, `the second factor of ${user} on ${host}`);
  }
  return login.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

/**
 * What an install that sends changes by itself, by operation: the running and the due campaign, the
 * sequence's second step and the queued send. The held copy compares all of it.
 */
const MOVES = [
  "/api/subscribers/{id}/enrollments",
  "/api/subscribers/{id}/sends",
  "/api/sends",
  "/api/sends/analytics",
  "/api/sends/{id}",
  "/api/sequences",
  "/api/sequences/counts",
  "/api/sequences/{id}",
  "/api/enrollments",
  "/api/enrollments/{id}",
  "/api/enrollments/{id}/timeline",
  "/api/campaigns",
  "/api/campaigns/running/stats",
  "/api/campaigns/{id}",
  "/api/dashboard/counts",
  "/api/dashboard/campaigns",
].map((path) => new RegExp(`^${path.replaceAll(/\{\w+\}/g, "[^/?]+")}(?:\\?|$)`));
/** Campaigns that neither run nor come due stand still, though others in the list do not. */
const moves = (path: string, { draft, finished, scheduled, paused, cancelled, scoped }: Filled) =>
  MOVES.some((operation) => operation.test(path)) &&
  ![draft, finished, scheduled, paused, cancelled, scoped].some(
    (id) => path === `/api/campaigns/${id}`,
  );
const MAIL_COUNTS = new Set(["sent_24h", "running_campaigns", "queued_marketing"]);
const rows = (answer: Snapshot[string]) =>
  asBody<{ data: { total: number; results: Array<Record<string, unknown>> } }>(answer).data;
/** This and the switched-off webhook's deliveries change in one row only. */
const ARCHIVE = /^\/api\/public\/archive\?/;
/** What such an install must answer as before: all but MOVES, and those two without that row. */
function standingStill(all: Snapshot, project: Filled): Snapshot {
  const { slug, down } = project;
  return Object.fromEntries(
    Object.entries(all)
      .filter(([path]) => !moves(path, project))
      .map(([path, answer]) => {
        if (ARCHIVE.test(path)) {
          // The campaign that comes due joins the archive when it starts.
          const { total, ...data } = rows(answer);
          const results = data.results.filter((row) => row.subject !== `Due ${slug}`);
          const due = Math.min(1, data.results.length - results.length);
          return [path, parse(JSON.stringify({ ...data, results, total: total - due }))];
        }
        if (path.startsWith(`/api/webhooks/${down}/deliveries?`)) {
          // The delivery that waits for the switched-off webhook is put off by an hour each time.
          const { results, ...data } = rows(answer);
          const left = results.map((row) =>
            row.status === "queued"
              ? { ...row, next_attempt_at: "", last_error: "", updated_at: "" }
              : row,
          );
          return [path, parse(JSON.stringify({ ...data, results: left }))];
        }
        return [path, answer];
      }),
  );
}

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
const parseMail = (data: string) => PostalMime.parse(data);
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
  Paused: "Finished",
  Cancelled: "Finished",
  Others: "Finished",
  Optin: "Optin",
  Offer: "Offer",
  Receipt: "Receipt",
  First: "First",
  Second: "First",
};
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

/** What a uuid in a mail stands for. Never the bare address or title: those may stand there too. */
export const uuidOf = (what: string) => `uuid of ${what}`;

/**
 * A whole mail, decoded: envelope sender, headers in order, every part. Only what must differ
 * between two mails of a kind is replaced: the title, the reader's address, the date, the part
 * boundary, and each uuid by what it names, so another reader's link shows, and so does an address
 * where a uuid belongs. `names` holds that for the uuids; the only other one is the mail's own, which
 * is in its Message-ID.
 */
export async function whole(
  message: Pick<Sink["messages"][number], "from" | "to" | "data">,
  names: ReadonlyMap<string, string>,
) {
  const { headers, text, html, attachments, messageId = "" } = await parseMail(message.data);
  const own = new Set(messageId.match(UUID)?.filter((uuid) => !names.has(uuid)));
  return JSON.stringify(
    {
      from: message.from,
      headers: headers.map(({ key, value }) => [
        key,
        key === "date" ? "<date>" : value.replace(/boundary="[^"]+"/, "boundary"),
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
    .replaceAll(UUID, (uuid) => names.get(uuid) ?? (own.has(uuid) ? "<own uuid>" : uuid))
    .replaceAll(subject(message.data), "<title>")
    .replaceAll(message.to.join(), "<reader>");
}

/** Non-inbox mail since `from`, one line per copy. Each must look like its model. */
async function mails(sink: Sink, from: number, names: ReadonlyMap<string, string>) {
  const lines: Array<string> = [];
  for (const message of sink.messages.slice(from).filter((mail) => !isInboxSender(mail.from))) {
    const title = subject(message.data);
    const [kind = "", slug] = title.split(" ");
    const model = sink.messages.find(({ data }) => subject(data) === `${MODELS[kind]} ${slug}`);
    const text = await whole(message, names);
    ok(
      text.includes(kind === "Optin" ? "/subscription/optin/" : "Text of <title>"),
      `the text of "${title}"`,
    );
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
  body: `<p>Text of ${name} ${slug} <a href="{{ "https://www.example.org/${slug}" | track_link }}">more</a> <a href="{{ message_url }}">view</a> <a href="{{ archive_url }}">archive</a> {{ track_view }}</p>`,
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

/** Unsubscribes from an old mail after the upgrade. */
const LEAVES = 7;
const stayed = (slug: string) =>
  audience(slug).filter((email) => email !== must(readers(slug)[LEAVES], "leaving reader"));

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const mailOf = (sink: Sink, title: string, to?: string) =>
  must(
    sink.messages.find(
      (message) => subject(message.data) === title && (!to || message.to.includes(to)),
    ),
    title,
  );
/** The path of the first link in a mail that `pattern` finds, as a reader's browser opens it. */
async function linkIn(message: Sink["messages"][number], pattern: RegExp) {
  const { html = "" } = await parseMail(message.data);
  const links = Array.from(html.matchAll(/(?:href|src)="([^"]+)"/g), ([, link = ""]) =>
    link.replaceAll("&amp;", "&"),
  );
  const { pathname, search } = new URL(
    must(
      links.find((link) => pattern.test(new URL(link).pathname)),
      `${pattern} in "${subject(message.data)}"`,
    ),
  );
  return pathname + search;
}

interface Totals {
  readonly views: number;
  readonly clicks: number;
}
/**
 * The links of mails the previous release delivered, opened as their readers do: each must work and
 * have its effect. The opt-in is confirmed, and `LEAVES` leaves the list.
 */
async function opensOldMail(server: Server, sink: Sink, project: Filled) {
  const { host, slug } = project;
  const owner = token(project.tokens.owner);
  const open = async (link: string, expected = 200) => {
    const response = await send(server, host, {}, "GET", link);
    equal(response.status, expected, `${slug}: the old link ${link}`);
    return response;
  };
  const read = <T>(path: string) => call<T>(server, host, owner, "GET", path);
  const subscriber = async (email: string) => {
    const { results } = await read<{
      results: Array<{
        id: number;
        email: string;
        lists: Array<{ id: number; subscription_status: string }>;
      }>;
    }>(`/api/subscribers?${new URLSearchParams({ search: email })}`);
    return must(
      results.find((row) => row.email === email),
      email,
    );
  };
  /** The views and clicks recorded for a mail: by its kind, by its reader, and on its SES message. */
  const recorded = async (title: string, email: string) => {
    const [kind] = title.split(" ");
    // Up to the next midnight as of now: a time further ahead would be wrong.
    const range = `from=${project.known.from}&to=${day(1)}`;
    const totals =
      kind === "Finished"
        ? await read<Totals>(`/api/campaigns/${project.finished}`)
        : (
            await read<Array<Totals & { sequence_name?: string; template_name?: string }>>(
              `/api/sends/analytics?${range}&group_by=${kind === "Offer" ? "step" : "template"}`,
            )
          ).find((row) => row.sequence_name === kind || row.template_name === title);
    // A campaign's own totals take no range, so its charts tell whether the time is right.
    const charts = kind === "Finished" ? ["views", "links"] : [];
    const charted = await Promise.all(
      charts.map(async (type) =>
        (
          await read<Array<{ count: number }>>(
            `/api/campaigns/analytics/${type}?${range}&id=${project.finished}`,
          )
        ).reduce((sum, row) => sum + row.count, 0),
      ),
    );
    const { id } = await subscriber(email);
    const activity = await read<{
      campaign_views: Array<{ view_count: number }>;
      link_clicks: Array<{ click_count: number }>;
    }>(`/api/subscribers/${id}/activity`);
    const { results: messages } = await read<{
      results: Array<{ recipient: string; subject: string; opens: number; clicks: number }>;
    }>(`/api/deliverability/messages?${range}&per_page=100`);
    const message = must(
      messages.find((row) => row.recipient === email && row.subject === title),
      `SES message of "${title}" to ${email}`,
    );
    return [
      must(totals, `the counts of "${title}"`).views,
      must(totals, `the counts of "${title}"`).clicks,
      activity.campaign_views.reduce((sum, row) => sum + row.view_count, 0),
      activity.link_clicks.reduce((sum, row) => sum + row.click_count, 0),
      message.opens,
      message.clicks,
      ...charted,
    ];
  };
  const membership = async (email: string, list: number) =>
    (await subscriber(email)).lists.find(({ id }) => id === list)?.subscription_status;
  const tracked = async (title: string, email: string) => {
    const mail = mailOf(sink, title, email);
    const before = await recorded(title, email);
    const pixel = await open(await linkIn(mail, /\/px\.png$/));
    equal(pixel.headers.get("content-type"), "image/png", `${slug}: the old view pixel`);
    const target = await open(await linkIn(mail, /^(?:\/m\/[^/]+)?\/link\//), 307);
    equal(target.headers.get("location"), `https://www.example.org/${slug}`, "the old link");
    deepStrictEqual(
      await recorded(title, email),
      before.map((count) => count + 1),
      `what the old pixel and link of "${title}" recorded: views and clicks in all, of the reader, of the SES message, in the charts of a campaign`,
    );
    return mail;
  };
  const leaves = async (mail: Sink["messages"][number], email: string, list: number) => {
    const link = await linkIn(mail, /^\/subscription\/|\/unsubscribe\//);
    equal(await membership(email, list), "confirmed", `${email} before they leave`);
    await open(link);
    equal((await submit(server, host, link, {})).status, 200, `${slug}: unsubscribing by ${link}`);
    equal(await membership(email, list), "unsubscribed", `${email} after the old link`);
  };

  const reader = must(readers(slug)[LEAVES], "leaving reader");
  const mail = await tracked(`Finished ${slug}`, reader);
  const text = `Text of Finished ${slug}`;
  const view = await linkIn(mail, /^\/campaign\/[^/]+\/[^/]+$/);
  ok((await (await open(view)).text()).includes(text), "the old mail in the browser");
  const archive = await (await open(await linkIn(mail, /^\/archive$/))).text();
  ok(archive.includes(`Finished ${slug}`), "the archive an old mail links to");
  const [, campaign] = view.slice(1).split("/");
  ok((await (await open(`/archive/${campaign}`)).text()).includes(text), "an archived campaign");
  await leaves(mail, reader, project.list);

  await tracked(`Receipt ${slug}`, must(readers(slug)[0], "first reader"));

  const offer = await tracked(`Offer ${slug}`, person(slug, "staffer"));
  await leaves(offer, person(slug, "staffer"), project.staff);

  const joins = person(slug, "joins");
  const optin = await linkIn(mailOf(sink, `Optin ${slug}`, joins), /^\/subscription\/optin\//);
  equal(await membership(joins, project.club), "unconfirmed", "before the old opt-in link");
  await open(optin);
  const { pathname, searchParams } = new URL(optin, "http://127.0.0.1");
  const confirmed = await submit(server, host, pathname, {
    l: searchParams.get("l") ?? "",
    confirm: "true",
  });
  equal(confirmed.status, 200, `${slug}: confirming by ${optin}`);
  equal(await membership(joins, project.club), "confirmed", "after the old opt-in link");
}

/**
 * A reader of a finished campaign's mail opens it and follows its link, so analytics have rows. Not the
 * one who opens it after the upgrade: the chart of links counts a reader once.
 */
async function reads(
  server: Server,
  host: string,
  sink: Sink,
  slug: string,
  names: Map<string, string>,
) {
  const mail = mailOf(sink, `Finished ${slug}`, must(readers(slug)[0], "a reader"));
  const { html = "" } = await parseMail(mail.data);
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
/** The receiver of each project that answers with an error. */
const FAILS = "-down";
/** Receives the webhooks of every project, by its slug in the path. */
function hookReceiver() {
  const got: Array<Hook> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const slug = new URL(request.url).pathname.slice(1);
      got.push({
        slug,
        signature: request.headers.get("x-iglo-email-signature") ?? "",
        body: await request.text(),
      });
      return new Response("", { status: slug.endsWith(FAILS) ? 500 : 200 });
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
    // Constant, so that other webhooks do not extend the wait.
    progress: () => "",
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

const recipient = (address: string) => [{ emailAddress: address, status: "5.1.1" }];
/** What SES reports about one mail each, so that the deliverability log has every status. */
const sesReports = (slug: string): Array<[string, string, string, object]> => {
  const reader = (index: number) => must(readers(slug)[index], "reader");
  const finished = `Finished ${slug}`;
  const [bounces, complains] = [person(slug, "bounces"), person(slug, "complains")];
  return [
    ["Delivery", `Receipt ${slug}`, reader(0), { delivery: { recipients: [reader(0)] } }],
    ["Delivery", `Offer ${slug}`, person(slug, "staffer"), { delivery: {} }],
    // The mails `opensOldMail` opens.
    ["Delivery", finished, reader(LEAVES), { delivery: {} }],
    ["Send", finished, reader(10), { send: {} }],
    [
      "DeliveryDelay",
      finished,
      reader(11),
      { deliveryDelay: { delayType: "MailboxFull", delayedRecipients: recipient(reader(11)) } },
    ],
    ["Reject", finished, reader(12), { reject: { reason: "Bad content" } }],
    ["Rendering Failure", finished, reader(13), { failure: { errorMessage: "No value" } }],
    [
      "Bounce",
      finished,
      reader(14),
      { bounce: { bounceType: "Transient", bouncedRecipients: recipient(reader(14)) } },
    ],
    [
      "Bounce",
      `Others ${slug}`,
      bounces,
      { bounce: { bounceType: "Permanent", bouncedRecipients: recipient(bounces) } },
    ],
    [
      "Complaint",
      `Others ${slug}`,
      complains,
      { complaint: { complainedRecipients: recipient(complains) } },
    ],
  ];
};
async function reported(server: Server, sink: Sink, slug: string) {
  for (const [index, [eventType, title, address, detail]] of sesReports(slug).entries()) {
    const { data, to, from } = mailOf(sink, title, address);
    const { messageId } = await parseMail(data);
    const now = new Date();
    const event = {
      eventType,
      mail: {
        timestamp: now.toISOString(),
        source: from,
        messageId: `ses-${slug}-${index}`,
        destination: to,
        headersTruncated: false,
        headers: [{ name: "Message-ID", value: messageId }],
        commonHeaders: { messageId, subject: title, to },
      },
      ...detail,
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
    equal(response.status, 200, `SES event ${eventType}: ${await response.text()}`);
  }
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
  const wanted = projectSettings(slug);
  otherThan(settings, Object.fromEntries(Object.entries(wanted).filter(([key]) => !USED.has(key))));
  await call(server, host, session, "PUT", "/api/settings", { ...settings, ...wanted });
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
  const request: Request = (method, path, body) => call(server, host, session, method, path, body);
  const { others, club, people: added } = await addPeople(request, slug, other.id);
  for (const [who, { uuid }] of added) {
    names.set(uuid, uuidOf(person(slug, who)));
  }
  await addContent(request, other.id);
  const failing = { url: `${hooks.url}/${slug}${FAILS}`, events: ["subscriber.deleted"] };
  const down = await post("/api/webhooks", { ...failing, enabled: true });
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
    disabled: 1,
    reader: await role("reader"),
    mailer: await role("mailer"),
    scoped: await role("scoped"),
  };
  const lists = await post("/api/roles/lists", {
    name: "staff only",
    lists: [{ id: other.id, permissions: ["list:get"] }],
  });
  const account = async (user: User, enabled = true) => {
    const { password } = await post<{ password: string }>("/api/users", {
      username: `${user}-api`,
      type: "api",
      status: enabled ? "enabled" : "disabled",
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
    disabled: await account("disabled", false),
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
  // Disabled, and one with a second factor.
  await post("/api/users", {
    username: "former",
    name: "Former",
    email: `former@${slug}.example.org`,
    type: "user",
    status: "disabled",
    password_login: true,
    password: admin.password,
    user_role_id: ids.reader,
  });
  const guarded = await post("/api/users", {
    username: "guarded",
    name: "Guarded",
    email: `guarded@${slug}.example.org`,
    type: "user",
    status: "enabled",
    password_login: true,
    password: admin.password,
    user_role_id: ids.reader,
  });
  const own = await logIn(server, host, "guarded", admin.password);
  const guard = { cookie: own, "x-csrf-token": /csrf=([^;]+)/.exec(own)?.[1] ?? "" };
  const { secret: factor } = await call<{ secret: string }>(
    server,
    host,
    guard,
    "GET",
    `/api/users/${guarded.id}/twofa/totp`,
  );
  await call(server, host, guard, "PUT", `/api/users/${guarded.id}/twofa`, {
    secret: factor,
    code: totp(factor),
  });
  const template = async (name: string, body = "") =>
    (
      await post("/api/templates", {
        name,
        type: "tx",
        subject: name,
        body: `<p>Text of ${name}${body}</p>`,
      })
    ).id;
  const links = ` <a href="{{ "https://www.example.org/${slug}" | track_link }}">more</a> {{ track_view }}`;
  const receipt = await template(`Receipt ${slug}`, links);
  const campaign = async (name: string, rest: Record<string, unknown> = {}) => {
    const { id, uuid } = await post("/api/campaigns", {
      ...content(name, slug, list.id, file),
      archive: true,
      ...rest,
    });
    names.set(uuid, uuidOf(`${name} ${slug}`));
    return id;
  };
  const change = (id: number, next: string) =>
    call(server, host, session, "PUT", `/api/campaigns/${id}/status`, { status: next });
  const finished = await campaign("Finished");
  await change(finished, "running");
  const scheduled = await campaign("Scheduled", {
    send_at: new Date(Date.now() + 86_400_000).toISOString(),
  });
  await change(scheduled, "scheduled");
  await change(await campaign("Others", { lists: [others] }), "running");
  names.set(club.uuid, uuidOf(`the club of ${slug}`));
  await change(await campaign("Optin", { lists: [club.id], type: "optin" }), "running");
  const offer = await post("/api/sequences", {
    name: "Offer",
    status: "active",
    reentry: "never",
    trigger: { event: "asked" },
    list_id: other.id,
    steps: [
      {
        wait: "PT0S",
        kind: "marketing",
        cap_policy: "skip",
        template_id: await template(
          `Offer ${slug}`,
          ` <a href="{{ unsubscribe_url }}">leave</a>${links}`,
        ),
      },
    ],
  });
  await post("/api/enrollments", {
    sequence_id: offer.id,
    subscriber_id: must(added.get("staffer"), "staffer").id,
  });
  // Failed, unknown and skipped sends.
  for (const who of ["refused", "lost", "blocked"] as const) {
    await post("/api/tx", { subscriber_email: person(slug, who), template_id: receipt });
  }
  const key = `order-${slug}`;
  const answer = await call(server, host, token(tokens.mailer), "POST", "/api/tx", {
    subscriber_email: emails[0],
    template_id: receipt,
    idempotency_key: key,
  });
  await reached(sink, `Finished ${slug}`, audience(slug).length + 1);
  await reached(sink, `Receipt ${slug}`, 2);
  await reached(sink, `Others ${slug}`, OTHERS.length);
  await reached(sink, `Optin ${slug}`, UNCONFIRMED.length);
  await reached(sink, `Offer ${slug}`, 1);
  await reads(server, host, sink, slug, names);
  await reported(server, sink, slug);
  const from = hooks.got.length;
  await wipes(server, host, sink, slug);
  await deletionReported(hooks, from, slug, secret);
  await switchOff(request, down.id, failing);
  await addSequences(
    request,
    { template: receipt, list: list.id },
    [9, 10, 11, 12].map((index) => ({
      id: must(subscribers[index], "reader"),
      email: must(emails[index], "reader"),
    })),
  );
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
    paused: await campaign("Paused"),
    cancelled: await campaign("Cancelled"),
    sequence: sequence.id,
    enrolled: must(subscribers[1], "second reader"),
    key,
    receipt: answer,
    media: file,
    secret,
    factor,
    club: club.id,
    refused: must(added.get("refused"), "refused").id,
    lost: must(added.get("lost"), "lost").id,
    down: down.id,
    known: {
      from: day(-1),
      // The check goes on recording after this, also past midnight.
      to: day(30),
      email: must(emails[0], "first reader"),
      externalId: `app-${emails[0]}`,
      inbox: null,
    },
  };
}

const people =
  (...who: ReadonlyArray<Person>) =>
  (slug: string) =>
    who.map((name) => person(slug, name));
/** Who gets the Others campaign: `refused` and `blocked` do not. */
const OTHERS = ["lost", "disabled", "bounces", "complains"] as const;
/** Who gets the opt-in campaign. */
const UNCONFIRMED = ["joins", "waits"] as const;
const change = (server: Server, project: Filled, id: number, next: string) =>
  call(server, project.host, token(project.tokens.owner), "PUT", `/api/campaigns/${id}/status`, {
    status: next,
  });
const start = (server: Server, project: Filled, id: number) =>
  change(server, project, id, "running");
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
const receipt = (project: Filled, key: string, to = readers(project.slug)[0]) =>
  [
    project.host,
    token(project.tokens.mailer),
    "POST",
    "/api/tx",
    {
      subscriber_email: to,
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
      disabled: await get("disabled", "/api/lists"),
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
      readerSubscribers: READERS + PEOPLE.length,
      readerLists: 200,
      readerSession: 200,
      readerCampaigns: 403,
      readerWrites: 403,
      mailer: 403,
      scopedOwn: 200,
      scopedOther: 403,
      wrong: 403,
      disabled: 403,
      foreign: 403,
    },
    `permissions in ${project.slug}`,
  );
}

/** Every project and its custom styles. */
async function instanceProjects(instance: InstanceClient) {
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

const saveMigrationInput = (path: string, value: unknown) =>
  writeFile(path, JSON.stringify(value), { mode: 0o600 });

/** Migrate a separate copy so the normal upgrade and legacy restore still run unchanged. */
async function migrateOccupied(
  directory: string,
  previous: string,
  current: string,
  dataDir: string,
  backup: string,
) {
  const original = join(directory, "cutover");
  await cp(dataDir, original, { recursive: true, preserveTimestamps: true });
  const plan = join(directory, "plan.json");
  const approval = join(directory, "approval.json");
  await saveMigrationInput(plan, {
    version: 1,
    projects: PROJECTS.map(({ slug }) => ({ slug })),
    mappings: WITH_INBOX.map((project) => ({ domain: project + ".example.org", project })),
    retirePrimary: false,
    previousBinarySha256: fileSha256(previous),
  });
  const run = async (action: string, consent?: unknown) => {
    const args = [
      "inbox",
      "migrate",
      action,
      "--data-dir",
      original,
      "--backup",
      backup,
      "--plan",
      plan,
    ];
    if (consent) {
      await saveMigrationInput(approval, consent);
      args.push("--approval", approval);
    }
    const result = await command(current, args);
    equal(result.code, 0, action);
    return asBody<Record<string, unknown>>(JSON.parse(result.stdout));
  };
  const { sourceSha256, backupSha256, planSha256 } = await run("--dry-run");
  const binding = { sourceSha256, backupSha256, planSha256 };
  const { stagedSha256, disclosure } = await run("--prepare", { ...binding, action: "prepare" });
  const published = await run("--publish", {
    ...binding,
    action: "publish",
    stagedSha256,
    disclosure,
    historicalDisclosureReviewed: true,
  });
  equal(published.phase, "completed");
  return original;
}

export async function checkUpgrade({ previous, current, directory: parent, log }: UpgradeCheck) {
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "upgrade-"));
  const dataDir = join(directory, "data");
  const restored = join(directory, "restored");
  const backup = join(directory, "backup");
  await mkdir(dataDir, { recursive: true });
  const admin = { user: "upgrade-admin", password: crypto.randomUUID() };
  let upgraded = false;
  let connections = 0;
  const sink = await startSink({
    ...mailServers(() => upgraded),
    answer(verb) {
      connections += Number(verb === "CONN");
      return undefined;
    },
  });
  const outside = await startOutside(directory);
  const inboxOf = async ({ port, adminPath }: Server) => {
    const origin = `http://127.0.0.1:${port}`;
    const client = await instanceClient(origin, admin, {}, undefined, adminPath);
    return openInbox({ origin, client, outside, sink });
  };
  const names = new Map<string, string>();
  const hooks = hookReceiver();
  /** Every request an install made of anyone, also one that was refused. */
  const asked = () => ({ ...outside.seen(), smtp: connections, webhooks: hooks.got.length });
  let server: Server | undefined;
  try {
    // v2.6.0 predates the /_/ prefix. Probe only the previous executable, which can
    // also be the current build in the self-test.
    server = await serve(previous, dataDir, outside.environment, admin);
    const page = await fetch(`http://127.0.0.1:${server.port}/_/admin/instance/login`, {
      redirect: "manual",
    });
    await page.body?.cancel();
    const previousPath = page.status === 404 ? "/admin" : "/_/admin";
    server.adminPath = previousPath;
    const oldInbox = await inboxOf(server);
    const old = oldInbox.client;
    await old.useSink(sink.port, { username: "", password: "", email_headers: [] });
    await old.update((current) => {
      otherThan(current, INSTANCE_SETTINGS);
      return { ...current, ...INSTANCE_SETTINGS, "messaging.max_send_rate": 0 };
    });
    const initialProjects = await old.call("/api/instance/projects");
    equal(initialProjects.status, 200);
    const { data } = asBody<{ data: Array<{ slug: string }> }>(await initialProjects.json());
    const made: Array<Filled> = [];
    for (const place of PROJECTS) {
      if (!data.some((project) => project.slug === place.slug)) {
        const { slug, host: hostname } = place;
        const added = await old.call("/api/instance/projects", "POST", {
          name: slug,
          slug,
          hostname,
          ...(slug === "main" ? { primary: true } : { extra: [extraHost(hostname)] }),
        });
        equal(added.status, 200, `project ${slug}: ${await added.text()}`);
      }
      const css = await old.call(`/api/instance/projects/${place.slug}/appearance`, "PUT", {
        custom_css: "body { color: navy; }",
      });
      equal(css.status, 200, `appearance: ${await css.text()}`);
      made.push(await fill(server, place, admin, sink, names, hooks));
    }
    await startInbox(oldInbox);
    const inboxes: Array<FilledInbox> = [];
    for (const slug of WITH_INBOX) {
      inboxes.push(await fillInbox(oldInbox, slug));
    }
    const queued = await leaveInbox(oldInbox, previousPath === "/admin" ? "/inbox" : "/_/inbox");
    const projects = made.map((project): Filled => {
      const inbox = inboxes.find(({ slug }) => slug === project.slug);
      return inbox
        ? { ...project, known: { ...project.known, inbox: { word: WORD, merged: [inbox.merged] } } }
        : project;
    });
    const main = must(projects[0], "main project");
    for (const project of projects) {
      await finishes(server, sink, project, project.finished);
      await permissions(server, project);
    }
    await old.put("messaging.max_send_rate", RATE);
    for (const project of projects) {
      for (const [id, next] of [
        [project.paused, "paused"],
        [project.cancelled, "cancelled"],
      ] as const) {
        await start(server, project, id);
        await change(server, project, id, next);
      }
    }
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
      await call(server, ...receipt(project, "queued", person(project.slug, "later")));
    }
    // Two mail servers of the Others campaign fail on purpose.
    await server.stop([
      ...projects.flatMap(({ slug, refused, lost }) => [
        `[${slug}] error sending message in campaign Others: subscriber ${refused}: proven-not-accepted at recipients`,
        `[${slug}] error sending message in campaign Others: subscriber ${lost}: ambiguous at unknown`,
      ]),
      ...attention(),
    ]);
    server = undefined;
    upgraded = true;
    const bucketAsBefore = outside.remember();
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
    /** Who a campaign had reached before it was paused or cancelled: some of the audience, once. */
    const stopped = (name: string) =>
      each(name, (slug) => {
        const reached = got(sink, `${name} ${slug}`);
        return audience(slug).filter((email) => reached.includes(email));
      });
    const paced = (to: Array<string>) => to.map((email) => line("main", email, "Paced"));
    deepStrictEqual(
      await mails(sink, 0, names),
      [
        ...each("Finished"),
        ...each("Finished", (slug) => [gone(slug)]),
        ...each("Others", people(...OTHERS)),
        ...each("Optin", people(...UNCONFIRMED)),
        ...each("Offer", people("staffer")),
        ...each("Receipt", only(0)),
        ...each("Receipt", people("lost")),
        ...each("First", only(1)),
        ...stopped("Paused"),
        ...stopped("Cancelled"),
        ...paced(pacedBefore),
      ].sort(),
      "mails of the previous release",
    );
    deepStrictEqual(inboxMail(sink, 0), sentBefore(), "inbox mail of the previous release");
    log(
      `previous release: 3 projects, stopped after ${pacedBefore.length} of ${audience("main").length} mails`,
    );

    equal((await command(previous, ["backup", "--data-dir", dataDir, "--output", backup])).code, 0);
    const cutover = await migrateOccupied(directory, previous, current, dataDir, backup);
    const quietCutover = asked();
    server = await serve(current, cutover, outside.environment);
    const shared = await inboxOf(server);
    const registryAfter = await shared.call<{ staged: boolean; projects: Array<{ slug: string }> }>(
      "GET",
      "/api/instance/domain-mappings",
    );
    equal(registryAfter.staged, false);
    deepStrictEqual(
      registryAfter.projects.map((p) => p.slug).sort(),
      PROJECTS.map((p) => p.slug).sort(),
    );
    for (const { box, question, answer, slug } of inboxes) {
      const thread = await shared.call<{ mailbox_uuid: string; messages: Array<{ uuid: string }> }>(
        "GET",
        "/api/instance/inbox/threads/" + question,
      );
      equal(thread.mailbox_uuid, box.uuid);
      ok(
        thread.messages.some((m) => m.uuid === answer),
        slug,
      );
      const project = must(
        projects.find((p) => p.slug === slug),
        slug,
      );
      const scope = await send(
        server,
        project.host,
        token(project.tokens.owner),
        "GET",
        "/api/inbox/scope",
      );
      equal(scope.status, 200);
      await scope.text();
      const health = await send(server, project.host, {}, "GET", "/health");
      ok(health.headers.get(HOLD), slug);
      await health.text();
    }
    await server.stop();
    server = undefined;
    deepStrictEqual(asked(), quietCutover, "held cutover made an external request");
    // A restored backup is held, so two copies of it stand still: one answers as the previous
    // release, the other as the new one, however long either takes.
    everyStateStored(backup, cutover);
    const reference = join(directory, "reference");
    await cp(backup, reference, { recursive: true, preserveTimestamps: true });
    server = await serve(previous, reference, outside.environment);
    server.adminPath = previousPath;
    await logIn(server, main.host, "guarded", admin.password, main.factor);
    const port = server;
    const paths = await readPaths((path) =>
      send(port, main.host, token(main.tokens.owner), "GET", path),
    );
    const stored = new Map<string, Snapshot>();
    for (const project of projects) {
      const all = await answers(server, project, paths);
      stored.set(project.slug, all);
    }
    const readInbox = await inboxOf(server);
    const settings = await readInbox.client.read();
    for (const [key, value] of Object.entries(INSTANCE_SETTINGS)) {
      if (key !== "bounce.postmark") {
        deepStrictEqual(settings[key], value, `the previous release's ${key}`);
      }
    }
    const registry = await instanceProjects(readInbox.client);
    const mailboxes = await instanceInbox(readInbox);
    const movingInbox = await instanceInbox(readInbox, true);
    await readInbox.client.put("inbox.enabled", false);
    await server.stop();
    server = undefined;
    /** `moving`: this install sends meanwhile, so what counts or lists mail is left out. */
    const kept = async (now: Server, inbox: Inbox, moving = false) => {
      for (const project of projects) {
        const before = must(stored.get(project.slug), "snapshot");
        const after = await answers(now, project, paths);
        sameSnapshot(
          moving ? standingStill(before, project) : before,
          moving ? standingStill(after, project) : after,
          ALLOWED,
          project.slug,
        );
      }
      sameInstanceSettings(settings, await inbox.client.read(), ALLOWED);
      const count = (value: unknown): unknown =>
        moving
          ? JSON.parse(JSON.stringify(value), (key, item: unknown) =>
              MAIL_COUNTS.has(key) ? undefined : item,
            )
          : value;
      deepStrictEqual(count(await instanceProjects(inbox.client)), count(registry), "projects");
      deepStrictEqual(
        await instanceInbox(inbox, moving),
        moving ? movingInbox : mailboxes,
        "the instance's inbox",
      );
    };

    // An install that had turned its inbox off again.
    server = await serve(current, reference, outside.environment);
    const offInbox = await inboxOf(server);
    await inboxIsOff(offInbox);
    for (const project of projects) {
      const owner = token(project.tokens.owner);
      equal(await status(server, project.host, owner, "GET", "/api/inbox/mailboxes"), 404, "inbox");
    }
    await offInbox.client.put("inbox.enabled", true);
    await kept(server, offInbox);
    await server.stop();

    outside.takePushes(true);
    let pushed = outside.push.received.length;
    server = await serve(current, dataDir, outside.environment);
    for (const project of projects) {
      await permissions(server, project);
      await logIn(server, project.host, "reader", admin.password);
      await logIn(server, project.host, "guarded", admin.password, project.factor);
      const former = await form(server, project.host, `${server.adminPath}/login`, {
        username: "former",
        password: admin.password,
      });
      notEqual(former.status, 302, "the login of a disabled user");
    }
    const path: string = `${server.adminPath}/login`;
    for (const { slug, host } of projects.slice(1)) {
      const extra = await send(server, extraHost(host), {}, "GET", path);
      equal(extra.status, 302, `the second hostname of ${slug}`);
      equal(extra.headers.get("location"), `http://${host}${path}#`, `login URL of ${slug}`);
      const page = await send(server, host, {}, "GET", path);
      equal(page.status, 200, `login page of ${slug}`);
      const html = await page.text();
      ok(html.includes(projectSettings(slug)["app.site_name"]), `login site of ${slug}`);
      ok(html.includes(`<form method="post" action="${path}"`), `login form of ${slug}`);
      ok(html.includes('name="password"'), `password field of ${slug}`);
    }
    const liveInbox = await inboxOf(server);
    equal((await liveInbox.client.read())["messaging.max_send_rate"], RATE, "send rate");
    await kept(server, liveInbox, true);
    await useInbox(liveInbox, inboxes, pushed);
    await liveInbox.client.put("messaging.max_send_rate", 0);
    await finishes(server, sink, main, main.paced);
    for (const project of projects) {
      await staysGone(server, project, hooks);
      await finishes(server, sink, project, must(due.get(project), "due campaign"));
      await opensOldMail(server, sink, project);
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
        await call(server, ...receipt(project, `new-${slug}`, readers(slug)[2])),
        project.receipt,
        "the answer to a new send",
      );
      await reached(sink, `Receipt ${slug}`, 2, before);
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
        ...each("Draft", stayed),
        ...each("Fresh", stayed),
        ...each("Receipt", only(2)),
        ...each("Receipt", people("later")),
        ...each("Second", only(1)),
      ].sort(),
      "mails after the upgrade",
    );
    deepStrictEqual(inboxMail(sink, before), sentAfter(), "inbox mail after the upgrade");
    deepStrictEqual(queuedPushes(outside, pushed), queued, "queued notifications");
    log(`upgraded: data, users, tokens and inboxes kept, ${sink.messages.length - before} mails`);

    const verified = await command(current, ["backup", "--verify", backup]);
    equal(verified.code, 0, "verify");
    match(verified.stdout, /^Integrity: ok/m);
    await cp(backup, restored, { recursive: true, preserveTimestamps: true });
    const held = sink.messages.length;
    bucketAsBefore();
    const quiet = asked();
    server = await serve(current, restored, outside.environment);
    for (const project of projects) {
      const health = await send(server, project.host, {}, "GET", "/health");
      ok(health.headers.get(HOLD), `${project.slug} is not held`);
      await permissions(server, project);
      equal(await status(server, ...receipt(project, "held")), 503, "a send while held");
    }
    const onHold = await inboxOf(server);
    await heldInbox(onHold, inboxes);
    // Before the comparison, which would only name an extra send.
    await Bun.sleep(QUIET_MS);
    deepStrictEqual(await mails(sink, held, names), [], "a held restore sent mail");
    await kept(server, onHold);
    await server.stop();
    server = undefined;
    deepStrictEqual(asked(), quiet, "requests of a held restore, by who got them");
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
    pushed = outside.push.received.length;
    server = await serve(current, restored, outside.environment);
    const released = await inboxOf(server);
    await kept(server, released, true);
    await useInbox(released, inboxes, pushed);
    await released.client.put("messaging.max_send_rate", 0);
    await finishes(server, sink, main, main.paced);
    for (const project of projects) {
      await staysGone(server, project, hooks);
      await finishes(server, sink, project, must(due.get(project), "due campaign"));
      await opensOldMail(server, sink, project);
      await reached(sink, `Receipt ${project.slug}`, 1, held);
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
      [
        ...paced(rest),
        ...each("Due"),
        ...each("Receipt", people("later")),
        ...each("Second", only(1)),
      ].sort(),
      "mails after the release of the hold",
    );
    deepStrictEqual(inboxMail(sink, held), sentAfter(), "inbox mail after the release of the hold");
    deepStrictEqual(queuedPushes(outside, pushed), queued, "queued notifications");
    deepStrictEqual(
      hooks.got.flatMap(({ slug }) => (slug.endsWith(FAILS) ? [slug] : [])).sort(),
      projects.map(({ slug }) => `${slug}${FAILS}`).sort(),
      "calls of the webhooks that were switched off after one",
    );
    log(`backup: held until released, then ${sink.messages.length - held} mails left`);
    deepStrictEqual(outside.refused, [], "requests to a host without a stand-in");
    await rm(directory, { recursive: true, force: true });
  } finally {
    await server?.kill();
    await sink.close();
    await outside.close();
    await hooks.close();
  }
}

if (import.meta.main) {
  const [previous = "", current = "", directory = ""] = process.argv.slice(2);
  if (!previous || !current || !directory) {
    throw new Error("Usage: bun test/release/upgrade-check.ts <previous> <current> <directory>");
  }
  if (isLoopbackOnly()) {
    await checkUpgrade({ previous, current, directory, log: console.log });
  } else {
    // Again, where a request that misses the stand-ins of upgrade-outside.ts reaches nobody.
    // bwrap ends with this process but not what it runs, which setpriv ends with bwrap.
    const { command, env } = loopbackOnly([
      "/usr/bin/setpriv",
      "--pdeathsig",
      "KILL",
      process.execPath,
      ...process.argv.slice(1),
    ]);
    const child = Bun.spawn(command, { env, stdio: ["ignore", "inherit", "inherit"] });
    process.exitCode = await child.exited;
  }
}
