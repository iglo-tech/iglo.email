// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import type {
  Address,
  AgentToken,
  AgentTokenCreated,
  Draft,
  DraftCreate,
  DraftSend,
  DraftUpdate,
  Envelope,
  Folder,
  ImapImportInput,
  ImportJob,
  Mailbox,
  MailboxInput,
  Message,
  MessageLinks,
  PushKey,
  PushSubscriptionInput,
  PushSubscriptionRecord,
  PushTest,
  Quote,
  ReportSpamFromSender,
  ReportSpamFromSenderPreview,
  ReportSpamFromSenderResult,
  SenderBlock,
  SenderBlockCreated,
  SenderBlockInput,
  SenderTrust,
  SenderTrustInput,
  SignOutInput,
  Attachment,
  Thread,
  ThreadPage,
  ThreadQuery,
  ThreadsChanged,
  ThreadsDelete,
  ThreadsPatch,
  UnroutedMessage,
  UnroutedPreview,
  UnroutedRetry,
  WaitingMessage,
} from "@/inbox/types";

import type { EmlFields } from "@/web/inbox/lib/eml";
import { active, checkSummary, revoke, useAccess } from "@/web/inbox/lib/access";
import type { ProjectLabel, Summary } from "@/web/inbox/lib/access";
import type { ListRef } from "@/web/inbox/lib/navigation";

interface MappingUpdate {
  revision: number;
  mappings: ReadonlyArray<{ domain: string; project_id: string | null }>;
}
export interface Registry extends MappingUpdate {
  staged: boolean;
  projects: ReadonlyArray<ProjectLabel>;
}
export type Changed = ThreadsChanged & {
  previous?: ReadonlyArray<{ uuid: string; thread_uuid: string; folder: Folder }>;
};

const TIMEOUT_MS = 30_000;
/** Sending waits for the mail server's answer. */
const SEND_TIMEOUT_MS = 120_000;

/** `status` 0: no answer at all, so the request may or may not have been carried out. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** No answer within our own limit, so asking again would only keep the reader waiting as long. */
class TimeoutError extends ApiError {}

export const isOffline = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 0;
/** No answer of our own server, so the request may have been carried out. */
export const isUnanswered = (error: unknown): boolean =>
  error instanceof ApiError && [0, 502, 504].includes(error.status);
export const hasStatus = (error: unknown, status: number): boolean =>
  error instanceof ApiError && error.status === status;

export function errorText(error: unknown): string {
  return error instanceof ApiError ? error.message : "Something went wrong. Please try again.";
}

const signedOutListeners = new Set<() => void>();

/** Calls `listener` when the server says the session has ended. */
export function onSignedOut(listener: () => void): () => void {
  signedOutListeners.add(listener);
  return () => signedOutListeners.delete(listener);
}

function csrfToken(): string {
  const value = document.cookie
    .split("; ")
    .find((item) => item.startsWith("instance_csrf="))
    ?.slice("instance_csrf=".length);
  return decodeURIComponent(value ?? "");
}

function failure(status: number, body: string): ApiError {
  if (status === 401) {
    for (const listener of signedOutListeners) {
      listener();
    }
    return new ApiError(status, "You've been signed out.");
  }
  let message = "";
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && "message" in parsed) {
      message = String(parsed.message);
    }
  } catch {
    // A proxy's own error page: the status says enough.
  }
  // Every address of the inbox answers like this while receiving is off.
  if (status === 404 && message === "404 unknown endpoint") {
    message = "The server doesn't know this. Receiving mail may have been turned off.";
  }
  return new ApiError(
    status,
    message ||
      (status >= 500 ? "The server had a problem. Please try again." : "That didn't work."),
  );
}

const NO_CONNECTION = "No connection to the server. Check your internet and try again.";
const offline = () => new ApiError(0, NO_CONNECTION);
const unanswered = (error: unknown) => (error instanceof TimeoutError ? error : offline());

/** An answer that breaks off, or isn't ours, says as little as none. */
function dataOf<T>(body: string): T {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- our own API's envelope, typed by src/inbox/types.ts
    const answer: Envelope<T> = JSON.parse(body);
    return answer.data;
  } catch {
    throw offline();
  }
}

