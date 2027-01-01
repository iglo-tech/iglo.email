// The inbox API of src/inbox/types.ts in memory, with the built app and its production headers
// (docs/design/16-inbox.md, sections 7 to 9). For web/inbox development and its browser tests:
//
//   bun test/inbox/mock-server.ts [port]     prints its origin; the port is free by default
//
// POST /mock/<action> drives what a server does by itself: new mail, another window's edit, a send
// that fails, a slow or failing API. See `controls`.
import { shownMarkup } from "@/inbox/render";
import { linksOf, senderReport } from "@/inbox/sender";
import type { SenderReport } from "@/inbox/types";
import type {
  Address,
  Alias,
  Attachment,
  Draft,
  DraftCreate,
  DraftFields,
  DraftSend,
  DraftUpdate,
  Folder,
  ImapImportInput,
  ImportJob,
  InboxSummary,
  Mailbox,
  MailboxInput,
  Message,
  MessageStatus,
  PushSubscriptionInput,
  PushSubscriptionRecord,
  SignOutInput,
  Thread,
  ThreadsPatch,
  ThreadSummary,
  UnroutedMessage,
  WaitingMessage,
  View,
} from "@/inbox/types";
import { createInboxApp } from "@/inbox/app";
import { ADDRESS_MOVED } from "@/inbox/types";
import { projects as seed, unrouted as seedUnrouted } from "@/test/inbox/fixtures";
import type { SeedProject } from "@/test/inbox/fixtures";
import { asBody } from "@/test/read-body";

const CSRF = "mock-csrf-token";
/** Revisions only ever go up; the app must not count on the next number. */
const SKIP = 3;
/** The uuid of the draft the server starts with. */
const SEED_DRAFT = "5eed0000-0000-4000-8000-000000000001";

interface StoredMessage {
  readonly uuid: string;
  threadUuid: string;
  readonly mailboxUuid: string;
  readonly direction: "inbound" | "outbound";
  status: MessageStatus;
  detail: string;
  refused: Array<{ address: string; reason: string }>;
  read: boolean;
  from: Address;
  to: ReadonlyArray<Address>;
  replyToAddresses?: ReadonlyArray<Address> | undefined;
  cc: ReadonlyArray<Address>;
  bcc: ReadonlyArray<Address>;
  readonly deliveredTo: string;
  subject: string;
  at: string;
  text: string;
  html: string;
  check: SenderReport["level"];
  virus: boolean;
  files: Array<Attachment & { data?: Uint8Array<ArrayBuffer> }>;
  resendDraft: string | null;
  revision: number;
  replyTo: string | null;
  forward: string | null;
}

interface StoredThread {
  readonly uuid: string;
  mailboxUuid: string;
  readonly subject: string;
  folder: Folder;
  starred: boolean;
}

interface StoredProject {
  readonly slug: string;
  readonly name: string;
  version: number;
  mailboxes: Array<Mailbox>;
  readonly threads: Map<string, StoredThread>;
  readonly messages: Map<string, StoredMessage>;
  jobs: Array<ImportJob>;
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = "invalid_request",
  ) {
    super(message);
  }
}

const missing = (what: string) => new Refusal(404, `${what} not found`, "not_found");

const plain = (html: string) =>
  html
    .replaceAll(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replaceAll(/<[^>]*>/g, " ")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replaceAll(/\s+/g, " ")
    .trim();

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const folded = (text: string) =>
  text
    .normalize("NFD")
    .replaceAll(/\p{M}/gu, "")
    .replaceAll("ł", "l")
    .replaceAll("Ł", "L")
    .toLowerCase();

const removed =
  "script,iframe,frame,object,embed,form,input,button,base,link,meta,svg,math,template,noscript,noembed,noframes,xmp,plaintext,textarea,title";

/** Enough of the server's sanitizer (B192c) for hostile fixtures; the frame's policy is the rest. */
/**
 * For the frame's document only. Quotes, drafts and signatures go out as they came in, though the
 * real server cleans them too: the app must hold alone.
 */
function sanitize(html: string): string {
  return new HTMLRewriter()
    .on(removed, {
      element(element) {
        element.remove();
      },
    })
    .on("*", {
      element(element) {
        for (const [name, value] of element.attributes) {
          const link = name === "href" && !/^(https?|mailto|tel):/i.test(value.trim());
          if (name.startsWith("on") || link) {
            element.removeAttribute(name);
          }
        }
        if (element.tagName === "a") {
          element.setAttribute("target", "_blank");
          element.setAttribute("rel", "noopener noreferrer");
        }
      },
    })
    .transform(html);
}

function document(message: StoredMessage, images: boolean): Response {
  const nonce = crypto.randomUUID();
  const isText = !message.html;
  const body = isText
    ? `<div class="text">${escapeHtml(message.text).replaceAll(/https?:\/\/[^\s<]+/g, (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)}</div>`
    : sanitize(message.html);
  const style = isText
    ? ":root{color-scheme:light dark}body{margin:0;font:15px/1.6 system-ui,sans-serif}.text{white-space:pre-wrap;overflow-wrap:anywhere}a{color:light-dark(#1d4ed8,#7ab0ff)}"
    : ":root{color-scheme:light}body{margin:0;background:#fff;color:#1a1a1a;font:15px/1.6 system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%}@media(prefers-color-scheme:dark){body{padding:16px}}";
  const script = `const send=()=>parent.postMessage({type:"iglo-inbox-height",height:Math.ceil(document.documentElement.getBoundingClientRect().height),blank:false},"*");new ResizeObserver(send).observe(document.documentElement);addEventListener("load",send);send()`;
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style nonce="${nonce}">${style}</style></head><body>${body}<script nonce="${nonce}">${script}</script></body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:${images ? " https:" : ""}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    },
  );
}

const bodyText = (message: StoredMessage) => message.text || plain(message.html);

