import type { App } from "@/app";
import { normalize } from "@/inbox/mime";
import { busy, createRenderer, messageLinks, MAX_WRITTEN, SMALL_TEXT } from "@/inbox/renderer";
import type { Renderer, TextGate } from "@/inbox/renderer";
import type { createInboxImport } from "@/inbox/import-routes";
import { receive } from "@/inbox/body";
import type { BodyRules, Room } from "@/inbox/body";
import { createInboxSend } from "@/inbox/send";
import type { DraftOrigin, InboxStore } from "@/inbox/store";
import type {
  Address,
  Alias,
  DraftFields,
  DraftSend,
  Folder,
  MailboxInput,
  MessageStatus,
  PushPayload,
  ReportSpamFromSender,
  RetroSweepApplyInput,
  RetroSweepPreviewInput,
  SeenMessage,
  SenderTrustInput,
  ThreadQuery,
  ThreadsPatch,
  View,
} from "@/inbox/types";
import { filterBrandsOf } from "@/inbox/brands";
import { senderValue } from "@/intake/blocks";
import type { Sender } from "@/messaging/dispatcher";
import type { RequestContext } from "@/server/context";
import { HttpError, ok } from "@/server/response";
import { Router } from "@/server/router";
import { bindJSON } from "@/server/validation";
import { asciiAddress } from "@/validation/settings";
import { sanitizeEmail } from "@/subscribers/email";
import type { ByteGate } from "@/tx/gate";
import type { Authentication } from "@/users/auth";
import { inboxOff, inboxOn } from "@/inbox/switch";
import { IDLE_SECONDS } from "@/server/server";
import type { InstanceSettingsReader } from "@/settings/instance";
import type { InstanceAuth } from "@/users/instance-auth";
import type { AddressPolicy } from "@/validation/policy";

export interface InstanceAccess {
  auth(): InstanceAuth;
  heldElsewhere(address: string, domain: boolean): boolean;
  addressesChanged(): void;
  push: (payload: PushPayload) => void;
}

const FOLDERS = ["inbox", "archive", "spam", "trash"] as const satisfies ReadonlyArray<Folder>;
const STATUSES = [
  "received",
  "draft",
  "sending",
  "sent",
  "unknown",
  "failed",
  "bounced",
] as const satisfies ReadonlyArray<MessageStatus>;
const VIEWS = [...FOLDERS, "sent", "drafts", "starred"] as const satisfies ReadonlyArray<View>;
type Writable<T> = { -readonly [Key in keyof T]: T[Key] };
const oneOf = <T extends string>(values: ReadonlyArray<T>, value: string): value is T =>
  values.some((item) => item === value);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_FILE = 25 * 1024 * 1024;
/** Room for the multipart boundaries and part headers around the file. */
const MAX_UPLOAD = MAX_FILE + 64 * 1024;
/** The body, the parsed form and the file written from it. */
const UPLOAD_COPIES = 3;
/** The stored bytes, their base64 text and the document around it. */
export const DOCUMENT_COPIES = 5;
const MAX_HTML = 4 * 1024 * 1024;
const MAX_LISTED = 500;
const SHOWN_TYPES = /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp)|application\/pdf|text\/plain)$/;

type Fields = ReadonlyMap<string, unknown>;
const invalid = (name: string) => new HttpError(400, `Invalid ${name}`);
function record(value: unknown, name = "request body"): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(name);
  }
  return new Map(Object.entries(value));
}
function text(fields: Fields, name: string, limit: number) {
  const value = fields.get(name);
  if (typeof value !== "string") {
    throw invalid(name);
  }
  if (value.length > limit) {
    throw new HttpError(413, `${name} is too long`);
  }
  return value;
}
function optional<T>(fields: Fields, name: string, read: () => T): T | undefined {
  return fields.get(name) === undefined || fields.get(name) === null ? undefined : read();
}
function flag(fields: Fields, name: string) {
  const value = fields.get(name);
  if (typeof value !== "boolean") {
    throw invalid(name);
  }
  return value;
}
function list(fields: Fields, name: string, limit: number): Array<unknown> {
  const value = fields.get(name);
  if (!Array.isArray(value) || value.length > limit) {
    throw invalid(name);
  }
  return value;
}
const people = (fields: Fields, name: string): Array<Address> =>
  list(fields, name, MAX_LISTED).map((item) => {
    const person = record(item, name);
    return { name: text(person, "name", 512), address: text(person, "address", 512) };
  });