async function send(url: string, options: RequestInit, timeout: number): Promise<Response> {
  if (useAccess.getState().revoked) {
    throw new ApiError(409, "Inbox access changed.");
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  setTimeout(() => controller.abort(new TimeoutError(0, NO_CONNECTION)), timeout);
  options.signal?.addEventListener("abort", stop);
  if (options.signal?.aborted) {
    stop();
  }
  let response: Response;
  try {
    response = await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    throw unanswered(error);
  }
  const revision = response.headers.get("X-Inbox-Revision");
  if (revision !== null) {
    const draft =
      response.ok && options.method === "PUT"
        ? /^\/api\/instance\/inbox\/drafts\/([a-f0-9-]+)\?/.exec(url)?.[1]
        : undefined;
    checkResponse(url, revision, draft);
  }
  if (response.status === 409 && active() && url.includes("revision=") && !revision) {
    // A stale draft and a revoked mount can both return a conflict.
    void api.summary().catch(() => undefined);
  }
  if (!response.ok) {
    const body = await response.text().catch((error: unknown) => {
      // A refusal is certain without its text. An error that never ends is no better than no answer.
      if (error instanceof TimeoutError && response.status >= 500) {
        throw error;
      }
      return "";
    });
    throw failure(response.status, body);
  }
  return response;
}

type RequestBody =
  | { readonly name: string }
  | MappingUpdate
  | DraftCreate
  | DraftSend
  | DraftUpdate
  | ImapImportInput
  | MailboxInput
  | PushSubscriptionInput
  | ReportSpamFromSender
  | SenderBlockInput
  | SignOutInput
  | (ThreadsDelete & { messages?: ReadonlyArray<string> | undefined })
  | (ThreadsPatch & { messages?: ReadonlyArray<string> | undefined });

function requestHeaders(method: string, hasBody: boolean): Headers {
  const headers = new Headers();
  if (hasBody) {
    headers.set("Content-Type", "application/json");
  }
  if (method !== "GET") {
    headers.set("X-CSRF-Token", csrfToken());
  }
  return headers;
}

async function request<T>(
  method: string,
  url: string,
  body?: RequestBody,
  options: { signal?: AbortSignal; timeout?: number } = {},
): Promise<T> {
  const response = await send(
    url,
    {
      method,
      headers: requestHeaders(method, body !== undefined),
      body: body && JSON.stringify(body),
      signal: options.signal,
    },
    options.timeout ?? TIMEOUT_MS,
  );
  if (response.status === 204) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- 204 is typed void by its callers
    return undefined as T;
  }
  const text = await response.text().catch((error: unknown) => {
    throw options.signal?.aborted ? error : unanswered(error);
  });
  return dataOf<T>(text);
}

const BUSY_MS = [500, 1500];

/** Saves text the server has to clean first. With no room for that it answers 429 and stores nothing. */
async function saveText<T>(method: "POST" | "PUT", url: string, body: RequestBody): Promise<T> {
  for (const wait of BUSY_MS) {
    try {
      return await request<T>(method, url, body);
    } catch (error) {
      if (!hasStatus(error, 429)) {
        throw error;
      }
    }
    await new Promise((resolve) => {
      setTimeout(resolve, wait);
    });
    if (!navigator.onLine) {
      throw offline();
    }
  }
  return request<T>(method, url, body);
}

/** A refusal stays a refusal; only a lost connection or a busy server is worth another try. */
export const isWorthRepeating = (error: unknown): boolean =>
  !(error instanceof ApiError && error.status >= 400 && error.status < 500);

const get = <T>(url: string, signal?: AbortSignal) =>
  request<T>("GET", url, undefined, signal ? { signal } : {});

const READ_AGAIN_MS = [1000, 2000];

/**
 * Reads again when the connection was lost or the server had a problem, but not when it didn't answer
 * in time. Only for what changes nothing.
 */
async function read<T>(url: string): Promise<T> {
  for (const wait of READ_AGAIN_MS) {
    try {
      return await get<T>(url);
    } catch (error) {
      if (error instanceof TimeoutError || !isWorthRepeating(error)) {
        throw error;
      }
    }
    await new Promise((resolve) => {
      setTimeout(resolve, wait);
    });
  }
  return get<T>(url);
}

