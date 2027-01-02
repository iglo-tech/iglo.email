// The inbox part of the upgrade check: the previous release receives, answers, files, imports and
// announces mail in two of the projects; the third has no mailbox. After the takeover the new release
// goes on with all of it. Mail arrives as in production: SES's object in the bucket, then its signed
// notice. What the API answers is compared by upgrade-snapshot.ts and `instanceInbox`.
import { deepStrictEqual, equal, match, ok } from "node:assert/strict";
import PostalMime from "postal-mime";
import type {
  Attachment,
  Draft,
  DraftCreate,
  ImportJob,
  Mailbox,
  MailboxInput,
  Message,
  PushSubscriptionRecord,
  SenderBlock,
  Thread,
  ThreadPage,
  ThreadsPatch,
  ThreadSummary,
  UnroutedMessage,
  WaitingMessage,
} from "@/inbox/types";
import { must } from "@/invariant";
import { envelope } from "@/test/bounces/ses-fixture";
import { mail } from "@/test/inbox/mail";
import { device, PUBLIC_ADDRESS, vapid } from "@/test/push/fixture";
import { asBody } from "@/test/read-body";
import { announce, ENVELOPE_SENDER, INBOX_SETTINGS, PREFIX } from "@/test/release/upgrade-outside";
import type { Outside, Verdicts } from "@/test/release/upgrade-outside";
import { otherThan, person } from "@/test/release/upgrade-states";
import type { InstanceClient } from "@/test/settings/instance-client";
import type { startSink } from "@/test/tx/sink";
import { untilState } from "@/test/wait";

type Sink = Awaited<ReturnType<typeof startSink>>;
/** The projects with mailboxes; every other one must stay without. */
export const WITH_INBOX = ["main", "shop"] as const;
/** In every message, for the search. */
export const WORD = "Letter";
const BODY = `<p>${WORD}</p>`;
/** A change that shows the settings can still be saved, their secret as its mask. */
const KEEP_DAYS = 20;
const IMAP_PASSWORD = "fixture-secret";

const desk = (slug: string) => `desk@${slug}.example.org`;
const billing = (slug: string) => `billing@${slug}.example.org`;
const stranger = (slug: string) => `stranger@${slug}.example.org`;
const ana = "ana@example.net";
/** Accepted by the server; SES reports the bounce. */
const nobody = (slug: string) => `${slug}-nobody@example.net`;
/** Whether an envelope sender is the inbox's, not a campaign's. */
export const isInboxSender = (from: string) => /^(?:desk|billing)@/.test(from);
/** SES's id of a sent message, and the Message-ID its readers see. */
const sesId = (slug: string, name: string) => `ses-${slug}-${name}-000000`;
const seen = (id: string) => `<${id}@eu-west-1.amazonses.com>`;
const text = (subject: string) => `${WORD} about ${subject}.`;
const PDF = Buffer.from("%PDF-1.4 synthetic\n".repeat(500));
const PICTURE = Buffer.from("iVBORw0KGgo=", "base64");
const FILE = new Uint8Array(20_000).map((_, index) => index % 251);

/** A message as SES stores it. The id names the object, and the message for its answers. */
const letter = (id: string, to: string, subject: string, headers: Array<string> = []) =>
  mail({ id: `${id}@example.net`, to, subject, text: text(subject), headers });

/** With an inline picture and a file. */
const withFiles = (id: string, to: string, subject: string) =>
  [
    "From: Ana <ana@example.net>",
    `To: ${to}`,
    `Subject: ${subject}`,
    `Message-ID: <${id}@example.net>`,
    "MIME-Version: 1.0",
    "Content-Type: multipart/related; boundary=b1",
    "",
    "--b1",
    "Content-Type: text/html; charset=utf-8",
    "",
    `<p>${text(subject)}</p><img src="cid:pic@example.net"><img src="https://example.net/p.gif">`,
    "--b1",
    "Content-Type: image/png",
    "Content-ID: <pic@example.net>",
    "Content-Transfer-Encoding: base64",
    "",
    PICTURE.toString("base64"),
    "--b1",
    "Content-Type: application/pdf",
    'Content-Disposition: attachment; filename="offer.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    ...(PDF.toString("base64").match(/.{1,76}/g) ?? []),
    "--b1--",
    "",
  ].join("\r\n");

export interface InboxAccess {
  readonly origin: string;
  readonly client: InstanceClient;
  readonly outside: Outside;
  readonly sink: Sink;
}

const at = (slug: string, path: string) => `/api/instance/inbox/projects/${slug}${path}`;