export const uuids = (fields: Fields, name = "uuids", limit = 200) =>
  list(fields, name, limit).map((value) => {
    if (typeof value !== "string") {
      throw invalid(name);
    }
    return value;
  });
export function revisionOf(fields: Fields) {
  const revision = fields.get("revision");
  if (typeof revision !== "number" || !Number.isSafeInteger(revision)) {
    throw invalid("revision");
  }
  return revision;
}

export function seenDraft(fields: Fields): DraftSend {
  return { revision: revisionOf(fields), attachments: uuids(fields, "attachments", 512) };
}
export async function draftFields(fields: Fields, renderer: Renderer): Promise<DraftFields> {
  return {
    mailbox: text(fields, "mailbox", 64),
    from: text(fields, "from", 512),
    to: people(fields, "to"),
    cc: people(fields, "cc"),
    bcc: people(fields, "bcc"),
    subject: text(fields, "subject", 2000),
    html: await renderer.written(text(fields, "html", MAX_HTML)),
  };
}
export function draftOrigin(fields: Fields): DraftOrigin {
  const uuid = optional(fields, "uuid", () => text(fields, "uuid", 64));
  if (uuid !== undefined && !UUID.test(uuid)) {
    throw invalid("uuid");
  }
  const reply = optional(fields, "reply_to_message", () => text(fields, "reply_to_message", 64));
  const forward = optional(fields, "forward_message", () => text(fields, "forward_message", 64));
  const draft: Writable<DraftOrigin> = {};
  if (uuid !== undefined) {
    draft.uuid = uuid;
  }
  if (reply !== undefined) {
    draft.reply_to_message = reply;
  }
  if (forward !== undefined) {
    draft.forward_message = forward;
  }
  return draft;
}
function fullAddress(value: string) {
  const address = sanitizeEmail(normalize(value));
  if (!address) {
    throw new HttpError(
      400,
      value.includes('"')
        ? "An address with quotation marks cannot receive mail here. Enter it without them."
        : "Enter a full email address.",
    );
  }
  return address;
}
export async function mailboxInput(fields: Fields, renderer: Renderer): Promise<MailboxInput> {
  const input: Writable<MailboxInput> = {};
  if (fields.get("address") !== undefined) {
    input.address = fullAddress(text(fields, "address", 512));
  }
  if (fields.get("display_name") !== undefined) {
    input.display_name = text(fields, "display_name", 512);
  }
  if (fields.get("is_default") !== undefined) {
    input.is_default = flag(fields, "is_default");
  }
  if (fields.get("catch_all_domain") !== undefined) {
    const domain =
      fields.get("catch_all_domain") === null
        ? ""
        : normalize(text(fields, "catch_all_domain", 255));
    if (domain && !sanitizeEmail("x@" + domain)) {
      throw invalid("catch_all_domain");
    }
    input.catch_all_domain = domain || null;
  }
  if (fields.get("aliases") !== undefined) {
    input.aliases = list(fields, "aliases", MAX_LISTED).map((item): Alias => {
      const alias = record(item, "aliases");
      return {
        address: fullAddress(text(alias, "address", 512)),
        display_name: text(alias, "display_name", 512),
      };
    });
  }
  if (fields.get("signature_html") !== undefined) {
    input.signature_html = await renderer.written(text(fields, "signature_html", MAX_HTML));
  }
  return input;
}
function seenMessage(value: unknown): SeenMessage {
  const fields = record(value, "seen");
  const status = text(fields, "status", 16);
  const refused = fields.get("refused");
  if (!oneOf(STATUSES, status)) {
    throw invalid("seen");
  }
  if (typeof refused !== "number" || !Number.isSafeInteger(refused) || refused < 0) {
    throw invalid("seen");
  }
  return { uuid: text(fields, "uuid", 64), status, refused };
}
export function threadsPatch(fields: Fields): ThreadsPatch {
  const patch: Writable<ThreadsPatch> = { uuids: uuids(fields) };
  if (fields.has("folder")) {
    const folder = text(fields, "folder", 16);
    if (!oneOf(FOLDERS, folder)) {
      throw invalid("folder");
    }
    patch.folder = folder;
  }
  if (fields.has("read")) {
    patch.read = flag(fields, "read");
  }
  if (fields.has("seen")) {
    if (!patch.read) {
      throw invalid("seen");
    }
    patch.seen = list(fields, "seen", Infinity).map(seenMessage);
  }
  if (fields.has("starred")) {
    patch.starred = flag(fields, "starred");
  }
  return patch;
}
/**
 * POST /threads/report-spam-sender (#404) as sent: the sender normalized as a block rule's value
 * is (`senderValue`), an optional mailbox uuid narrowing the mount's scope, and `preview` asking
 * for the count only.
 */