const root = "/api/instance/inbox";
function endpoint(slug: string, path: string) {
  const mount = slug ? root + "/projects/" + encodeURIComponent(slug) : root;
  if (!slug && !active()) {
    throw new ApiError(404, "Unknown inbox");
  }
  const revision = useAccess.getState().revisions?.get(slug);
  if (active() && !revision) {
    throw new ApiError(404, "Unknown inbox");
  }
  return (
    mount +
    path +
    (revision === undefined
      ? ""
      : (path.includes("?") ? "&" : "?") + "revision=" + encodeURIComponent(revision))
  );
}
function checkResponse(url: string, revision: string, savedOwnerDraft?: string) {
  const expected = new URL(url, location.origin).searchParams.get("revision");
  if (expected && revision !== expected) {
    revoke(savedOwnerDraft);
  }
}
export function filters(list?: ListRef) {
  if (!list || !active()) {
    return {};
  }
  return {
    view: list.view === "any" ? undefined : list.view,
    mailbox: list.mailbox,
    q: list.q,
    domain: list.identity?.startsWith("@") ? list.identity.slice(1) : undefined,
    address: list.identity?.startsWith("@") ? undefined : list.identity,
    owner_only: list.ownerOnly ? 1 : undefined,
  };
}

function query(values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") {
      params.set(name, String(value));
    }
  }
  return params.size > 0 ? `?${params}` : "";
}

/** Uploads with progress, which `fetch` can't report. Repeated with the same `id`, it stores nothing twice. */
function upload(
  slug: string,
  draft: string,
  id: string,
  file: File,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
  draftRevision: number,
): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    if (useAccess.getState().revoked) {
      reject(new ApiError(409, "Inbox access changed."));
      return;
    }
    const call = new XMLHttpRequest();
    const url = endpoint(
      slug,
      `/drafts/${draft}/attachments/${id}${active() ? query({ draft_revision: draftRevision }) : ""}`,
    );
    call.open("PUT", url);
    call.setRequestHeader("X-CSRF-Token", csrfToken());
    call.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) {
        onProgress(event.loaded / event.total);
      }
    });
    call.addEventListener("load", () => {
      const revision = call.getResponseHeader("X-Inbox-Revision");
      if (revision !== null) {
        checkResponse(url, revision);
      }
      if (call.status >= 200 && call.status < 300) {
        resolve(Promise.resolve(call.responseText).then((body) => dataOf<Attachment>(body)));
      } else {
        reject(failure(call.status, call.responseText));
      }
    });
    call.addEventListener("error", () => reject(offline()));
    call.addEventListener("abort", () => reject(new ApiError(0, "Cancelled")));
    signal.addEventListener("abort", () => call.abort());
    const form = new FormData();
    form.set("file", file);
    call.send(form);
  });
}

interface Preflight {
  checkpoint: string;
  owner_only: number;
  replays: number;
  deleted: number;
}
interface Imported {
  duplicate: boolean;
}
export async function uploadOriginal(
  mailbox: string,
  fields: EmlFields,
  bytes: ArrayBuffer,
  signal: AbortSignal,
  checkpoint?: string,
) {
  const headers = requestHeaders("POST", false);
  headers.set("Content-Type", "message/rfc822");
  if (checkpoint !== undefined) {
    headers.set("X-Inbox-Import-Checkpoint", checkpoint);
  }
  const path =
    "/import/eml" +
    query({
      mailbox,
      direction: fields.direction,
      folder: fields.folder,
      read: String(fields.read),
      starred: String(fields.starred),
      received_at: fields.received_at,
      dry_run: String(checkpoint === undefined),
    });
  const response = await send(
    endpoint("", path),
    { method: "POST", body: bytes, headers, signal, redirect: "error" },
    TIMEOUT_MS,
  );
  if (
    !active() ||
    useAccess.getState().revoked ||
    response.headers.get("X-Inbox-Revision") !== useAccess.getState().revisions?.get("")
  ) {
    throw new ApiError(409, "Inbox access changed. Reload the page.");
  }
  const result = dataOf<Preflight | Imported>(await response.text());
  if (checkpoint === undefined) {
    if (
      !result ||
      !("checkpoint" in result) ||
      !/^[a-f0-9]{64}$/.test(result.checkpoint) ||
      ![result.owner_only, result.replays, result.deleted].every((n) => n === 0 || n === 1)
    ) {
      throw offline();
    }
  } else if (!result || !("duplicate" in result) || typeof result.duplicate !== "boolean") {
    throw offline();
  }
  return result;
}