/** The instance's own API, as the app uses it, on a server that runs. */
export function openInbox({ origin, client, outside, sink }: InboxAccess) {
  const status = async (method: string, path: string, body?: unknown) => {
    const response = await client.call(path, method, body);
    return { status: response.status, text: await response.text() };
  };
  const call = async <T>(method: string, path: string, body?: unknown, expected = 200) => {
    const answer = await status(method, path, body);
    equal(answer.status, expected, `${method} ${path}: ${answer.text}`);
    return asBody<{ data: T }>(answer.text ? JSON.parse(answer.text) : {}).data;
  };
  const until = (label: string, done: () => Promise<boolean> | boolean, stallMs = 60_000) =>
    untilState(done, {
      label,
      // Bounded: a release that asks for ever must not look busy.
      progress: () => {
        const requests = Object.values(outside.seen()).reduce((sum, count) => sum + count, 0);
        return String(Math.min(requests + sink.messages.length, 5000));
      },
      stallMs,
      describe: () => outside.s3.calls.slice(-10).join(", "),
    });
  const post = async (path: string, body: unknown) => {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { "x-amz-sns-message-type": "Notification" },
      body: JSON.stringify(body),
    });
    await response.text();
    return response.status;
  };
  /** SES's notice of a received message, whose object may be missing. */
  const notice = (id: string, to: ReadonlyArray<string>, verdicts?: Verdicts) =>
    post("/webhooks/service/ses/inbound", announce(id, to, verdicts));
  const threads = async (slug: string, view: string) =>
    (await call<ThreadPage>("GET", at(slug, `/threads?limit=100&view=${view}`))).threads;
  const thread = (slug: string, uuid: string) => call<Thread>("GET", at(slug, `/threads/${uuid}`));
  /** Waits for a conversation in a folder and returns it. */
  const arrives = async (slug: string, subject: string, view = "inbox") => {
    let found: ThreadSummary | undefined;
    await until(`"${subject}" in ${view} of ${slug}`, async () => {
      found = (await threads(slug, view)).find((item) => item.subject === subject);
      return !!found;
    });
    return must(found, subject);
  };
  const unrouted = () => call<Array<UnroutedMessage>>("GET", "/api/instance/inbox/unrouted");
  return {
    client,
    status,
    call,
    until,
    threads,
    thread,
    arrives,
    unrouted,
    outside,
    sink,
    waiting: () => call<Array<WaitingMessage>>("GET", "/api/instance/inbox/waiting"),
    notice,
    async receive(id: string, to: ReadonlyArray<string>, raw: string, verdicts?: Verdicts) {
      outside.put(id, raw);
      equal(await notice(id, to, verdicts), 200, `the notice of ${id}`);
    },
    /** Waits until a message without a mailbox is listed, and returns its number. */
    async strays(subject: string) {
      let found: UnroutedMessage | undefined;
      await until(`"${subject}" under undelivered mail`, async () => {
        found = (await unrouted()).find((item) => item.subject === subject);
        return !!found;
      });
      return must(found, subject).id;
    },
    async draft(slug: string, box: Mailbox, more: Partial<DraftCreate>) {
      return call<Draft>("POST", at(slug, "/drafts"), {
        mailbox: box.uuid,
        from: box.address,
        to: [{ name: "Ana", address: ana }],
        cc: [],
        bcc: [],
        subject: "",
        html: BODY,
        ...more,
      });
    },
    async attach(slug: string, draft: string, name: string) {
      const { cookie, csrf } = client.credentials();
      const form = new FormData();
      form.append("file", new File([FILE], name, { type: "application/octet-stream" }));
      const path = at(slug, `/drafts/${draft}/attachments/${crypto.randomUUID()}`);
      const response = await fetch(origin + path, {
        method: "PUT",
        headers: { cookie, "x-csrf-token": csrf },
        body: form,
      });
      const body = await response.text();
      equal(response.status, 200, `PUT ${path}: ${body}`);
      return asBody<{ data: Attachment }>(JSON.parse(body)).data.uuid;
    },
    /** Sends a draft as it is stored. */
    async send(slug: string, uuid: string) {
      const { revision, attachments } = await call<Draft>("GET", at(slug, `/drafts/${uuid}`));
      return call<Message>("POST", at(slug, `/drafts/${uuid}/send`), {
        revision,
        attachments: attachments.map((file) => file.uuid),
      });
    },
    /** SES's notice about a message an inbox sent, which names SES's id and ours. */
    async reports(
      slug: string,
      name: string,
      eventType: string,
      subject: string,
      detail: Record<string, unknown>,
    ) {
      const sent = must(
        sink.messages.findLast(
          ({ from, data }) => from.endsWith(`@${slug}.example.org`) && titleOf(data) === subject,
        ),
        `the sent "${subject}" of ${slug}`,
      );
      const messageId = must(/^Message-ID: *(<[^>]+>)/im.exec(sent.data)?.[1], "Message-ID");
      const timestamp = new Date().toISOString();
      const event = {
        eventType,
        mail: {
          timestamp,
          source: sent.from,
          messageId: sesId(slug, name),
          destination: sent.to,
          headersTruncated: false,
          headers: [{ name: "Message-ID", value: messageId }],
          commonHeaders: { messageId, subject, to: sent.to },
        },
        ...detail,
      };
      const signed = envelope(
        { clock: { now: () => new Date() } },
        { Message: JSON.stringify(event) },
      );
      equal(await post("/webhooks/service/ses", signed), 200, `SES event ${eventType}`);
    },
    async imports(slug: string, box: Mailbox, port: number, password = IMAP_PASSWORD) {
      return call<ImportJob>("POST", at(slug, "/import/imap"), {
        mailbox: box.uuid,
        host: "127.0.0.1",
        port,
        username: "test",
        password,
      });
    },
    async imported(slug: string, uuid: string) {
      const job = () => call<ImportJob>("GET", at(slug, `/import/jobs/${uuid}`));
      await until(`the import of ${slug}`, async () => (await job()).status !== "running");
      return job();
    },
  };
}
export type Inbox = ReturnType<typeof openInbox>;