function load(source: SeedProject, start: number): StoredProject {
  const project: StoredProject = {
    slug: source.slug,
    name: source.name,
    version: 1,
    mailboxes: source.mailboxes.map((mailbox, index) => ({
      uuid: crypto.randomUUID(),
      address: mailbox.address,
      display_name: mailbox.name,
      signature_html: mailbox.signature ?? "",
      is_default: index === 0,
      catch_all_domain: mailbox.catchAll ?? null,
      aliases: (mailbox.aliases ?? []).map((alias) => ({
        address: alias.address,
        display_name: alias.name,
      })),
      unread_count: 0,
      thread_count: 0,
    })),
    threads: new Map(),
    messages: new Map(),
    jobs: [],
  };
  for (const item of source.threads) {
    const mailbox = project.mailboxes.find((entry) => entry.address === item.mailbox);
    if (!mailbox) {
      throw new Error(`No mailbox ${item.mailbox}`);
    }
    const uuid = item.key ? `${source.slug}-${item.key}` : crypto.randomUUID();
    project.threads.set(uuid, {
      uuid,
      mailboxUuid: mailbox.uuid,
      subject: item.subject,
      folder: item.folder ?? "inbox",
      starred: item.starred ?? false,
    });
    for (const [index, message] of item.messages.entries()) {
      const id =
        message.status === "draft"
          ? SEED_DRAFT
          : message.key
            ? `${source.slug}-${message.key}-message`
            : item.key
              ? `${uuid}-${index}`
              : crypto.randomUUID();
      const outbound = message.from.address === mailbox.address;
      project.messages.set(id, {
        uuid: id,
        threadUuid: uuid,
        mailboxUuid: mailbox.uuid,
        direction:
          outbound && (!message.check || message.check === "verified") ? "outbound" : "inbound",
        status: message.status ?? (outbound && !message.check ? "sent" : "received"),
        detail: message.detail ?? "",
        refused: [...(message.refused ?? [])],
        read: !message.unread,
        from: message.from,
        to: message.to,
        cc: message.cc ?? [],
        replyToAddresses: message.replyTo,
        bcc: message.bcc ?? [],
        deliveredTo: outbound ? "" : mailbox.address,
        subject: index > 0 ? `Re: ${item.subject}` : item.subject,
        at: new Date(start - message.ago * 60_000).toISOString(),
        text: message.text ?? "",
        html: message.html ?? "",
        check: message.check ?? "verified",
        virus: message.virus ?? false,
        files: (message.files ?? []).map((file, position) => ({
          uuid: `${id}-file-${position}`,
          filename: file.name,
          content_type: file.type,
          size: file.size,
        })),
        resendDraft: null,
        revision: 1,
        replyTo: null,
        forward: null,
      });
    }
  }
  return project;
}

function messagesOf(project: StoredProject, thread: string): Array<StoredMessage> {
  return [...project.messages.values()]
    .filter((message) => message.threadUuid === thread)
    .sort((a, b) => a.at.localeCompare(b.at));
}

function summarize(project: StoredProject, thread: StoredThread): ThreadSummary {
  const all = messagesOf(project, thread.uuid);
  const real = all.filter((message) => message.status !== "draft");
  const draft = all.findLast((message) => message.status === "draft");
  const last = real.at(-1) ?? draft;
  const people = new Map<string, Address>();
  for (const message of real) {
    if (!people.has(message.from.address)) {
      people.set(message.from.address, message.from);
    }
  }
  const sent = real.findLast((message) => message.direction === "outbound");
  return {
    uuid: thread.uuid,
    mailbox_uuid: thread.mailboxUuid,
    subject: thread.subject,
    snippet: last ? bodyText(last).replaceAll(/\s+/g, " ").slice(0, 160) : "",
    participants: [...people.values()].slice(0, 10),
    recipients: (sent?.to ?? []).slice(0, 10),
    folder: thread.folder,
    unread_count: real.filter((message) => !message.read).length,
    is_starred: thread.starred,
    message_count: real.length,
    has_attachments: real.some((message) => message.files.length > 0),
    last_message_at: last?.at ?? "",
    draft_uuid: draft?.uuid ?? null,
    send_problem:
      sent?.status === "failed" || sent?.status === "unknown" || sent?.status === "bounced"
        ? sent.status
        : sent?.status === "sent" && sent.refused.length > 0
          ? "refused"
          : null,
  };
}

function draftRow(project: StoredProject, message: StoredMessage): ThreadSummary | undefined {
  const thread = project.threads.get(message.threadUuid);
  return (
    thread && {
      ...summarize(project, thread),
      subject: message.subject,
      snippet: bodyText(message).replaceAll(/\s+/g, " ").slice(0, 160),
      recipients: message.to,
      last_message_at: message.at,
      draft_uuid: message.uuid,
      has_attachments: message.files.length > 0,
    }
  );
}

const CHECKS: Record<SenderReport["level"], Parameters<typeof senderReport>[1]> = {
  forged: { spf: "FAIL", dkim: "GRAY", dmarc: "FAIL" },
  suspicious: { spf: "PASS", dkim: "PASS", dmarc: "PASS" },
  unverified: { spf: "FAIL", dkim: "FAIL", dmarc: "GRAY" },
  unconfirmed: { spf: "PASS", dkim: "PASS", dmarc: "GRAY" },
  verified: { spf: "PASS", dkim: "PASS", dmarc: "PASS" },
  unchecked: {},
};
const reportOf = (
  level: SenderReport["level"],
  from: Address,
  replyTo: ReadonlyArray<Address> = [],
): SenderReport => senderReport({ from, reply_to: replyTo }, CHECKS[level]);