export function reportSpamFromSender(fields: Fields): ReportSpamFromSender {
  const kind = text(fields, "kind", 16);
  if (kind !== "address" && kind !== "domain") {
    throw invalid("kind");
  }
  const mailbox = optional(fields, "mailbox", () => text(fields, "mailbox", 64));
  if (mailbox !== undefined && !UUID.test(mailbox)) {
    throw invalid("mailbox");
  }
  const preview = optional(fields, "preview", () => flag(fields, "preview"));
  const input: Writable<ReportSpamFromSender> = {
    kind,
    value: senderValue(kind, fields.get("value")),
  };
  if (mailbox !== undefined) {
    input.mailbox = mailbox;
  }
  if (preview !== undefined) {
    input.preview = preview;
  }
  return input;
}
/** A sender address as contacts keep it, refused when a sender rule would refuse it too. */
function trustAddress(value: unknown): string {
  senderValue("address", value);
  return normalize(String(value));
}
/**
 * POST /contacts/trust (#400) as sent: the mailbox uuid the mark belongs to, the sender address,
 * whether the manual always-allow mark
 * is set, and the sender's display name when the caller knows one.
 */
export function senderTrustInput(fields: Fields): SenderTrustInput {
  const mailbox = text(fields, "mailbox", 64);
  if (!UUID.test(mailbox)) {
    throw invalid("mailbox");
  }
  const name = optional(fields, "name", () => text(fields, "name", 512));
  const input: Writable<SenderTrustInput> = {
    mailbox,
    address: trustAddress(fields.get("address")),
    trusted: flag(fields, "trusted"),
  };
  if (name !== undefined) {
    input.name = name;
  }
  return input;
}

/**
 * The `rules` of a retro-sweep (#405) as sent: antispam rule ids to judge stored mail
 * against. Absent (or null) selects every evaluable rule in the sweep itself; an id no
 * rule has is refused there. At most the registered rules plus slack.
 */
export function retroSweepRules(fields: Fields): Array<string> | undefined {
  return optional(fields, "rules", () =>
    list(fields, "rules", 20).map((value) => {
      if (typeof value !== "string" || value.length > 64) {
        throw invalid("rules");
      }
      return value;
    }),
  );
}

/** POST /retro-sweep/preview (#405) as sent. */
export function retroSweepPreviewInput(fields: Fields): RetroSweepPreviewInput {
  const rules = retroSweepRules(fields);
  return rules === undefined ? {} : { rules };
}

/** POST /retro-sweep/apply (#405) as sent: the conversations to re-judge, and the rules. */
export function retroSweepApplyInput(fields: Fields): RetroSweepApplyInput {
  const input: Writable<RetroSweepApplyInput> = { threads: uuids(fields, "threads", 10_000) };
  const rules = retroSweepRules(fields);
  if (rules !== undefined) {
    input.rules = rules;
  }
  return input;
}

/** GET /contacts/trust (#400): the mailbox and address whose trust tier is asked. */
export function senderTrustQuery(query: URLSearchParams) {
  const mailbox = query.get("mailbox");
  if (!mailbox || !UUID.test(mailbox)) {
    throw invalid("mailbox");
  }
  return { mailbox, address: trustAddress(query.get("address")) };
}