const titleOf = (data: string) => /^Subject: (.*)$/m.exec(data)?.[1]?.trim() ?? "";
const bounced = (address: string) => ({
  bounce: {
    bounceType: "Permanent",
    bouncedRecipients: [
      { emailAddress: address, status: "5.1.1", diagnosticCode: "smtp; 550 5.1.1 unknown" },
    ],
  },
});

/** What the previous release holds in one project's inbox. */
export interface FilledInbox {
  readonly slug: string;
  readonly box: Mailbox;
  /** The conversation with an answer, and the one merged into another. */
  readonly question: string;
  readonly merged: string;
  /** The answer that was sent from it. */
  readonly answer: string;
  /** Drafts that are still to be sent. */
  readonly reply: string;
  readonly forward: string;
  readonly mailHost: Awaited<ReturnType<Outside["mailHost"]>>;
  /** The folder the import reads, which can grow. */
  readonly folder: { count: number };
}

const DEVICES = "/api/instance/push/subscriptions";
/** The device that gets the notifications of every project. */
export const phone = device("phone", PUBLIC_ADDRESS);

/** Turns the inbox on. One message per project is in the bucket already, and no notice comes. */
export async function startInbox(inbox: Inbox) {
  const { outside, client, call } = inbox;
  for (const slug of WITH_INBOX) {
    const raw = [
      `Received: from mail.example.net by inbound-smtp.eu-west-1.amazonaws.com with SMTP id abc123 for ${desk(slug)}; ${new Date().toUTCString()}`,
      "X-SES-Spam-Verdict: PASS",
      "X-SES-Virus-Verdict: PASS",
      letter(`${slug}-swept`, desk(slug), `Swept ${slug}`),
    ].join("\r\n");
    outside.put(`${slug}-swept`, raw, 120);
  }
  await client.update((current) => {
    otherThan(current, INBOX_SETTINGS);
    return { ...current, ...INBOX_SETTINGS };
  });
  await call("POST", DEVICES, phone.subscription);
  for (const slug of WITH_INBOX) {
    await inbox.strays(`Swept ${slug}`);
  }
}

/** Sender rules of every kind and what they did, and a sender allowed by hand, in its own mailbox. */
async function fillRules(inbox: Inbox, slug: string, box: Mailbox) {
  const { call, client, arrives } = inbox;
  const rules = "/api/instance/inbox/sender-blocks";
  if ((await inbox.status("GET", rules)).status === 404) {
    return; // The previous release has none (#399).
  }
  const from = (sender: string, subject: string, headers: Array<string> = []) => {
    const id = `${slug}-${subject.toLowerCase().replaceAll(" ", "-")}`;
    const raw = mail({
      id: `${id}@example.net`,
      from: `Someone <${sender}>`,
      to: box.address,
      subject,
      text: text(subject),
      headers,
    });
    return inbox.receive(id, [box.address], raw);
  };
  const hits = async () =>
    (await call<Array<SenderBlock>>("GET", rules)).reduce((sum, { hits: count }) => sum + count, 0);
  const counted = async (label: string, send: () => Promise<void>) => {
    const before = await hits();
    await send();
    await inbox.until(label, async () => (await hits()) > before);
  };
  await call("POST", rules, { kind: "domain", value: `${slug}.blocked.example` }, 201);
  await call(
    "POST",
    rules,
    {
      kind: "address",
      value: `noisy@${slug}.example.net`,
      action: "mute",
      scope_kind: "project",
      scope_id: slug,
    },
    201,
  );
  await counted("the dropped mail", () => from(`x@${slug}.blocked.example`, "Never seen"));
  await counted("the muted mail", () => from(`noisy@${slug}.example.net`, "Muted"));
  await arrives(slug, "Muted", "archive");
  await call(
    "POST",
    rules,
    { kind: "address", value: ENVELOPE_SENDER, scope_kind: "mailbox", scope_id: box.uuid },
    201,
  );
  await counted("the mail dropped by its envelope", () => from("any@example.net", "By envelope"));
  await call(
    "POST",
    at(slug, "/contacts/trust"),
    { mailbox: box.uuid, address: `friend@${slug}.example.net`, trusted: true },
    200,
  );
  await inbox.receive(
    `${slug}-reported`,
    [desk(slug)],
    mail({
      id: `${slug}-reported@example.net`,
      from: `Seller <seller@${slug}.example.net>`,
      to: desk(slug),
      subject: "Reported",
      text: text("Reported"),
    }),
  );
  const reported = await arrives(slug, "Reported");
  await call("PATCH", at(slug, "/threads"), { uuids: [reported.uuid], folder: "spam" });
  await client.update((current) => ({
    ...current,
    "inbox.filter.rules": { "bulk-archive": "enforce" },
  }));
  await inbox.receive(
    `${slug}-bulk`,
    [desk(slug)],
    mail({
      id: `${slug}-bulk@example.net`,
      from: `News <bulk@${slug}.example.net>`,
      to: desk(slug),
      subject: "Bulk",
      text: text("Bulk"),
      headers: ["List-Unsubscribe: <https://example.net/u>", "Precedence: bulk"],
    }),
  );
  await arrives(slug, "Bulk", "archive");
}