function wire(message: StoredMessage): Message {
  return {
    uuid: message.uuid,
    thread_uuid: message.threadUuid,
    mailbox_uuid: message.mailboxUuid,
    direction: message.direction,
    status: message.status,
    status_detail: message.detail,
    refused: message.refused,
    is_read: message.read,
    from: message.from,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    reply_to: message.replyToAddresses ?? [],
    delivered_to: message.deliveredTo,
    subject: message.subject,
    snippet: bodyText(message).replaceAll(/\s+/g, " ").slice(0, 160),
    message_at: message.at,
    has_remote_images: /(src|url)\s*[=(]\s*["']?https:/i.test(message.html),
    sender: reportOf(message.check, message.from, message.replyToAddresses),
    has_virus: message.virus,
    has_dangerous_attachment: false,
    filter_hits: [],
    attachments: message.files.map(({ data: _, ...file }) => file),
    resend_draft_uuid: message.resendDraft,
    sent_revision:
      message.direction === "inbound" || message.status === "draft" ? null : message.revision,
  };
}

const people = (list: ReadonlyArray<Address>) =>
  folded(list.map((item) => `${item.name} ${item.address}`).join(" "));

function matches(project: StoredProject, thread: StoredThread, query: string): boolean {
  const messages = messagesOf(project, thread.uuid);
  const words = query.match(/(?:\w+:)?"[^"]*"|\S+/g) ?? [];
  return words.every((word) => {
    const [, operator, quoted = ""] = /^(?:(\w+):)?(.*)$/s.exec(word) ?? [];
    const value = folded(quoted.replaceAll('"', ""));
    switch (operator) {
      case "from":
        return messages.some((message) => people([message.from]).includes(value));
      case "to":
        return messages.some((message) =>
          people([...message.to, ...message.cc, ...message.bcc]).includes(value),
        );
      case "subject":
        return folded(thread.subject).includes(value);
      case "has":
        return messages.some((message) => message.files.length > 0);
      case "is":
        return messages.some((message) => !message.read);
      case "before":
        return messages.some((message) => message.at < value);
      case "after":
        return messages.some((message) => message.at >= value);
      default: {
        const text = folded(word.replaceAll('"', ""));
        return messages.some((message) =>
          folded(
            `${message.subject} ${bodyText(message)} ${message.from.name} ${message.from.address} ${message.to.map((item) => `${item.name} ${item.address}`).join(" ")}`,
          ).includes(text),
        );
      }
    }
  });
}

function inView(project: StoredProject, thread: StoredThread, view: View | "any"): boolean {
  const drafts = messagesOf(project, thread.uuid).every((message) => message.status === "draft");
  switch (view) {
    case "any":
      return thread.folder !== "spam" && thread.folder !== "trash";
    case "sent":
      return (
        thread.folder !== "spam" &&
        thread.folder !== "trash" &&
        messagesOf(project, thread.uuid).some(
          (message) => message.direction === "outbound" && message.status !== "draft",
        )
      );
    case "starred":
      return thread.starred && thread.folder !== "spam" && thread.folder !== "trash";
    default:
      return thread.folder === view && !drafts;
  }
}

/** What a POST to /mock/<action> does. Answers come back as JSON. */
interface Faults {
  /** The state the next sends reach instead of `sent`, first to last. */
  sends: Array<
    | { status: MessageStatus; detail: string; refused?: StoredMessage["refused"] }
    | { refuse: string }
  >;
  /** API requests whose path contains `path` answer `status` while `times` is above 0. */
  fail: { path: string; status: number; times: number; method?: string } | undefined;
  delay: number;
}

const messageOf = (project: StoredProject, uuid: string) => {
  const message = project.messages.get(uuid);
  if (!message) {
    throw missing("Message");
  }
  return message;
};

const changed = (project: StoredProject) => {
  project.version++;
};

const draftOf = (project: StoredProject, uuid: string) => {
  const message = project.messages.get(uuid);
  if (message?.status !== "draft") {
    throw missing("Draft");
  }
  return message;
};

const unreadIn = (project: StoredProject, mailbox?: string) =>
  [...project.threads.values()].filter(
    (thread) =>
      thread.folder === "inbox" &&
      (!mailbox || thread.mailboxUuid === mailbox) &&
      summarize(project, thread).unread_count > 0,
  );

/** What a send and a deletion have in common: only the draft the writer saw. */
const checkSeen = (draft: StoredMessage, seen: DraftSend) => {
  const files = new Set(draft.files.map((item) => item.uuid));
  if (
    seen.revision !== draft.revision ||
    files.symmetricDifference(new Set(seen.attachments)).size > 0
  ) {
    throw new Refusal(409, "The draft was changed elsewhere", "conflict");
  }
};

const checkFileId = (id: string) => {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
    throw new Refusal(400, "This isn't an attachment id");
  }
};

const wireDraft = (message: StoredMessage): Draft => ({
  uuid: message.uuid,
  thread_uuid: message.threadUuid,
  mailbox: message.mailboxUuid,
  from: message.from.address,
  to: message.to,
  cc: message.cc,
  bcc: message.bcc,
  subject: message.subject,
  html: message.html,
  revision: message.revision,
  reply_to_message: message.replyTo,
  forward_message: message.forward,
  attachments: wire(message).attachments,
  updated_at: message.at,
});

const sender = (project: StoredProject, fields: DraftFields): Address => {
  const mailbox = project.mailboxes.find((item) => item.uuid === fields.mailbox);
  if (mailbox?.address === fields.from) {
    return { name: mailbox.display_name, address: mailbox.address };
  }
  const alias = mailbox?.aliases.find((item) => item.address === fields.from);
  if (!alias) {
    throw new Refusal(400, "Choose an address of this mailbox to send from");
  }
  return { name: alias.display_name, address: alias.address };
};

const listThreads = (project: StoredProject, params: URLSearchParams) => {
  const mailbox = params.get("mailbox");
  const identity = params.get("identity");
  const selected = (address: string) =>
    !identity || (identity.startsWith("@") ? address.endsWith(identity) : address === identity);
  const query = params.get("q")?.trim() ?? "";
  const named = asBody<View | null>(params.get("view"));
  const limit = Number(params.get("limit") ?? 50);
  let rows: Array<ThreadSummary>;
  if (named === "drafts") {
    rows = [...project.messages.values()].flatMap((message) => {
      const row =
        message.status === "draft" && selected(message.from.address)
          ? draftRow(project, message)
          : undefined;
      return row ? [row] : [];
    });
  } else {
    const view = named ?? (query ? "any" : "inbox");
    rows = [...project.threads.values()].flatMap((thread) => {
      if (!inView(project, thread, view) || (query && !matches(project, thread, query))) {
        return [];
      }
      if (
        identity &&
        !messagesOf(project, thread.uuid).some((message) =>
          message.direction === "inbound"
            ? view !== "sent" && selected(message.deliveredTo)
            : message.status !== "draft" && selected(message.from.address),
        )
      ) {
        return [];
      }
      const row = summarize(project, thread);
      return row.message_count > 0 ? [row] : [];
    });
  }
  rows = rows
    .filter((row) => !mailbox || row.mailbox_uuid === mailbox)
    .sort((a, b) => b.last_message_at.localeCompare(a.last_message_at));
  const from = Number(params.get("before") ?? 0);
  const threads = rows.slice(from, from + limit);
  return { threads, next: from + limit < rows.length ? String(from + limit) : null };
};

const addresses = (project: StoredProject, query: string) => {
  const own = new Set(
    project.mailboxes.flatMap((item) => [item.address, ...item.aliases.map((a) => a.address)]),
  );
  const found = new Map<string, Address>();
  const newest = [...project.messages.values()].sort((a, b) => b.at.localeCompare(a.at));
  for (const message of newest) {
    for (const item of [message.from, ...message.to, ...message.cc]) {
      if (!own.has(item.address) && !found.has(item.address)) {
        found.set(item.address, item);
      }
    }
  }
  return [...found.values()]
    .filter((item) => folded(`${item.name} ${item.address}`).includes(folded(query)))
    .slice(0, 8);
};

const noLongerWaiting = "The message is no longer waiting or is being processed.";

const SIGN_IN_MS = 300;

/** Where an import stays that goes on until it is cancelled: in its second folder. */
const HELD_AT = 500;

/** A running job as of now. One that will be refused already carries its `error`. */
const advanced = (job: ImportJob, isHeld: boolean): ImportJob => {
  if (job.status !== "running") {
    return job;
  }
  const started = Date.parse(job.created_at);
  const elapsed = Date.now() - started - SIGN_IN_MS;
  if (elapsed < 0 || job.error) {
    const isOver = elapsed >= 0;
    return {
      ...job,
      folders: [],
      skipped_folders: [],
      error: isOver ? job.error : "",
      status: isOver ? "failed" : "running",
      finished_at: isOver ? new Date(started + SIGN_IN_MS).toISOString() : null,
    };
  }
  const sizes = [420, 180, 1310];
  const all = sizes.reduce((sum, size) => sum + size, 0);
  let budget = Math.min(Math.floor(elapsed / 4), isHeld ? HELD_AT : all);
  const folders = job.folders.map((folder, index) => {
    if (folder.skip_reason !== undefined) {
      return { ...folder, total: 37 };
    }
    const total = sizes[index] ?? 0;
    const processed = Math.min(total, budget);
    budget -= processed;
    return { ...folder, total: processed > 0 || index === 0 ? total : null, processed };
  });
  const processed = folders.reduce((sum, folder) => sum + folder.processed, 0);
  const done = processed >= all;
  return {
    ...job,
    folders,
    skipped: processed > 600 ? 3 : 0,
    imported: Math.max(0, processed - Math.min(processed, 12) - (processed > 600 ? 5 : 0)),
    duplicates: Math.min(processed, 12),
    failed: processed > 600 ? 2 : 0,
    failures:
      processed > 600
        ? [
            { folder: "Archive", uid: 211, reason: "Metadata unavailable" },
            { folder: "Archive", uid: 846, reason: "Source download failed" },
          ]
        : [],
    status: done ? "completed" : "running",
    finished_at: done ? new Date(started + SIGN_IN_MS + all * 4).toISOString() : null,
  };
};

const file = (name: string, type: string, data: Uint8Array<ArrayBuffer>) =>
  new Response(data, {
    headers: {
      "Content-Type": /^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain)$/.test(type)
        ? type
        : "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Content-Security-Policy": "sandbox",
      "X-Content-Type-Options": "nosniff",
    },
  });