export const api = {
  summary: async (signal?: AbortSignal) => {
    const summary = await get<Summary>("/api/instance/inbox/summary", signal);
    checkSummary(summary);
    return summary;
  },
  registry: () => get<Registry>("/api/instance/domain-mappings"),
  assign: (input: MappingUpdate) =>
    request<Registry>("PUT", "/api/instance/domain-mappings", input),
  unrouted: () => get<Array<UnroutedMessage>>("/api/instance/inbox/unrouted"),
  retryUnrouted: (id: number) =>
    request<UnroutedRetry>("POST", `/api/instance/inbox/unrouted/${id}`),
  discardUnrouted: (id: number) =>
    request<undefined>("DELETE", `/api/instance/inbox/unrouted/${id}`),
  unroutedPreview: (id: number, signal?: AbortSignal) =>
    get<UnroutedPreview>(`/api/instance/inbox/unrouted/${id}`, signal),
  unroutedLinks: (id: number, signal?: AbortSignal) =>
    get<MessageLinks>(`/api/instance/inbox/unrouted/${id}/links`, signal),
  unroutedDocumentUrl: (id: number, images: boolean) =>
    `/api/instance/inbox/unrouted/${id}/document${images ? "?images=1" : ""}`,
  unroutedRawUrl: (id: number) => `/api/instance/inbox/unrouted/${id}/raw`,

  senderBlocks: () => get<Array<SenderBlock>>("/api/instance/inbox/sender-blocks"),
  createSenderBlock: (input: SenderBlockInput) =>
    request<SenderBlockCreated>("POST", "/api/instance/inbox/sender-blocks", input),
  deleteSenderBlock: (id: number) =>
    request<undefined>("DELETE", `/api/instance/inbox/sender-blocks/${id}`),

  waiting: () => get<Array<WaitingMessage>>("/api/instance/inbox/waiting"),
  dismissWaiting: (id: number) => request<undefined>("DELETE", `/api/instance/inbox/waiting/${id}`),

  mailboxes: (slug: string) => get<Array<Mailbox>>(endpoint(slug, `/mailboxes`)),
  createMailbox: (slug: string, input: MailboxInput) =>
    saveText<Mailbox>("POST", endpoint(slug, `/mailboxes`), input),
  updateMailbox: (slug: string, uuid: string, input: MailboxInput) =>
    saveText<Mailbox>("PUT", endpoint(slug, `/mailboxes/${uuid}`), input),
  deleteMailbox: (slug: string, uuid: string, withMail: boolean) =>
    request<undefined>(
      "DELETE",
      endpoint(slug, `/mailboxes/${uuid}${withMail ? "?delete_mail=true" : ""}`),
    ),

  threads: (slug: string, input: ThreadQuery, signal?: AbortSignal) =>
    get<ThreadPage & { version?: string }>(
      endpoint(slug, `/threads${query({ ...input })}`),
      signal,
    ),
  thread: (slug: string, uuid: string, signal?: AbortSignal, list?: ListRef) =>
    get<Thread & { version?: string }>(
      endpoint(slug, `/threads/${uuid}${query(filters(list))}`),
      signal,
    ),
  patchThreads: (
    slug: string,
    patch: ThreadsPatch & { messages?: ReadonlyArray<string> },
    list?: ListRef,
    version?: string,
  ) =>
    request<Changed>(
      "PATCH",
      endpoint(slug, `/threads${query({ ...filters(list), version })}`),
      patch,
    ),
  deleteThreads: (
    slug: string,
    uuids: ReadonlyArray<string>,
    list?: ListRef,
    version?: string,
    messages?: ReadonlyArray<string>,
  ) =>
    request<Changed>("DELETE", endpoint(slug, `/threads${query({ ...filters(list), version })}`), {
      uuids,
      messages,
    }),
  /** "Report spam from this sender" (#404) preview: how many conversations would move. */
  spamFromSenderPreview: (slug: string, input: Omit<ReportSpamFromSender, "preview">) =>
    request<ReportSpamFromSenderPreview>("POST", endpoint(slug, "/threads/report-spam-sender"), {
      ...input,
      preview: true,
    }),
  reportSpamFromSender: (slug: string, input: Omit<ReportSpamFromSender, "preview">) =>
    request<ReportSpamFromSenderResult>(
      "POST",
      endpoint(slug, "/threads/report-spam-sender"),
      input,
    ),

  documentUrl: (slug: string, message: string, images: boolean) =>
    endpoint(slug, `/messages/${message}/document${images ? "?images=1" : ""}`),
  rawUrl: (slug: string, message: string) => endpoint(slug, `/messages/${message}/raw`),
  raw: async (url: string, signal?: AbortSignal) => send(url, signal ? { signal } : {}, TIMEOUT_MS),
  attachmentUrl: (slug: string, attachment: string) => endpoint(slug, `/attachments/${attachment}`),
  quote: (slug: string, message: string) =>
    get<Quote>(endpoint(slug, `/messages/${message}/quote`)),
  links: (slug: string, message: string, signal?: AbortSignal) =>
    get<MessageLinks>(endpoint(slug, `/messages/${message}/links`), signal),
  resend: (slug: string, message: string) =>
    request<Draft>("POST", endpoint(slug, `/messages/${message}/resend`)),

  draft: (slug: string, uuid: string) => get<Draft>(endpoint(slug, `/drafts/${uuid}`)),
  /** The draft as `draft` has it, for an editor that has nothing to show without it. */
  openDraft: (slug: string, uuid: string) => read<Draft>(endpoint(slug, `/drafts/${uuid}`)),
  createDraft: (slug: string, input: DraftCreate) =>
    saveText<Draft>("POST", endpoint(slug, `/drafts`), input),
  updateDraft: (slug: string, uuid: string, input: DraftUpdate) =>
    saveText<Draft>("PUT", endpoint(slug, `/drafts/${uuid}`), input),
  deleteDraft: (slug: string, uuid: string, seen: DraftSend) =>
    request<undefined>("DELETE", endpoint(slug, `/drafts/${uuid}`), seen),
  upload,
  removeAttachment: (
    slug: string,
    draft: string,
    attachment: string,
    draftRevision: number | null,
  ) =>
    request<undefined>(
      "DELETE",
      endpoint(
        slug,
        `/drafts/${draft}/attachments/${attachment}${active() ? query({ draft_revision: draftRevision ?? 0 }) : ""}`,
      ),
    ),
  sendDraft: (slug: string, uuid: string, seen: DraftSend) =>
    request<Message>("POST", endpoint(slug, `/drafts/${uuid}/send`), seen, {
      timeout: SEND_TIMEOUT_MS,
    }),
  contacts: (slug: string, q: string, mailbox: string, signal?: AbortSignal) =>
    get<Array<Address>>(endpoint(slug, `/contacts${query({ q, mailbox, limit: 8 })}`), signal),
  /** The sender's trust tier in this mailbox (#400): trusted, seen or unknown, with both marks. */
  senderTrust: (slug: string, mailbox: string, address: string, signal?: AbortSignal) =>
    get<SenderTrust>(endpoint(slug, `/contacts/trust${query({ mailbox, address })}`), signal),
  /** Sets or clears only the manual always-allow mark (#400); history-derived trust stays. */
  setSenderTrust: (slug: string, input: SenderTrustInput) =>
    request<SenderTrust>("POST", endpoint(slug, "/contacts/trust"), input),

  startImport: (slug: string, input: ImapImportInput) =>
    request<ImportJob>("POST", endpoint(slug, `/import/imap`), input),
  importJobs: (slug: string) => get<Array<ImportJob>>(endpoint(slug, `/import/jobs`)),
  cancelImport: (slug: string, uuid: string) =>
    request<ImportJob>("DELETE", endpoint(slug, `/import/jobs/${uuid}`)),

  /** `device`: this device's push record, which the server removes together with the session. */
  signOut: (device: string | null) =>
    request<boolean>(
      "POST",
      "/api/instance/logout",
      device ? { push_subscription: device } : undefined,
    ),

  agentTokens: () => get<Array<AgentToken>>(`${root}/agent-tokens`),
  createAgentToken: (name: string) =>
    request<AgentTokenCreated>("POST", `${root}/agent-tokens`, { name }),
  revokeAgentToken: (uuid: string) => request<undefined>("DELETE", `${root}/agent-tokens/${uuid}`),

  pushKey: () => get<PushKey>("/api/instance/push/key"),
  pushDevices: () => get<Array<PushSubscriptionRecord>>("/api/instance/push/subscriptions"),
  savePush: (input: PushSubscriptionInput) =>
    request<PushSubscriptionRecord>("POST", "/api/instance/push/subscriptions", input),
  deletePush: (uuid: string) =>
    request<undefined>("DELETE", `/api/instance/push/subscriptions/${uuid}`),
  testPush: (uuid: string) =>
    request<PushTest>("POST", `/api/instance/push/subscriptions/${uuid}/test`),
};