export async function fillInbox(inbox: Inbox, slug: string): Promise<FilledInbox> {
  const { call, outside, arrives } = inbox;
  const main = desk(slug);
  const mailbox = (body: MailboxInput) => call<Mailbox>("POST", at(slug, "/mailboxes"), body);
  const patch = (uuid: string, change: Omit<ThreadsPatch, "uuids">) =>
    call("PATCH", at(slug, "/threads"), { uuids: [uuid], ...change });
  const receive = (name: string, subject: string, raw?: string, verdicts?: Verdicts) =>
    inbox.receive(
      `${slug}-${name}`,
      [main],
      raw ?? letter(`${slug}-${name}`, main, subject),
      verdicts,
    );

  const box = await mailbox({
    address: main,
    display_name: `Desk ${slug}`,
    signature_html: `<p>The desk of ${slug}</p>`,
    aliases: [{ address: billing(slug), display_name: `Billing ${slug}` }],
    catch_all_domain: `any.${slug}.example.org`,
  });
  // The first mailbox is the default one otherwise.
  const second = await mailbox({ address: `second@${slug}.example.org`, is_default: true });
  await arrives(slug, `Swept ${slug}`);
  await fillRules(inbox, slug, second);

  await receive("question", "Question", withFiles(`${slug}-question`, main, "Question"));
  const question = await arrives(slug, "Question");
  const [asked] = (await inbox.thread(slug, question.uuid)).messages;
  const answer = await inbox.draft(slug, box, {
    from: billing(slug),
    cc: [{ name: "Kowalski, Jan", address: "jan@example.net" }],
    bcc: [{ name: "", address: "hidden@example.net" }],
    subject: "Re: Question",
    reply_to_message: must(asked, "the question").uuid,
  });
  await inbox.attach(slug, answer.uuid, "godziny żółte.bin");
  equal((await inbox.send(slug, answer.uuid)).status, "sent", "the answer");
  await inbox.reports(slug, "answer", "Send", "Re: Question", { send: {} });
  await patch(question.uuid, { read: true, starred: true });
  await receive(
    "thanks",
    "Thanks",
    letter(`${slug}-thanks`, main, "Thanks", [`In-Reply-To: ${seen(sesId(slug, "answer"))}`]),
  );
  await inbox.until("the answer to our answer", async () => {
    const { messages } = await inbox.thread(slug, question.uuid);
    return messages.length === 3;
  });

  // Every folder, and one conversation deleted for good.
  await receive("invoice", "Invoice", withFiles(`${slug}-invoice`, main, "Invoice"));
  await receive("trash", "Trash");
  await receive("gone", "Gone");
  await receive("spam", "Spam", undefined, { spam: "FAIL" });
  const worm = withFiles(`${slug}-worm`, main, "Worm");
  await receive("worm", "Worm", worm, { virus: "FAIL" });
  await inbox.receive(
    `${slug}-any`,
    [`someone@any.${slug}.example.org`],
    letter(`${slug}-any`, `someone@any.${slug}.example.org`, "Caught"),
  );
  await receive("one", "Part one");
  await receive("two", "Part two");
  const two = await arrives(slug, "Part two");
  const invoice = await arrives(slug, "Invoice");
  await patch(invoice.uuid, { folder: "archive" });
  await patch((await arrives(slug, "Trash")).uuid, { folder: "trash" });
  const gone = await arrives(slug, "Gone");
  await patch(gone.uuid, { folder: "trash" });
  await call("DELETE", at(slug, "/threads"), { uuids: [gone.uuid] });
  await receive(
    "both",
    "Both",
    letter(`${slug}-both`, main, "Both", [
      `References: <${slug}-one@example.net> <${slug}-two@example.net>`,
    ]),
  );
  await inbox.until("the two conversations as one", async () => {
    const { uuid, messages } = await inbox.thread(slug, two.uuid);
    return uuid !== two.uuid && messages.length === 3;
  });

  // Every final sending outcome, including a partial refusal and a lost SMTP reply.
  const sent = async (subject: string, to: Array<string>) => {
    const draft = await inbox.draft(slug, box, {
      subject,
      to: to.map((address) => ({ name: "", address })),
    });
    return inbox.send(slug, draft.uuid);
  };
  const failed = await sent("Failed", [person(slug, "refused")]);
  const partly = await sent("Partly", [ana, person(slug, "refused")]);
  deepStrictEqual(
    [failed.status, partly.status, partly.refused.length],
    ["failed", "sent", 1],
    "mail to a refused address",
  );
  equal((await sent("Lost", [person(slug, "lost")])).status, "unknown", "mail without an answer");
  const back = await sent("Bounced", [nobody(slug)]);
  await inbox.reports(slug, "bounced", "Bounce", "Bounced", bounced(nobody(slug)));
  const { messages } = await inbox.thread(slug, back.thread_uuid);
  equal(must(messages[0], "bounced").status, "bounced", "mail that bounced");

  // Drafts of every kind.
  await call("POST", at(slug, `/messages/${failed.uuid}/resend`));
  const plain = await inbox.draft(slug, box, { subject: "Unfinished", to: [] });
  await inbox.attach(slug, plain.uuid, "kept.bin");
  const removed = await inbox.attach(slug, plain.uuid, "removed.bin");
  await call("DELETE", at(slug, `/drafts/${plain.uuid}/attachments/${removed}`), undefined, 204);
  const billed = must((await inbox.thread(slug, invoice.uuid)).messages[0], "invoice").uuid;
  const reply = await inbox.draft(slug, box, {
    subject: "Re: Invoice",
    reply_to_message: billed,
  });
  const forward = await inbox.draft(slug, box, {
    subject: "Fwd: Invoice",
    forward_message: billed,
  });

  // Undelivered mail in every state. The names are in `attention`.
  const stray = (name: string, subject: string, to: Array<string>) =>
    inbox.receive(
      `${slug}-${name}`,
      to,
      letter(`${slug}-${name}`, to.join(", "), `${subject} ${slug}`),
    );
  await stray("stranger", "Stranger", [stranger(slug)]);
  await stray("split", "Split", [main, `missing@${slug}.example.org`]);
  await stray("dropped", "Dropped", [`dropped@${slug}.example.org`]);
  await stray("stuck", "Stuck", [`stuck@${slug}.example.org`]);
  outside.refuse("DELETE", `${slug}-stuck`);
  for (const subject of ["Dropped", "Stuck"]) {
    const id = await inbox.strays(`${subject} ${slug}`);
    await call("DELETE", `/api/instance/inbox/unrouted/${id}`, undefined, 204);
  }
  await inbox.until("the two discarded originals", () =>
    ["dropped", "stuck"].every((name) =>
      outside.s3.calls.includes(`DELETE ${PREFIX}${slug}-${name}`),
    ),
  );
  equal(await inbox.notice(`${slug}-missing`, [main]), 200, "a notice without its object");
  outside.refuse("GET", `${slug}-late`);
  await stray("late", "Late", [main]);
  await inbox.until("the two messages that S3 does not give", async () => {
    const reasons = new Map((await inbox.waiting()).map((item) => [item.ses_id, item.reason]));
    return (
      reasons.get(`${slug}-missing`) === "Object missing" &&
      reasons.get(`${slug}-late`) === "Retrying"
    );
  });

  // Imports that were cancelled, failed and completed.
  const old = (folder: string) => (uid: number) =>
    Buffer.from(letter(`${slug}-${folder}-${uid}`, main, `Old ${folder} ${uid}`));
  const folder = { flag: "", count: 2, message: old("received") };
  const mailHost = await outside.mailHost({
    INBOX: folder,
    Sent: { flag: String.raw`\Sent`, count: 1, message: old("sent") },
  });
  mailHost.state.hold = 1;
  const cancelled = await inbox.imports(slug, box, mailHost.port);
  await inbox.until("the import's first message", () => mailHost.state.fetched.length > 0);
  await call("DELETE", at(slug, `/import/jobs/${cancelled.uuid}`));
  equal((await inbox.imported(slug, cancelled.uuid)).status, "cancelled", "a cancelled import");
  mailHost.state.hold = 0;
  const wrong = await inbox.imports(slug, box, mailHost.port, "wrong-secret");
  equal((await inbox.imported(slug, wrong.uuid)).status, "failed", "an import with a bad login");
  const right = await inbox.imports(slug, box, mailHost.port);
  const { status, imported } = await inbox.imported(slug, right.uuid);
  deepStrictEqual({ status, imported }, { status: "completed", imported: 3 }, "an import");

  return {
    slug,
    box,
    question: question.uuid,
    merged: two.uuid,
    answer: answer.uuid,
    reply: reply.uuid,
    forward: forward.uuid,
    mailHost,
    folder,
  };
}