const answer = (data: unknown) =>
  data === undefined ? new Response(null, { status: 204 }) : Response.json({ data });

const mailboxesOf = (project: StoredProject): Array<Mailbox> =>
  project.mailboxes.map((mailbox) => ({
    ...mailbox,
    unread_count: unreadIn(project, mailbox.uuid).length,
    thread_count: [...project.threads.values()].filter(
      (thread) => thread.mailboxUuid === mailbox.uuid,
    ).length,
  }));

const createDraft = (project: StoredProject, input: DraftCreate): StoredMessage => {
  const known = input.uuid ? project.messages.get(input.uuid) : undefined;
  if (known) {
    return draftOf(project, known.uuid);
  }
  const source = input.reply_to_message ?? input.forward_message;
  const original = source ? messageOf(project, source) : undefined;
  const uuid = input.uuid ?? crypto.randomUUID();
  const threadUuid = input.reply_to_message && original ? original.threadUuid : crypto.randomUUID();
  if (!project.threads.has(threadUuid)) {
    project.threads.set(threadUuid, {
      uuid: threadUuid,
      mailboxUuid: input.mailbox,
      subject: input.subject,
      folder: "archive",
      starred: false,
    });
  }
  const draft: StoredMessage = {
    uuid,
    threadUuid,
    mailboxUuid: input.mailbox,
    direction: "outbound",
    status: "draft",
    detail: "",
    refused: [],
    read: true,
    from: sender(project, input),
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    deliveredTo: "",
    subject: input.subject,
    at: new Date().toISOString(),
    text: "",
    html: input.html,
    check: "unchecked",
    virus: false,
    files:
      input.forward_message && original
        ? original.files.map((file) => ({ ...file, uuid: crypto.randomUUID() }))
        : [],
    resendDraft: null,
    revision: 1,
    replyTo: input.reply_to_message ?? null,
    forward: input.forward_message ?? null,
  };
  project.messages.set(uuid, draft);
  changed(project);
  return draft;
};