export function limitOf(query: URLSearchParams) {
  const value = query.get("limit");
  if (value !== null && !/^\d{1,3}$/.test(value)) {
    throw invalid("limit");
  }
  return value === null ? undefined : Number(value);
}
export function emlQuery(query: URLSearchParams) {
  const allowed = new Set(["mailbox", "direction", "folder", "read", "starred", "received_at"]);
  for (const key of query.keys()) {
    if (!allowed.delete(key)) {
      throw invalid("import parameters");
    }
  }
  const mailbox = query.get("mailbox");
  const direction = query.get("direction");
  const folder = query.get("folder");
  if (!mailbox || !UUID.test(mailbox)) {
    throw invalid("mailbox");
  }
  if (direction !== "inbound" && direction !== "outbound") {
    throw invalid("direction");
  }
  if (folder !== "inbox" && folder !== "archive") {
    throw invalid("folder");
  }
  const boolean = (name: string) => {
    const value = query.get(name);
    if (value !== "true" && value !== "false") {
      throw invalid(name);
    }
    return value === "true";
  };
  const input = {
    mailbox,
    direction,
    folder,
    read: boolean("read"),
    starred: boolean("starred"),
  } as const;
  const value = query.get("received_at");
  if (value === null) {
    return input;
  }
  const iso = value.length === 20 ? value.replace(/Z$/, ".000Z") : value;
  const receivedAt = new Date(iso);
  if (
    iso.length !== 24 ||
    !Number.isFinite(receivedAt.getTime()) ||
    receivedAt.toISOString() !== iso
  ) {
    throw invalid("received_at");
  }
  return { ...input, receivedAt };
}
export function threadQuery(params: URLSearchParams): ThreadQuery {
  const query: Writable<ThreadQuery> = {};
  const view = params.get("view");
  if (view) {
    if (!oneOf(VIEWS, view)) {
      throw invalid("view");
    }
    query.view = view;
  }
  const limit = limitOf(params);
  if (limit !== undefined) {
    query.limit = limit;
  }
  for (const name of ["mailbox", "q", "before"] as const) {
    const value = params.get(name);
    if (value) {
      query[name] = value;
    }
  }
  const identity = params.get("identity");
  if (identity !== null) {
    if (
      !query.mailbox ||
      identity.length > 512 ||
      !sanitizeEmail(identity.startsWith("@") ? "x" + identity : identity)
    ) {
      throw invalid("identity");
    }
    query.identity = asciiAddress(normalize(identity));
  }
  return query;
}