/** Returns the thread URLs queued by this release. The next one delivers the stored payloads. */
export async function leaveInbox(
  { call, until, receive, arrives, outside }: Inbox,
  inboxPath: "/inbox" | "/_/inbox",
) {
  await call("POST", "/api/instance/inbox/kept/reingest", {}, 202);
  await until("the repair", async () => {
    const { waiting, repaired, failed } = await call<Record<string, number>>(
      "GET",
      "/api/instance/inbox/kept/progress",
    );
    equal(failed, 0, "failed repairs");
    return waiting === 0 && must(repaired, "repaired") > 0;
  });
  outside.takePushes(false);
  const queued: Array<string> = [];
  for (const slug of WITH_INBOX) {
    const id = `${slug}-queued`;
    await receive(id, [desk(slug)], letter(id, desk(slug), "Queued"));
    const thread = await arrives(slug, "Queued");
    queued.push(`${inboxPath}/${slug}/t/${thread.uuid}`);
  }
  await until("the refused notifications", async () => {
    const [record] = await call<Array<PushSubscriptionRecord>>("GET", DEVICES);
    return !!record?.last_error;
  });
  return queued.sort();
}

/** What an operator should look at, as the previous release says on stderr. */
export const attention = () =>
  WITH_INBOX.flatMap((slug) => [
    ...["swept", "stranger", "split", "dropped", "stuck"].map(
      (name) => `[instance] SES ${slug}-${name} has unrouted recipients.`,
    ),
    `[instance] SES ${slug}-stuck could not be deleted from S3. Check s3:DeleteObject. Retrying.`,
    `[instance] SES ${slug}-missing disappeared from S3 before delivery.`,
  ]);