export function startMockServer(port = 0) {
  const start = Date.now();
  const projects = new Map(seed.map((project) => [project.slug, load(project, start)]));
  /** By draft: a removed file doesn't come back with an upload that arrives late. */
  const removedFiles = new Map<StoredMessage, Set<string>>();
  /** The draft's attachment with this id, if it has one. An id that can't be its any more is 409. */
  const heldFile = (
    project: StoredProject,
    draft: StoredMessage,
    id: string,
  ): Attachment | undefined => {
    const isUsed = [...project.messages.values()].some(
      (message) => message !== draft && message.files.some((item) => item.uuid === id),
    );
    if (isUsed) {
      throw new Refusal(409, "This attachment id is used by another message", "conflict");
    }
    if (removedFiles.get(draft)?.has(id)) {
      throw new Refusal(409, "This attachment was removed", "conflict");
    }
    return wire(draft).attachments.find((item) => item.uuid === id);
  };
  let unrouted: Array<UnroutedMessage> = seedUnrouted.map((message, index) => ({
    id: index + 1,
    from: message.from,
    sender: reportOf("unverified", message.from),
    subject: message.subject,
    recipients: message.recipients,
    received_at: new Date(start - message.ago * 60_000).toISOString(),
  }));
  let waiting: Array<WaitingMessage> = [];
  let devices: Array<PushSubscriptionRecord & { endpoint: string }> = [
    {
      uuid: crypto.randomUUID(),
      label: "Safari on iPhone",
      created_at: new Date(start - 40 * 86_400_000).toISOString(),
      last_success_at: new Date(start - 42 * 60_000).toISOString(),
      last_error: null,
      endpoint: "https://push.example/phone",
    },
  ];
  let isNextImportHeld = false;
  const heldImports = new Set<string>();
  const advance = (job: ImportJob) => advanced(job, heldImports.has(job.uuid));
  const faults: Faults = { sends: [], fail: undefined, delay: 0 };
  let receiving = true;
  let signedIn = true;
  const inbox = createInboxApp(
    { session: () => (signedIn ? { id: "mock", csrf: CSRF } : null) },
    "http://127.0.0.1",
  );

  const projectOf = (slug: string) => {
    const project = projects.get(slug);
    if (!project) {
      throw missing("Project");
    }
    return project;
  };

  const claim = (address: string, except?: string) => {
    for (const project of projects.values()) {
      for (const mailbox of project.mailboxes) {
        const held = [mailbox.address, ...mailbox.aliases.map((alias) => alias.address)];
        if (mailbox.uuid !== except && held.includes(address)) {
          throw new Refusal(409, `${address} is already used by ${project.name}`, "conflict");
        }
      }
    }
  };

  /** The message for the recipients no mailbox takes, with its reason, or nothing when all are served. */
  const withoutTaken = (message: UnroutedMessage): Array<UnroutedMessage> => {
    const mailboxes = [...projects.values()].flatMap((project) => project.mailboxes);
    const recipients = message.recipients.filter((recipient) => {
      // An address with a tag can be a mailbox of its own.
      const names = new Set([recipient, recipient.replace(/\+[^@]*@/, "@")]);
      return !mailboxes.some(
        (mailbox) =>
          names.has(mailbox.address) ||
          mailbox.aliases.some((alias: Alias) => names.has(alias.address)) ||
          mailbox.catch_all_domain === recipient.slice(recipient.lastIndexOf("@") + 1),
      );
    });
    return recipients.length === 0 ? [] : [{ ...message, recipients }];
  };

  const applyMailbox = (project: StoredProject, current: Mailbox, input: MailboxInput) => {
    for (const alias of input.aliases ?? []) {
      claim(alias.address, current.uuid);
    }
    const next: Mailbox = {
      ...current,
      display_name: input.display_name ?? current.display_name,
      signature_html: input.signature_html ?? current.signature_html,
      is_default: input.is_default ?? current.is_default,
      catch_all_domain:
        input.catch_all_domain === undefined ? current.catch_all_domain : input.catch_all_domain,
      aliases: input.aliases ?? current.aliases,
    };
    project.mailboxes = project.mailboxes.map((item) =>
      item.uuid === current.uuid
        ? next
        : { ...item, is_default: next.is_default ? false : item.is_default },
    );
    changed(project);
    // Mail for a new address is delivered by itself, unless the address changed hands.
    unrouted = unrouted.flatMap((message) =>
      message.reason?.includes(ADDRESS_MOVED) ? [message] : withoutTaken(message),
    );
    return next;
  };

  const projectApi = async (
    project: StoredProject,
    request: Request,
    path: string,
    params: URLSearchParams,
  ): Promise<unknown> => {
    const { method } = request;
    const [resource, uuid = "", action = "", child = ""] = path.split("/");
    const json = async <T>() => asBody<T>(await request.json());
    switch (`${method} ${resource}`) {
      case "GET mailboxes":
        return mailboxesOf(project);
      case "POST mailboxes": {
        const input = await json<MailboxInput>();
        const address = input.address?.trim().toLowerCase() ?? "";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
          throw new Refusal(400, "Enter a full email address");
        }
        claim(address);
        const mailbox: Mailbox = {
          uuid: crypto.randomUUID(),
          address,
          display_name: "",
          signature_html: "",
          is_default: project.mailboxes.length === 0,
          catch_all_domain: null,
          aliases: [],
          unread_count: 0,
          thread_count: 0,
        };
        project.mailboxes = [...project.mailboxes, mailbox];
        return applyMailbox(project, mailbox, input);
      }
      case "PUT mailboxes":
      case "DELETE mailboxes": {
        const mailbox = mailboxesOf(project).find((item) => item.uuid === uuid);
        if (!mailbox) {
          throw missing("Mailbox");
        }
        if (method === "PUT") {
          return applyMailbox(project, mailbox, await json<MailboxInput>());
        }
        if (
          project.jobs.some(
            (job) => job.mailbox_uuid === uuid && advance(job).status === "running",
          ) ||
          (mailbox.thread_count > 0 && params.get("delete_mail") !== "true")
        ) {
          throw new Refusal(409, "Mailbox in use", "conflict");
        }
        project.mailboxes = project.mailboxes.filter((item) => item.uuid !== uuid);
        for (const thread of project.threads.values()) {
          if (thread.mailboxUuid === uuid) {
            project.threads.delete(thread.uuid);
          }
        }
        changed(project);
        return undefined;
      }
      case "GET threads": {
        if (!uuid) {
          return listThreads(project, params);
        }
        const thread = project.threads.get(uuid);
        if (!thread) {
          throw missing("Thread");
        }
        const answer: Thread = {
          ...summarize(project, thread),
          messages: messagesOf(project, uuid).map(wire),
        };
        return answer;
      }
      case "PATCH threads": {
        const patch = await json<ThreadsPatch>();
        for (const id of patch.uuids) {
          const thread = project.threads.get(id);
          if (thread) {
            thread.folder = patch.folder ?? thread.folder;
            thread.starred = patch.starred ?? thread.starred;
            const received = messagesOf(project, id);
            if (patch.read === true) {
              for (const message of received) {
                message.read ||=
                  !patch.seen ||
                  patch.seen.some(
                    ({ uuid: seen, status, refused }) =>
                      seen === message.uuid &&
                      status === message.status &&
                      refused === message.refused.length,
                  );
              }
            } else if (patch.read === false) {
              const last = received.findLast((message) => message.direction === "inbound");
              if (last) {
                last.read = false;
              }
            }
          }
        }
        changed(project);
        return { changed: patch.uuids.length };
      }
      case "DELETE threads": {
        const { uuids } = await json<{ uuids: Array<string> }>();
        const known = uuids.filter((id) => project.threads.has(id));
        for (const id of known) {
          const folder = project.threads.get(id)?.folder;
          if (folder !== "trash" && folder !== "spam") {
            throw new Refusal(409, "Only mail in trash or spam can be deleted forever");
          }
          project.threads.delete(id);
        }
        changed(project);
        return { changed: known.length };
      }
      case "GET messages": {
        const message = messageOf(project, uuid);
        if (action === "document") {
          return document(message, params.get("images") === "1");
        }
        if (action === "links") {
          return linksOf(shownMarkup(message.html, message.text));
        }
        if (action === "quote") {
          return {
            html: message.html
              ? message.html
              : message.text
                  .split("\n")
                  .map((line) => `<p>${escapeHtml(line)}</p>`)
                  .join(""),
          };
        }
        if (message.virus) {
          throw new Refusal(403, "This message contains a virus");
        }
        const source = `From: ${message.from.name} <${message.from.address}>\r\nTo: ${message.to.map((item) => item.address).join(", ")}\r\nSubject: ${message.subject}\r\nDate: ${message.at}\r\nMessage-ID: <${message.uuid}@mail.example>\r\n\r\n${message.text || message.html}`;
        return file("message.eml", "message/rfc822", new TextEncoder().encode(source));
      }
      case "POST messages": {
        const message = messageOf(project, uuid);
        const known = message.resendDraft ? project.messages.get(message.resendDraft) : undefined;
        if (known) {
          return wireDraft(known);
        }
        const draft = createDraft(project, {
          mailbox: message.mailboxUuid,
          from: message.from.address,
          to: message.to,
          cc: message.cc,
          bcc: message.bcc,
          subject: message.subject,
          html:
            message.html ||
            message.text
              .split("\n")
              .map((line) => `<p>${escapeHtml(line)}</p>`)
              .join(""),
        });
        draft.threadUuid = message.threadUuid;
        draft.files = message.files.map((item) => ({ ...item, uuid: crypto.randomUUID() }));
        message.resendDraft = draft.uuid;
        return wireDraft(draft);
      }
      case "GET attachments": {
        for (const message of project.messages.values()) {
          const found = message.files.find((item) => item.uuid === uuid);
          if (found) {
            if (message.virus) {
              throw new Refusal(403, "This attachment contains a virus");
            }
            return file(found.filename, found.content_type, found.data ?? new Uint8Array(64));
          }
        }
        throw missing("Attachment");
      }
      case "GET contacts":
        return addresses(project, params.get("q") ?? "");
      case "GET drafts":
        return wireDraft(draftOf(project, uuid));
      case "PUT drafts": {
        if (action === "attachments") {
          checkFileId(child);
        }
        const draft = draftOf(project, uuid);
        if (action === "attachments") {
          const held = heldFile(project, draft, child);
          if (held) {
            return held;
          }
          const upload = (await request.formData()).get("file");
          if (!upload || typeof upload === "string") {
            throw new Refusal(400, "Choose a file");
          }
          const data = new Uint8Array(await upload.arrayBuffer());
          // The body took a while, and the draft can be gone or have the file by now.
          if (draftOf(project, uuid) !== draft) {
            throw missing("Draft");
          }
          const early = heldFile(project, draft, child);
          if (early) {
            return early;
          }
          const total = draft.files.reduce((sum, item) => sum + item.size, upload.size);
          if (total > 25 * 1024 * 1024) {
            throw new Refusal(413, "Attachments can be 25 MB together");
          }
          const added = {
            uuid: child,
            filename: upload.name,
            content_type: upload.type || "application/octet-stream",
            size: upload.size,
          };
          draft.files.push({ ...added, data });
          return added;
        }
        const input = await json<DraftUpdate>();
        if (input.revision !== draft.revision) {
          throw new Refusal(409, "This draft was changed elsewhere", "conflict");
        }
        Object.assign(draft, {
          mailboxUuid: input.mailbox,
          from: sender(project, input),
          to: input.to,
          cc: input.cc,
          bcc: input.bcc,
          subject: input.subject,
          html: input.html,
          revision: draft.revision + SKIP,
          at: new Date().toISOString(),
        });
        const thread = project.threads.get(draft.threadUuid);
        const inThread = [...project.messages.values()].filter(
          (message) => message.threadUuid === draft.threadUuid,
        );
        if (thread && inThread.length === 1) {
          thread.mailboxUuid = input.mailbox;
        }
        changed(project);
        return wireDraft(draft);
      }
      case "DELETE drafts": {
        if (action === "attachments") {
          checkFileId(child);
        }
        const draft = draftOf(project, uuid);
        if (action === "attachments") {
          draft.files = draft.files.filter((item) => item.uuid !== child);
          removedFiles.set(draft, new Set(removedFiles.get(draft)).add(child));
          return undefined;
        }
        checkSeen(draft, await json<DraftSend>());
        project.messages.delete(uuid);
        for (const message of project.messages.values()) {
          if (message.resendDraft === uuid) {
            message.resendDraft = null;
          }
        }
        changed(project);
        return undefined;
      }
      case "POST drafts": {
        if (!uuid) {
          return wireDraft(createDraft(project, await json<DraftCreate>()));
        }
        const message = messageOf(project, uuid);
        if (message.status === "draft") {
          checkSeen(message, await json<DraftSend>());
          if (message.to.length + message.cc.length + message.bcc.length === 0) {
            throw new Refusal(400, "Add at least one recipient");
          }
          const bad = [...message.to, ...message.cc, ...message.bcc].find((item) =>
            item.address.endsWith(".invalid"),
          );
          if (bad) {
            throw new Refusal(400, `${bad.address}: this domain can't receive mail`);
          }
          const outcome: Faults["sends"][number] = faults.sends.shift() ?? {
            status: "sent",
            detail: "",
          };
          if ("refuse" in outcome) {
            throw new Refusal(400, outcome.refuse);
          }
          message.status = outcome.status;
          message.detail = outcome.detail;
          message.refused = outcome.refused ?? [];
          const thread = project.threads.get(message.threadUuid);
          if (thread && (outcome.status !== "sent" || message.refused.length > 0)) {
            message.read = false;
            thread.folder = "inbox";
          }
          message.at = new Date().toISOString();
          for (const item of project.messages.values()) {
            if (item.resendDraft === uuid) {
              item.resendDraft = null;
            }
          }
          changed(project);
        }
        return wire(message);
      }
      case "POST import": {
        if (project.jobs.some((job) => advance(job).status === "running")) {
          throw new Refusal(409, "An import is running", "conflict");
        }
        const input = await json<ImapImportInput>();
        const port = input.port ?? 993;
        if (
          !input.username ||
          !input.password ||
          !(Number.isInteger(port) && port > 0 && port <= 65_535) ||
          !/^[a-zA-Z0-9.:-]+$/.test(input.host) ||
          (input.include ?? []).some((item) => item !== "drafts")
        ) {
          throw new Refusal(400, "Invalid IMAP import");
        }
        if (!project.mailboxes.some((mailbox) => mailbox.uuid === input.mailbox)) {
          throw missing("Mailbox");
        }
        const skipped = [
          {
            name: "Spam",
            skip_reason:
              "Move messages you want to keep to another folder and run the import again.",
          },
          ...(input.include?.includes("drafts")
            ? []
            : [
                {
                  name: "Drafts",
                  skip_reason: "Include drafts to import this folder as received mail in archive.",
                },
              ]),
        ];
        const job: ImportJob = {
          uuid: crypto.randomUUID(),
          mailbox_uuid: input.mailbox,
          status: "running",
          host: input.host,
          username: input.username,
          folders: [{ name: "Inbox" }, { name: "Sent" }, { name: "Archive" }, ...skipped].map(
            (folder) => ({ ...folder, total: null, processed: 0 }),
          ),
          skipped_folders: skipped.map((folder) => folder.name),
          skipped: 0,
          imported: 0,
          duplicates: 0,
          failed: 0,
          failures: [],
          // A wrong password ends the job, as on the server, and not this request.
          error: input.password === "wrong" ? "IMAP authentication failed" : "",
          created_at: new Date().toISOString(),
          finished_at: null,
        };
        if (isNextImportHeld) {
          heldImports.add(job.uuid);
          isNextImportHeld = false;
        }
        project.jobs = [job, ...project.jobs];
        return advance(job);
      }
      case "GET import": {
        const jobs = project.jobs.map(advance);
        const job = jobs.find((item) => item.uuid === action);
        if (action && !job) {
          throw missing("Import");
        }
        return job ?? jobs.slice(0, 20);
      }
      case "DELETE import": {
        const job = project.jobs.map(advance).find((item) => item.uuid === action);
        if (!job) {
          throw missing("Import");
        }
        // One that is over stays as it ended.
        const ended: ImportJob =
          job.status === "running"
            ? { ...job, status: "cancelled", finished_at: new Date().toISOString() }
            : job;
        project.jobs = project.jobs.map((item) => (item.uuid === action ? ended : item));
        return ended;
      }
      default:
        throw missing("Endpoint");
    }
  };

  const summary = (): InboxSummary => {
    const list = [...projects.values()];
    const unread = list.map((project) => unreadIn(project));
    return {
      receiving,
      unread: unread.reduce((sum, threads) => sum + threads.length, 0),
      projects: list.map((project, index) => ({
        slug: project.slug,
        name: project.name,
        unread: unread[index]?.length ?? 0,
        version: String(project.version),
      })),
      threads: list
        .flatMap((project, index) =>
          (unread[index] ?? []).map((thread) => ({
            ...summarize(project, thread),
            project: project.slug,
          })),
        )
        .sort((a, b) => b.last_message_at.localeCompare(a.last_message_at))
        .slice(0, 20),
      waiting: waiting.length,
      unrouted: unrouted.length,
      kept: 0,
    };
  };

  const waitingUnrouted = (id: string) => {
    const message = unrouted.find((item) => item.id === Number(id));
    if (!message) {
      throw new Refusal(409, noLongerWaiting);
    }
    return message;
  };

  const instanceApi = async (request: Request, path: string): Promise<unknown> => {
    const [area, resource, id = "", action = ""] = path.split("/");
    switch (`${request.method} ${area}/${resource}`) {
      case "GET inbox/summary":
        return summary();
      case "GET inbox/unrouted": {
        if (action === "document") {
          const message = waitingUnrouted(id);
          const script = `const send=()=>parent.postMessage({type:"iglo-inbox-height",height:Math.ceil(document.documentElement.getBoundingClientRect().height),blank:false},"*");new ResizeObserver(send).observe(document.documentElement);addEventListener("load",send);send()`;
          return new Response(
            `<!doctype html><html><head><meta charset="utf-8"><script>${script}</script></head><body><p>Undelivered body for ${escapeHtml(message.subject)}</p></body></html>`,
            { headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        }
        if (action === "raw") {
          const message = waitingUnrouted(id);
          const source = `From: ${message.from.name} <${message.from.address}>\r\nTo: ${message.recipients.join(", ")}\r\nSubject: ${message.subject}\r\n\r\nUndelivered body`;
          return file("message.eml", "message/rfc822", new TextEncoder().encode(source));
        }
        if (action === "links") {
          waitingUnrouted(id);
          return { hosts: [{ host: "pay.elsewhere.example", count: 2 }], disguised: [] };
        }
        if (id) {
          waitingUnrouted(id);
          return {
            sender: reportOf("unverified", waitingUnrouted(id).from),
            has_virus: false,
            has_remote_images: false,
            attachments: [
              { filename: "oak-samples.pdf", content_type: "application/pdf", size: 2048 },
            ],
          };
        }
        return unrouted;
      }
      case "POST inbox/unrouted": {
        const message = waitingUnrouted(id);
        const rest = withoutTaken(message);
        unrouted = unrouted.flatMap((item) => (item === message ? rest : [item]));
        return { delivered: rest.length === 0 };
      }
      case "DELETE inbox/unrouted": {
        const message = waitingUnrouted(id);
        unrouted = unrouted.filter((item) => item !== message);
        return undefined;
      }
      case "GET inbox/waiting":
        return waiting;
      case "DELETE inbox/waiting":
        if (!waiting.some((item) => item.id === Number(id))) {
          throw new Refusal(409, noLongerWaiting);
        }
        waiting = waiting.filter((item) => item.id !== Number(id));
        return undefined;
      case "GET push/key": {
        const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
          "sign",
          "verify",
        ]);
        const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
        return { public_key: Buffer.from(raw).toString("base64url") };
      }
      case "GET push/subscriptions":
        return devices.map(({ endpoint: _, ...device }) => device);
      case "POST push/subscriptions": {
        if (action === "test") {
          return { accepted: true, error: null };
        }
        const input = asBody<PushSubscriptionInput>(await request.json());
        const known = devices.find((item) =>
          [input.endpoint, input.old_endpoint].includes(item.endpoint),
        );
        if (input.refresh && !known) {
          throw missing("Subscription");
        }
        const device = {
          uuid: known?.uuid ?? crypto.randomUUID(),
          label: input.label,
          created_at: known?.created_at ?? new Date().toISOString(),
          last_success_at: known?.last_success_at ?? null,
          last_error: null,
          endpoint: input.endpoint,
        };
        devices = [device, ...devices.filter((item) => item !== known)];
        const { endpoint: _, ...record } = device;
        return record;
      }
      case "DELETE push/subscriptions":
        devices = devices.filter((item) => item.uuid !== id);
        return undefined;
      default:
        throw missing("Endpoint");
    }
  };

  const controls: Record<string, (input: never) => unknown> = {
    /** A new message in a thread, or in a new one. */
    deliver(input: {
      slug: string;
      thread?: string;
      from: Address;
      subject: string;
      text: string;
      html?: string;
    }) {
      const project = projectOf(input.slug);
      const [mailbox] = project.mailboxes;
      if (!mailbox) {
        throw missing("Mailbox");
      }
      const thread = input.thread ?? crypto.randomUUID();
      const known = project.threads.get(thread);
      if (known) {
        known.folder = "inbox";
      } else {
        project.threads.set(thread, {
          uuid: thread,
          mailboxUuid: mailbox.uuid,
          subject: input.subject,
          folder: "inbox",
          starred: false,
        });
      }
      const uuid = crypto.randomUUID();
      project.messages.set(uuid, {
        uuid,
        threadUuid: thread,
        mailboxUuid: mailbox.uuid,
        direction: "inbound",
        status: "received",
        detail: "",
        refused: [],
        read: false,
        from: input.from,
        to: [{ name: mailbox.display_name, address: mailbox.address }],
        cc: [],
        bcc: [],
        deliveredTo: mailbox.address,
        subject: input.subject,
        at: new Date().toISOString(),
        text: input.text,
        html: input.html ?? "",
        check: "verified",
        virus: false,
        files: [],
        resendDraft: null,
        revision: 1,
        replyTo: null,
        forward: null,
      });
      changed(project);
      return { thread, message: uuid };
    },
    /** Another window saved this draft. */
    editDraft(input: {
      slug: string;
      uuid: string;
      subject: string;
      html: string;
      cc?: ReadonlyArray<string>;
      bcc?: ReadonlyArray<string>;
    }) {
      const draft = draftOf(projectOf(input.slug), input.uuid);
      draft.subject = input.subject;
      draft.html = input.html;
      draft.cc = input.cc?.map((address) => ({ name: "", address })) ?? draft.cc;
      draft.bcc = input.bcc?.map((address) => ({ name: "", address })) ?? draft.bcc;
      draft.revision += SKIP;
      return wireDraft(draft);
    },
    /** The server raised the revision by itself: nothing the writer sees is different. */
    raiseRevision(input: { slug: string; uuid: string }) {
      draftOf(projectOf(input.slug), input.uuid).revision += SKIP;
    },
    /** Another window deleted this draft. */
    deleteDraft(input: { slug: string; uuid: string }) {
      const project = projectOf(input.slug);
      project.messages.delete(draftOf(project, input.uuid).uuid);
    },
    /** Another window deleted this message for good. */
    deleteMessage(input: { slug: string; uuid: string }) {
      const project = projectOf(input.slug);
      project.messages.delete(messageOf(project, input.uuid).uuid);
    },
    /** Another window attached a file. */
    attach(input: { slug: string; uuid: string; filename: string }) {
      const data = new TextEncoder().encode("from another window");
      draftOf(projectOf(input.slug), input.uuid).files.push({
        uuid: crypto.randomUUID(),
        filename: input.filename,
        content_type: "text/plain",
        size: data.length,
        data,
      });
    },
    nextSends(input: Faults["sends"]) {
      faults.sends = input;
    },
    fail(input: Faults["fail"]) {
      faults.fail = input;
    },
    delay(input: { ms: number }) {
      faults.delay = input.ms;
    },
    signOut() {
      signedIn = false;
    },
    /** Why a message without a mailbox waits, as after its address moved to another project. */
    reason(input: { subject: string; reason: string }) {
      unrouted = unrouted.map((item) =>
        item.subject === input.subject ? { ...item, reason: input.reason } : item,
      );
    },
    /** The whole list, as an automatic attempt changes it. */
    unrouted(input: ReadonlyArray<UnroutedMessage>) {
      unrouted = [...input];
    },
    /** Takes a message away behind the app's back, as when it is delivered meanwhile. */
    routed(input: { subject: string }) {
      unrouted = unrouted.filter((item) => item.subject !== input.subject);
    },
    /** The next import goes on until it is cancelled. */
    holdImport() {
      isNextImportHeld = true;
    },
    imports(input: { slug: string; jobs: ReadonlyArray<ImportJob> }) {
      projectOf(input.slug).jobs = [...input.jobs];
    },
    /** Mail that arrived over ten minutes ago or failed, and has no copy here yet. */
    waiting(input: ReadonlyArray<WaitingMessage>) {
      waiting = [...input];
    },
    signIn() {
      signedIn = true;
    },
    receiving(input: { on: boolean }) {
      receiving = input.on;
    },
    /** What the server holds, for assertions on what was really stored and sent. */
    messages(input: { slug: string; status?: MessageStatus }) {
      return projectOf(input.slug)
        .messages.values()
        .filter((message) => !input.status || message.status === input.status)
        .map(({ html, text, ...message }) => ({
          ...message,
          html,
          text,
          files: message.files.map((item) => item.filename),
          folder: projectOf(input.slug).threads.get(message.threadUuid)?.folder,
        }))
        .toArray();
    },
  };

  const api = async (request: Request, url: URL): Promise<Response> => {
    if (!signedIn) {
      throw new Refusal(401, "invalid session", "invalid_credentials");
    }
    if (request.method !== "GET" && request.headers.get("x-csrf-token") !== CSRF) {
      throw new Refusal(403, "invalid CSRF token");
    }
    await Bun.sleep(faults.delay);
    if (
      faults.fail &&
      faults.fail.times > 0 &&
      url.pathname.includes(faults.fail.path) &&
      (faults.fail.method ?? request.method) === request.method
    ) {
      faults.fail.times--;
      throw new Refusal(faults.fail.status, "The server had a problem");
    }
    const [, slug, path = ""] =
      /^\/api\/instance\/inbox\/projects\/([^/]+)\/(.*)$/.exec(url.pathname) ?? [];
    const data = slug
      ? await projectApi(projectOf(slug), request, path, url.searchParams)
      : await instanceApi(request, url.pathname.slice("/api/instance/".length));
    return data instanceof Response ? data : answer(data);
  };

  const route = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/mock/")) {
      const control = controls[url.pathname.slice("/mock/".length)];
      return control ? answer(control(asBody<never>(await request.json()))) : answer(undefined);
    }
    if (url.pathname === "/api/instance/logout" && request.headers.get("x-csrf-token") === CSRF) {
      signedIn = false;
      const body = await request.text();
      const device = body && asBody<SignOutInput>(JSON.parse(body)).push_subscription;
      devices = devices.filter((item) => item.uuid !== device);
      return answer(true);
    }
    if (url.pathname.startsWith("/api/instance/")) {
      return api(request, url);
    }
    if (url.pathname === "/_/admin/instance/login") {
      return new Response("Sign in", { headers: { "Content-Type": "text/html" } });
    }
    if (url.pathname === "/_/inbox" || url.pathname.startsWith("/_/inbox/")) {
      const response = inbox(request, null);
      if (response.headers.get("content-type")?.startsWith("text/html")) {
        response.headers.append("Set-Cookie", `instance_csrf=${CSRF}; Path=/; SameSite=Lax`);
      }
      return response;
    }
    return Response.redirect("/_/inbox", 302);
  };

  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 60,
    fetch: (request) => route(request),
    error(error) {
      return error instanceof Refusal
        ? Response.json({ message: error.message, code: error.code }, { status: error.status })
        : Response.json({ message: String(error), code: "internal_error" }, { status: 500 });
    },
  });
}

if (import.meta.main) {
  console.log(`http://127.0.0.1:${startMockServer(Number(process.argv[2] ?? 0)).port}`);
}