/** One file for saving, never for showing: whatever it is, it is not a page of this origin. */
export function download(
  body: ReadableStream,
  file: { filename: string; content_type: string; size?: number },
) {
  const ascii = file.filename.replaceAll(/[^ -~]|["\\%]/g, "_");
  const encoded = encodeURIComponent(file.filename.toWellFormed()).replaceAll(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  const headers = new Headers({
    "Content-Type": SHOWN_TYPES.test(file.content_type)
      ? file.content_type
      : "application/octet-stream",
    "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    "Content-Security-Policy": "sandbox",
  });
  if (file.size !== undefined) {
    headers.set("Content-Length", String(file.size));
  }
  return new Response(body, { headers });
}

export function uploadRules(attachments: ByteGate): BodyRules {
  return {
    limit: MAX_UPLOAD,
    free: 0,
    async enter(bytes) {
      const room = await attachments.acquire(bytes * UPLOAD_COPIES);
      return (
        room && {
          grow: (more) => room.grow(more * UPLOAD_COPIES),
          release: () => room.release(),
        }
      );
    },
    busy: () => new HttpError(429, "Too many attachments are being added. Try again."),
  };
}
export async function uploadedFile(body: Uint8Array<ArrayBuffer>, type: string) {
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": type } }).formData();
  } catch {
    throw new HttpError(400);
  }
  const file = form.get("file");
  if (!file || typeof file === "string") {
    throw new HttpError(400, "Choose a file.");
  }
  return file;
}

type Permission = "inbox:get" | "inbox:send" | "inbox:manage";
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
interface Call extends Pick<RequestContext, "request" | "params"> {
  readonly query: URLSearchParams;
  /** Whether the instance session asks: only it decides which addresses receive mail. */
  readonly instance: boolean;
  /** The JSON body. Reading it takes time, so the caller's access is checked again after it. */
  json(): Promise<Fields>;
  recheck(): void;
  /** The body as it came. */
  body(rules: BodyRules): Promise<Uint8Array<ArrayBuffer>>;
  /** Keeps `room` until the answer is made. */
  hold: (room: Room) => void;
}

const param = (call: Pick<Call, "params">, name = "uuid") => call.params[name] ?? "";
export function attachmentId(call: Pick<Call, "params">) {
  const id = param(call, "attachment");
  if (!UUID.test(id)) {
    throw invalid("attachment id");
  }
  return id;
}
/** A spam sample's row id (#403): digits only, else there is no such sample. */
export function sampleId(call: { readonly params?: Readonly<Record<string, string | undefined>> }) {
  const raw = call.params?.id ?? "";
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(404);
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) {
    throw new HttpError(404);
  }
  return id;
}
export function found<T>(value: T | null): T {
  if (value === null) {
    throw new HttpError(404);
  }
  return value;
}

/** The inline images of a message, by Content-ID, as `data:` URLs. */
export async function inlineImages(
  store: InboxStore,
  attachments: ByteGate,
  uuid: string,
  recheck?: () => void,
) {
  const embedded = store.attachments(uuid).filter((part) => part.disposition === "embedded");
  const size = embedded.reduce((sum, part) => sum + part.size, 0);
  const held = size ? await attachments.acquire(size * DOCUMENT_COPIES) : null;
  const images = new Map<string, string>();
  try {
    // Without room for them the message still opens; its images show again on the next load.
    for (const part of held ? embedded : []) {
      recheck?.();
      const bytes = await new Response(store.attachment(part.uuid).stream).bytes();
      recheck?.();
      images.set(part.content_id, `data:${part.content_type};base64,${bytes.toBase64()}`);
    }
  } finally {
    held?.release();
  }
  return images;
}

/**
 * The inbox API (docs/design/16-inbox.md, section 7): one set of handlers, on the project's router
 * under `/api/inbox` and, for the instance's app, under `/api/instance/inbox/projects/<slug>`. The
 * returned function answers the second.
 */
export function createInboxApi(options: {
  importer: ReturnType<typeof createInboxImport>;
  app: App;
  store: InboxStore;
  slug: string;
  router: Router;
  auth: Authentication;
  policy: AddressPolicy;
  sender: Sender;
  attachments: ByteGate;
  renderSlots: ByteGate;
  /** The process's budget for requests with large markup. */
  texts: TextGate;
  /** How long this request's connection may stay silent, in seconds; 0 is without end. */
  idle: (request: Request, seconds: number) => void;
  instance: InstanceAccess | undefined;
  settings: InstanceSettingsReader;
}) {
  const { app, store, auth, attachments, instance, importer } = options;
  const renderer = createRenderer({ clock: app.clock, slots: options.renderSlots });
  /** The inbox can be turned off while a request is under way: it starts nothing after that. */
  const stillOn = () => {
    if (!inboxOn(options.settings)) {
      throw inboxOff();
    }
  };
  const send = createInboxSend({ ...options, renderer, stillOn });
  const instanceRouter = new Router();
  const uploads = uploadRules(attachments);

  function saveMailbox(input: MailboxInput, uuid?: string) {
    // The check and the write share one synchronous turn: of two projects asking for an address at
    // once, the second finds it held.
    const addresses = [input.address, ...(input.aliases ?? []).map((alias) => alias.address)];
    if (
      addresses.some((address) => address && instance?.heldElsewhere(address, false)) ||
      (input.catch_all_domain && instance?.heldElsewhere(input.catch_all_domain, true))
    ) {
      throw new HttpError(409, "Another project already receives mail for this address.");
    }
    const saved = store.saveMailbox(input, uuid);
    if (input.address || input.aliases || input.catch_all_domain) {
      instance?.addressesChanged();
    }
    return saved;
  }

  const routes: Array<[Method, string, Permission, (call: Call) => Promise<Response> | Response]> =
    [
      [
        "POST",
        "/import/eml",
        "inbox:manage",
        async (call) => {
          const type = call.request.headers.get("content-type") ?? "";
          if (type.split(";", 1)[0]?.trim().toLowerCase() !== "message/rfc822") {
            throw new HttpError(415);
          }
          const input = emlQuery(call.query);
          const raw = await call.body(importer.emlBody);
          return ok(await importer.eml(raw, input, () => call.recheck()));
        },
      ],
      [
        "POST",
        "/import/imap",
        "inbox:manage",
        async (call) => ok(importer.start(Object.fromEntries(await call.json()))),
      ],
      ["GET", "/import/jobs", "inbox:manage", () => ok(importer.jobs())],
      ["GET", "/import/jobs/:uuid", "inbox:manage", (call) => ok(importer.get(param(call)))],
      [
        "DELETE",
        "/import/jobs/:uuid",
        "inbox:manage",
        async (call) => ok(await importer.cancel(param(call))),
      ],
      ["GET", "/mailboxes", "inbox:get", () => ok(store.mailboxes())],
      [
        "POST",
        "/mailboxes",
        "inbox:manage",
        async (call) => {
          if (!call.instance) {
            throw new HttpError(403, "Mailboxes are added in the instance's inbox.");
          }
          const input = await mailboxInput(await call.json(), renderer);
          call.recheck();
          if (!input.address) {
            throw invalid("address");
          }
          return ok(saveMailbox(input));
        },
      ],
      [
        "PUT",
        "/mailboxes/:uuid",
        "inbox:manage",
        async (call) => {
          const fields = await call.json();
          // Refused before anything is looked up: the answer must not tell what other projects hold.
          if (
            !call.instance &&
            ["address", "aliases", "catch_all_domain"].some(
              (name) => fields.get(name) !== undefined,
            )
          ) {
            throw new HttpError(403, "Receiving addresses are changed in the instance's inbox.");
          }
          const input = await mailboxInput(fields, renderer);
          call.recheck();
          return ok(saveMailbox(input, param(call)));
        },
      ],
      [
        "DELETE",
        "/mailboxes/:uuid",
        "inbox:manage",
        async (call) => {
          await store.deleteMailbox(param(call), call.query.get("delete_mail") === "true");
          return new Response(null, { status: 204 });
        },
      ],
      ["GET", "/threads", "inbox:get", (call) => ok(store.threads(threadQuery(call.query)))],
      ["GET", "/threads/:uuid", "inbox:get", (call) => ok(found(store.thread(param(call))))],
      [
        "PATCH",
        "/threads",
        "inbox:send",
        async (call) => ok(store.patch(threadsPatch(await call.json()))),
      ],
      [
        "POST",
        "/threads/report-spam-sender",
        "inbox:send",
        async (call) => {
          const input = reportSpamFromSender(await call.json());
          return input.preview
            ? ok({ threads: store.countSpamFromSender(input.kind, input.value, input.mailbox) })
            : ok(await store.spamFromSender(input.kind, input.value, input.mailbox));
        },
      ],
      // The retro-sweep (#405): preview is a read (inbox:get) that moves nothing; apply is
      // the move to spam, so it takes inbox:send like PATCH /threads. Both judge stored mail
      // against the brands the instance setting watches right now.
      [
        "POST",
        "/retro-sweep/preview",
        "inbox:get",
        async (call) => {
          const input = retroSweepPreviewInput(await call.json());
          return ok(
            store.retroPreview(
              input.rules,
              filterBrandsOf(options.settings.read()["inbox.filter.brands"]),
            ),
          );
        },
      ],
      [
        "POST",
        "/retro-sweep/apply",
        "inbox:send",
        async (call) => {
          const input = retroSweepApplyInput(await call.json());
          return ok(
            store.retroApply(
              input.threads,
              input.rules,
              filterBrandsOf(options.settings.read()["inbox.filter.brands"]),
            ),
          );
        },
      ],
      [
        "DELETE",
        "/threads",
        "inbox:manage",
        async (call) => ok(await store.deleteThreads(uuids(await call.json()))),
      ],
      [
        "GET",
        "/messages/:uuid/document",
        "inbox:get",
        async (call) => {
          const uuid = param(call);
          store.body(uuid);
          return renderer.document(
            async () => {
              call.recheck();
              const { html_body: html, text_body: text } = store.body(uuid);
              return { html, text, inline: await inlineImages(store, attachments, uuid) };
            },
            () => store.body(uuid).text_body,
            call.query.get("images") === "1",
          );
        },
      ],
      [
        "GET",
        "/messages/:uuid/quote",
        "inbox:get",
        async (call) => {
          const uuid = param(call);
          store.body(uuid);
          return ok({
            html: await renderer.quote(() => {
              call.recheck();
              const { html_body: html, text_body: text } = store.body(uuid);
              return { html, text };
            }),
          });
        },
      ],
      [
        "GET",
        "/messages/:uuid/links",
        "inbox:get",
        async (call) => {
          const uuid = param(call);
          store.body(uuid);
          return ok(
            messageLinks(
              await renderer.links(() => {
                call.recheck();
                const { html_body: html, text_body: text } = store.body(uuid);
                return { html, text };
              }),
            ),
          );
        },
      ],
      [
        "GET",
        "/messages/:uuid/raw",
        "inbox:get",
        (call) =>
          download(store.raw(param(call)), {
            filename: "message.eml",
            content_type: "message/rfc822",
          }),
      ],
      [
        "POST",
        "/messages/:uuid/resend",
        "inbox:send",
        async (call) => ok(await store.resend(param(call))),
      ],
      [
        "GET",
        "/attachments/:uuid",
        "inbox:get",
        (call) => {
          const { stream, ...file } = store.attachment(param(call));
          return download(stream, file);
        },
      ],
      [
        "POST",
        "/drafts",
        "inbox:send",
        async (call) => {
          const fields = await call.json();
          const origin = draftOrigin(fields);
          const source = store.draftSource(origin);
          const draft = { ...(await draftFields(fields, renderer)), ...origin };
          call.recheck();
          return ok(await store.createDraft(draft, source));
        },
      ],
      ["GET", "/drafts/:uuid", "inbox:get", (call) => ok(store.draft(param(call)))],
      [
        "PUT",
        "/drafts/:uuid",
        "inbox:send",
        async (call) => {
          const fields = await call.json();
          const draft = await draftFields(fields, renderer);
          call.recheck();
          return ok(store.updateDraft(param(call), { ...draft, revision: revisionOf(fields) }));
        },
      ],
      [
        "DELETE",
        "/drafts/:uuid",
        "inbox:send",
        async (call) => {
          await store.deleteDraft(param(call), seenDraft(await call.json()));
          return new Response(null, { status: 204 });
        },
      ],
      [
        "PUT",
        "/drafts/:uuid/attachments/:attachment",
        "inbox:send",
        async (call) => {
          const place = store.uploadPlace(param(call), attachmentId(call));
          if (place.held) {
            return ok(place.held);
          }
          const type = call.request.headers.get("content-type") ?? "";
          if (type.split(";", 1)[0]?.trim().toLowerCase() !== "multipart/form-data") {
            throw new HttpError(415);
          }
          const file = await uploadedFile(await call.body(uploads), type);
          const bytes = await file.bytes();
          call.recheck();
          return ok(
            await store.addAttachment(
              place,
              file.name.slice(0, 512) || "attachment",
              file.type.split(";", 1)[0]?.trim().toLowerCase() || "application/octet-stream",
              bytes,
            ),
          );
        },
      ],
      [
        "DELETE",
        "/drafts/:uuid/attachments/:attachment",
        "inbox:send",
        async (call) => {
          await store.deleteAttachment(param(call), attachmentId(call));
          return new Response(null, { status: 204 });
        },
      ],
      [
        "POST",
        "/drafts/:uuid/send",
        "inbox:send",
        async (call) => ok(await send(param(call), async () => seenDraft(await call.json()))),
      ],
      [
        "GET",
        "/contacts",
        "inbox:get",
        (call) =>
          ok(
            store.contacts(
              call.query.get("q") ?? "",
              call.query.get("mailbox") || undefined,
              limitOf(call.query),
            ),
          ),
      ],
      [
        "GET",
        "/contacts/trust",
        "inbox:get",
        (call) => {
          const { mailbox, address } = senderTrustQuery(call.query);
          return ok(store.senderTrust(mailbox, address));
        },
      ],
      // The manual always-allow mark (#400) is a thread-level sender decision like starring or
      // "Report spam from this sender", so it takes inbox:send beside PATCH /threads;
      // inbox:manage is for deleting mail, imports and mailbox administration.
      [
        "POST",
        "/contacts/trust",
        "inbox:send",
        async (call) => ok(store.setSenderTrust(senderTrustInput(await call.json()))),
      ],
      // The spam samples a manual "Report spam" left (#403): listing is a read like the trust
      // lookup. Forgetting one is a thread-level sender decision like the manual trust mark
      // beside it — it un-teaches what reporting taught — so it takes inbox:send, not
      // inbox:manage, which is reserved for deleting mail, imports and mailbox administration.
      ["GET", "/spam-samples", "inbox:get", () => ok(store.spamSamples())],
      [
        "DELETE",
        "/spam-samples/:id",
        "inbox:send",
        (call) => {
          store.deleteSpamSample(sampleId(call));
          return new Response(null, { status: 204 });
        },
      ],
    ];

  for (const [method, path, permission, handler] of routes) {
    const answer = async (context: RequestContext, access: () => void, mounted: boolean) => {
      const recheck = () => {
        stillOn();
        access();
      };
      return answerInbox(context, options, mounted, recheck, handler);
    };
    options.router.route(
      method,
      "/api/inbox" + path,
      (context) => answer(context, () => auth.revalidate(context, permission), false),
      auth.middleware(permission),
    );
    if (instance) {
      instanceRouter.route(
        method,
        `/api/instance/inbox/projects/${options.slug}${path}`,
        (context) => answer(context, () => void instance.auth().authorize(context.request), true),
      );
    }
  }
  instanceRouter.use((context, next) => {
    instance?.auth().authorize(context.request);
    return next();
  });
  return (request: Request, peer: string) => instanceRouter.handle(app, request, peer);
}

export async function answerInbox(
  context: RequestContext,
  options: { texts: TextGate; idle(request: Request, seconds: number): void },
  mounted: boolean,
  recheck: () => void,
  handler: (call: Call) => Response | Promise<Response>,
) {
  const written: BodyRules = {
    limit: MAX_WRITTEN,
    free: SMALL_TEXT,
    enter: (bytes) => options.texts.enter(bytes),
    busy,
  };
  const { request } = context;
  const patient = () => options.idle(request, 0);
  const impatient = () => options.idle(request, IDLE_SECONDS);
  const held: Array<Room> = [];
  const hold = (room: Room) => void held.push(room);
  /**
   * The client may be silent only as long as anywhere else, except while it waits for room: the
   * rest of a large body can't arrive then. A limit set once all of it has arrived would count
   * the work that follows, so the last word is `patient`.
   */
  const body = async (rules: BodyRules) => {
    try {
      return await receive(
        request,
        {
          ...rules,
          async enter(bytes) {
            patient();
            const room = await rules.enter(bytes);
            impatient();
            return room;
          },
        },
        hold,
      );
    } finally {
      patient();
    }
  };
  try {
    const response = await handler({
      request,
      params: context.params,
      query: context.url.searchParams,
      instance: mounted,
      recheck,
      body,
      hold,
      async json() {
        const bytes = await body(written);
        const type = request.headers.get("content-type") ?? "";
        const fields = record(
          await bindJSON(new Response(bytes, { headers: { "content-type": type } })),
        );
        recheck();
        return fields;
      },
    });
    response.headers.set("Cache-Control", "no-store");
    return response;
  } finally {
    held.forEach((room) => room.release());
  }
}