/** Every one-to-one mail since `from`, sorted: a repeated or a missing one shows. */
export const inboxMail = (sink: Sink, from: number) =>
  sink.messages
    .slice(from)
    .filter((message) => isInboxSender(message.from))
    .map(({ data, from: sender, to }) => `${titleOf(data)} from ${sender} to ${to.join()}`)
    .sort();
/** What the previous release sent from the inboxes. */
export const sentBefore = () =>
  WITH_INBOX.flatMap((slug) => [
    `Re: Question from ${billing(slug)} to ${ana},jan@example.net,hidden@example.net`,
    `Partly from ${desk(slug)} to ${ana}`,
    `Lost from ${desk(slug)} to ${person(slug, "lost")}`,
    `Bounced from ${desk(slug)} to ${nobody(slug)}`,
  ]).sort();
/** The queued notifications delivered since `pushed`, by thread URL, including duplicates. */
export const queuedPushes = (outside: Outside, pushed: number) =>
  outside.push.received
    .slice(pushed)
    .map((request) => phone.payload(request))
    .filter(({ body }) => body.includes("Queued"))
    .map(({ url }) => url)
    .sort();
/** What `useInbox` sends: the drafts that were waiting. */
export const sentAfter = () =>
  WITH_INBOX.flatMap((slug) =>
    ["Re: Invoice", "Fwd: Invoice"].map((title) => `${title} from ${desk(slug)} to ${ana}`),
  ).sort();

/**
 * What the instance says about its mail and devices, but for whether it is held. `moving`: this
 * install sends the notifications that were queued, which its device's record shows.
 */
export async function instanceInbox({ call }: Inbox, moving = false) {
  const answers: Record<string, unknown> = {};
  for (const path of [
    "inbox/summary",
    "inbox/unrouted",
    "inbox/waiting",
    "inbox/kept",
    "inbox/kept/progress",
    "push/key",
    "push/subscriptions",
  ]) {
    answers[path] = await call("GET", `/api/instance/${path}`);
  }
  const { held: _, ...progress } = asBody<{ held: boolean }>(answers["inbox/kept/progress"]);
  const devices = asBody<Array<PushSubscriptionRecord>>(answers["push/subscriptions"]);
  // The report on the sender came with v2.14.0. It is worked out on each read, never stored.
  const unrouted = asBody<Array<{ sender?: unknown }>>(answers["inbox/unrouted"]);
  return {
    ...answers,
    "inbox/unrouted": unrouted.map(({ sender: _sender, ...row }) => row),
    "inbox/kept/progress": progress,
    "push/subscriptions": moving
      ? devices.map(({ uuid, label, created_at }) => ({ uuid, label, created_at }))
      : devices,
  };
}

/**
 * A held restore receives, retries, repairs and sends nothing, and says so (docs/design/16-inbox.md,
 * sections 4.3, 6 and 8). Reading works. What it asked of the outside is the caller's to compare.
 */
export async function heldInbox(inbox: Inbox, filled: ReadonlyArray<FilledInbox>) {
  const { call, status } = inbox;
  const { held } = await call<{ held: boolean }>("GET", "/api/instance/inbox/kept/progress");
  equal(held, true, "the inbox of a held restore");
  const [stray] = await inbox.unrouted();
  const [waits] = await inbox.waiting();
  const [record] = await call<Array<PushSubscriptionRecord>>("GET", DEVICES);
  const unrouted = `/api/instance/inbox/unrouted/${must(stray, "undelivered mail").id}`;
  for (const [method, path] of [
    ["GET", unrouted],
    ["GET", unrouted + "/document"],
    ["GET", unrouted + "/raw"],
    ["POST", unrouted],
    ["DELETE", unrouted],
    ["DELETE", `/api/instance/inbox/waiting/${must(waits, "waiting mail").id}`],
    ["POST", "/api/instance/inbox/kept/reingest"],
    ["POST", "/api/instance/inbox/check"],
    ["POST", `${DEVICES}/${must(record, "device").uuid}/test`],
  ] as const) {
    equal((await status(method, path)).status, 503, `${method} ${path} while held`);
  }
  for (const { slug, reply } of filled) {
    equal(await inbox.notice(`${slug}-held`, [desk(slug)]), 503, "a notice while held");
    const path = at(slug, `/drafts/${reply}`);
    const { revision, attachments } = await call<Draft>("GET", path);
    const refused = await status("POST", `${path}/send`, {
      revision,
      attachments: attachments.map((file) => file.uuid),
    });
    equal(refused.status, 503, `an answer while held: ${refused.text}`);
    equal(asBody<{ code: string }>(JSON.parse(refused.text)).code, "held");
    equal((await status("GET", path)).status, 200, "the draft that was not sent");
  }
}

/** With the switch off the instance and every project answer as if there were no inbox. */
export async function inboxIsOff(inbox: Inbox) {
  equal((await inbox.client.read())["inbox.enabled"], false, "inbox.enabled");
  for (const path of [
    "/api/instance/inbox/summary",
    "/api/instance/inbox/unrouted",
    "/api/instance/inbox/kept",
    DEVICES,
    ...WITH_INBOX.map((slug) => at(slug, "/mailboxes")),
  ]) {
    equal((await inbox.status("GET", path)).status, 404, `${path} with the inbox off`);
  }
  equal(await inbox.notice("off", [desk("main")]), 404, "a notice with the inbox off");
}

/**
 * The next release goes on with the mail: what waited arrives, the drafts go out, and nothing that
 * was done before is done again. S3 refuses nothing from here on. `pushed` is how many notifications
 * had arrived before this install ran.
 */
export async function useInbox(inbox: Inbox, filled: ReadonlyArray<FilledInbox>, pushed: number) {
  const { call, outside, client, until } = inbox;
  outside.s3.errors.clear();
  for (const { slug } of filled) {
    const raw = letter(`${slug}-missing`, desk(slug), `Missing ${slug}`);
    outside.put(`${slug}-missing`, raw, 120);
  }
  // All of the settings, the secret as the mask the API shows: the stored one must stay.
  await client.update((current) => ({ ...current, "inbox.s3_keep_days": KEEP_DAYS }));
  equal((await client.read())["inbox.s3_keep_days"], KEEP_DAYS, "inbox.s3_keep_days");
  let checked = "";
  await until("the check of the connection", async () => {
    checked = await call<string>("POST", "/api/instance/inbox/check");
    // The sweep that the settings started lists the bucket first.
    return !checked.includes("still in progress");
  });
  match(
    checked,
    /^S3 listed the bucket and read an object successfully\./,
    "the stored S3 credentials",
  );
  for (const project of filled) {
    await usesProject(inbox, project);
  }
  await until("the discarded originals gone from S3", () =>
    filled.every(({ slug }) => !outside.s3.objects.has(`${PREFIX}${slug}-stuck`)),
  );

  const { public_key: key } = await call<{ public_key: string }>("GET", "/api/instance/push/key");
  const [record] = await call<Array<PushSubscriptionRecord>>("GET", DEVICES);
  deepStrictEqual(
    await call("POST", `${DEVICES}/${must(record, "device").uuid}/test`),
    { accepted: true, error: null },
    "a test notification",
  );
  // Each refusal doubled the wait: a slow previous release had time for three, two minutes.
  const all = () => queuedPushes(outside, pushed).length >= filled.length;
  await until("the queued notifications", all, 150_000);
  for (const request of outside.push.received.slice(pushed)) {
    equal(vapid(request).key, key, "the key that signs notifications");
  }
}

async function usesProject(inbox: Inbox, project: FilledInbox) {
  const { call, outside, sink, arrives, until } = inbox;
  const { slug, box, folder } = project;
  const message = async (uuid: string) =>
    must((await inbox.thread(slug, uuid)).messages[0], "message").uuid;

  // S3 gives these again. One came with a notice, and the other is found by the sweep.
  for (const name of ["late", "missing"]) {
    const title = `${name === "late" ? "Late" : "Missing"} ${slug}`;
    const { uuid } = await arrives(slug, title);
    const raw = await inbox.client.call(at(slug, `/messages/${await message(uuid)}/raw`));
    equal(await raw.text(), letter(`${slug}-${name}`, desk(slug), title), `the source of ${title}`);
  }
  // An address for mail that had none.
  await call("PUT", at(slug, `/mailboxes/${box.uuid}`), {
    aliases: [...box.aliases, { address: stranger(slug), display_name: "" }],
  });
  await arrives(slug, `Stranger ${slug}`);

  // An answer to a mail of the previous release, by the id SES gave that mail.
  const again = letter(`${slug}-again`, billing(slug), "Again", [
    `In-Reply-To: ${seen(sesId(slug, "answer"))}`,
  ]);
  await inbox.receive(`${slug}-again`, [billing(slug)], again);
  await until("a new answer in its old conversation", async () => {
    const { messages } = await inbox.thread(slug, project.question);
    return messages.length === 4;
  });

  // The drafts of the previous release, with the files of what they forward.
  for (const draft of [project.reply, project.forward]) {
    equal((await inbox.send(slug, draft)).status, "sent", "a draft of the previous release");
  }
  const mails = await Promise.all(
    sink.messages
      .filter(({ from }) => from === desk(slug))
      .slice(-2)
      .map(({ data }) => PostalMime.parse(data)),
  );
  deepStrictEqual(
    mails.map(({ subject, from, html, text: plain, attachments }) => [
      subject,
      from?.name,
      html,
      plain,
      attachments
        .filter((file) => file.disposition === "attachment")
        .map((file) => [file.filename, Buffer.from(asBody<ArrayBuffer>(file.content)).equals(PDF)]),
    ]),
    [
      ["Re: Invoice", `Desk ${slug}`, `<div>${BODY}</div>`, WORD, []],
      ["Fwd: Invoice", `Desk ${slug}`, `<div>${BODY}</div>`, WORD, [["offer.pdf", true]]],
    ],
    "the drafts as they were sent",
  );
  equal(mails[0]?.inReplyTo, `<${slug}-invoice@example.net>`, "what the answer answers");
  // Sent before the upgrade: asking again sends nothing (`inboxMail` counts).
  const repeated = await call<Message>("POST", at(slug, `/drafts/${project.answer}/send`), {
    revision: 1,
    attachments: [],
  });
  equal(repeated.status, "sent", "an answer that was sent before");
  await inbox.reports(slug, "answer", "Bounce", "Re: Question", bounced("jan@example.net"));
  const { messages } = await inbox.thread(slug, project.question);
  equal(
    messages.find(({ uuid }) => uuid === project.answer)?.status,
    "bounced",
    "an old answer that bounced after the upgrade",
  );

  // Mail that is known, also when it was deleted for good, comes again under another SES id.
  const known = withFiles(`${slug}-question`, desk(slug), "Question");
  await inbox.receive(`${slug}-question-2`, [desk(slug)], known);
  const deleted = letter(`${slug}-gone`, desk(slug), "Gone");
  await inbox.receive(`${slug}-gone-2`, [desk(slug)], deleted);
  await inbox.receive(`${slug}-last`, [desk(slug)], letter(`${slug}-last`, desk(slug), "Last"));
  await arrives(slug, "Last");
  equal((await inbox.thread(slug, project.question)).messages.length, 4, "a repeated message");
  for (const view of ["inbox", "archive", "spam", "trash"]) {
    const titles = (await inbox.threads(slug, view)).map(({ subject }) => subject);
    ok(!titles.includes("Gone"), `mail deleted for good is in ${view} again`);
  }

  folder.count++;
  try {
    const job = await inbox.imports(slug, box, project.mailHost.port);
    const { status, imported, duplicates } = await inbox.imported(slug, job.uuid);
    deepStrictEqual(
      { status, imported, duplicates },
      { status: "completed", imported: 1, duplicates: 3 },
      "an import after the upgrade",
    );
  } finally {
    folder.count--;
  }
  ok(outside.s3.objects.has(`${PREFIX}${slug}-invoice`), "a kept original");
}
