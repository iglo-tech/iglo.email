// SMTP messenger adapted from listmonk internal/messenger/email/email.go and models/messages.go at 6fcd95f.
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import { createConnection, isIP } from "node:net";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";
import type { Clock } from "@/clock";
import { goDuration } from "@/settings/duration";
import { requiredAuth } from "@/messaging/auth";
import { parseAddress } from "@/settings/mail";
import { simpleLower } from "@/subscribers/unicode-lower";
import { trimSpace } from "@/lists/store";

export interface SMTPServer {
  uuid?: string;
  name: string;
  enabled: boolean;
  exclude_from_default: boolean;
  host: string;
  port: number;
  hello_hostname: string;
  max_conns: number;
  idle_timeout: string;
  wait_timeout: string;
  auth_protocol: string;
  username: string;
  password?: string;
  tls_type: string;
  tls_skip_verify: boolean;
  email_headers: Array<Record<string, string> | null> | null;
  from_addresses: Array<string> | null;
  dkim?: { domain_name: string; key_selector: string; private_key: string } | null;
}
/** Extra message headers by name; a repeated name carries several values. */
export type MessageHeaders = Record<string, string | Array<string>>;
export interface NamedAddress {
  readonly name: string;
  readonly address: string;
}
/** `Content` is a stream only for a message that `compose` builds: it can be read once. */
export interface Message<Content = Uint8Array> {
  from: string;
  to: Array<string>;
  subject: string;
  contentType: "plain" | "html";
  body: Uint8Array;
  altBody?: Uint8Array;
  headers?: MessageHeaders;
  attachments?: Array<{
    name: string;
    content: Content;
    inline?: boolean;
    cid?: string;
    contentType?: string;
    disposition?: "inline" | "attachment";
  }>;
  messageId?: string;
  messenger?: string;
  /**
   * A 1:1 message's mailboxes, already parsed (D208). They alone are its From, To, Cc and Bcc and
   * its recipients: the server's `email_headers` add nobody and leave no trace of a mailing list.
   * Header text would not do, because it is split on commas and "Kowalski, Jan" would break.
   */
  mailboxes?: {
    readonly from: NamedAddress;
    readonly to: ReadonlyArray<NamedAddress>;
    readonly cc: ReadonlyArray<NamedAddress>;
    readonly bcc: ReadonlyArray<NamedAddress>;
  };
}
export type Outcome = {
  messageId: string;
  status: "accepted" | "proven-not-accepted" | "ambiguous";
  stage:
    | "local"
    | "not-permitted"
    | "wait-timeout"
    | "setup"
    | "recipients"
    | "smtp-complete"
    | "unknown"
    | "not-started";
  accepted: Array<string>;
  rejected: Array<string>;
  retry?: "transient";
  /**
   * The server's final reply: the acceptance, the refusal of the login or of every recipient, or,
   * with `ambiguous`, the 4xx or 5xx that ended the attempt at any other point.
   */
  reply?: string;
  /** The host of the server that accepted the message. */
  host?: string;
  /** Recipients refused one by one, with the server's reply to each; also when the rest is unknown. */
  refusals?: Array<{ address: string; reply: string }>;
};
/** A message built before it is sent, so its exact bytes can be stored first (D208). */
export interface Composed<T extends Dispatch = Dispatch, A extends Array<unknown> = []> {
  readonly messageId: string;
  /** The bytes to send, to be read once. Bcc is not among them, nor a DKIM signature. */
  raw(): Readable;
  /** Whether the transport signs it, for which it holds the whole encoded message in memory. */
  readonly signed: boolean;
  /** `source` gives the bytes of `raw` again, from wherever they were stored. */
  send(source: Readable, ...args: A): T;
}
export interface Dispatch {
  messageId: string;
  result: Promise<Outcome>;
}
/** A push as the emailer hands it to the dispatcher, which alone may hand it back. */
export interface EmailerDispatch extends Dispatch {
  /** The recipients the server has refused so far, for a push cut before its outcome is known. */
  refusals(): Pick<Outcome, "refusals">;
  /**
   * Hands a push that has not reached SMTP back: it ends not-started at once and never starts.
   * Returns false, and changes nothing, once the push may have reached SMTP (its operation started).
   * A push that already settled returns true. A sender's close deadline uses it (B141a).
   */
  release(): boolean;
}
/**
 * What one push carries that differs between projects (14-projects section 7): its Message-ID
 * domain, its copy policy (that project's blocklist) and its hold check (its restore hold).
 */
export interface PushContext {
  /** The host a generated Message-ID is named with. */
  readonly domain: string;
  /** Delivery policy for Cc/Bcc mailboxes, applied to message and server headers. */
  copyAllowed(address: string): boolean;
  /** Throws to stop a message before it reaches a pool: the restore hold (D67). */
  refuse(): void;
}
/**
 * The wait before a push starts: the dispatcher's start slot. It rejects when the push will not
 * start (the wait was bounded or the sender stopped), and the push is then not-started.
 */
export type StartWait = () => Promise<void>;

/** A transport holds its place in the pool until its TCP socket has closed. */
type SocketState = {
  socket?: Socket | undefined;
  /** Nodemailer can request a new connection before the previous socket finishes closing. */
  resume?: (() => void) | undefined;
  stopped: boolean;
  onConnect: () => void;
  onEnding: () => void;
  onClose: () => void;
  onSessionAvailable: () => void;
  onSessionQuitting: () => void;
  onSessionClosed: () => void;
};
type Transport = ReturnType<typeof makeTransport>;
/**
 * One connection of a pool, with a transport of its own. The library doesn't tell which of its
 * connections has a message; here a lane has one message at a time, so its connection can be closed
 * without another's (B193a).
 */
type Lane = {
  readonly transport: Transport;
  readonly state: SocketState;
  busy: boolean;
  /** True only after Nodemailer released an open SMTP session for reuse. */
  ready: boolean;
  /** True once Nodemailer's PoolResource reported its session available for the next send. */
  available: boolean;
  /** True once Nodemailer's idle timer began QUIT on this session. */
  quitting: boolean;
  /** True once Nodemailer closed its SMTP session (even if a TLS peer holds TCP half-open). */
  sessionClosed: boolean;
  /** After an acceptance below MAX_MESSAGES, Nodemailer releases the session on its next turn. */
  releasing: boolean;
  /** Messages handed to this lane's current SMTP session (matched to Nodemailer's maxMessages). */
  messages: number;
  /** True only when the lane retires normally at MAX_MESSAGES after an accepted send. */
  rotated: boolean;
  freeSince: number;
};
type Pool = {
  createTransport: (state: SocketState) => Transport;
  /** After this long without a message the library says goodbye on a connection. */
  idleMs: number;
  lanes: Set<Lane>;
  limit: number;
  active: number;
  /** Freed slots from healthy planned rotations that may replace for a waiter with < 1 s left. */
  rotations: number;
  operations: Set<Operation>;
  retired: boolean;
  stopped: boolean;
  done: Promise<void>;
  resolve: () => void;
};

function duration(value: string, fallback: number): number {
  const ms = goDuration(value);
  return Number.isFinite(ms) && ms >= 1000 && ms <= 300_000 ? ms : fallback;
}
export function validServer(s: SMTPServer): boolean {
  return (
    typeof s.host === "string" &&
    !!s.host.trim() &&
    // A host with whitespace or control characters is refused on purpose.
    // oxlint-disable-next-line no-control-regex
    !/[\s\u0000-\u001f\u007f]/.test(s.host) &&
    Number.isInteger(s.port) &&
    s.port >= 1 &&
    s.port <= 65_535 &&
    Number.isSafeInteger(s.max_conns) &&
    s.max_conns >= 1 &&
    ["", "none", "plain", "login", "cram"].includes(s.auth_protocol) &&
    ["", "none", "STARTTLS", "TLS"].includes(s.tls_type) &&
    typeof s.username === "string" &&
    (!["plain", "login", "cram"].includes(s.auth_protocol) || !!s.username || !!s.password) &&
    typeof s.tls_skip_verify === "boolean" &&
    typeof s.hello_hostname === "string" &&
    !/[\r\n\0]/.test(s.hello_hostname)
  );
}
const idleTimeout = (s: SMTPServer, test: boolean) =>
  test ? 2000 : duration(s.idle_timeout, 15_000);
/** Lets a lane that waits for a socket try again: to connect, or to fail once it is stopped. */
function resumeLane(state: SocketState) {
  const { resume } = state;
  state.resume = undefined;
  resume?.();
}
const MAX_MESSAGES = 100;
/**
 * What a waiting message must have left of its time to get a new connection outside a healthy
 * planned rotation. With less it would most likely be cut while it is being sent, and nobody could
 * tell whether it was delivered. Behind a stuck message those come one after the other, each with a
 * few milliseconds left.
 */
const NEW_CONNECTION_MS = 1000;
function socketOpen(socket: Socket | undefined): socket is Socket {
  return !!socket && !socket.destroyed && !socket.writableEnded && !socket.readableEnded;
}
type Operation = {
  readonly started: boolean;
  /** When its time runs out. */
  readonly deadline: number;
  admit(): boolean;
  start(lane: Lane): void;
  cancel(): void;
};

const noop = () => {};
/**
 * Silent logger passed to Nodemailer's public `logger` option to observe PoolResource session
 * availability and closure across plain TCP, implicit TLS and STARTTLS without writing output.
 */
function poolLogger(state: SocketState) {
  const inspect = (entry: unknown, message?: unknown) => {
    if (typeof entry !== "object" || entry === null) {
      return;
    }
    const { tnx, action } = entry as { tnx?: unknown; action?: unknown };
    if (tnx === "connection" && action === "available") {
      state.onSessionAvailable();
    } else if (tnx === "connection" && action === "closed") {
      state.onSessionClosed();
    } else if (
      tnx === "pool" &&
      typeof message === "string" &&
      message.startsWith("Closing connection ")
    ) {
      state.onSessionQuitting();
    }
  };
  return {
    level: noop,
    trace: noop,
    debug: inspect,
    info: inspect,
    warn: noop,
    error: noop,
    fatal: noop,
  };
}

function makeTransport(s: SMTPServer, test: boolean, state: SocketState) {
  const wait = test ? 2000 : duration(s.wait_timeout, 5000);
  const method = s.auth_protocol === "cram" ? "CRAM-MD5" : s.auth_protocol.toUpperCase();
  const transport = nodemailer.createTransport({
    pool: true,
    logger: poolLogger(state),
    // The public socket hook lets the owner terminate even a busy pooled connection.
    // Nodemailer upgrades this connected socket itself for implicit TLS and STARTTLS.
    getSocket(
      _options: unknown,
      callback: (error: Error | null, socket: false | { connection: Socket }) => void,
    ) {
      const connect = () => {
        if (state.stopped) {
          callback(new Error("Transport closed"), false);
          return;
        }
        if (state.socket) {
          state.resume = connect;
          return;
        }
        const socket = createConnection({ host: s.host, port: s.port });
        state.socket = socket;
        state.onConnect();
        let pending = true;
        const fail = (error: NodeJS.ErrnoException) => {
          if (!pending) {
            return;
          }
          pending = false;
          socket.destroy();
          callback(
            Object.assign(error, {
              command: "CONN",
              originalCode: error.code,
              ownerConnectRefused: error.code === "ECONNREFUSED",
            }),
            false,
          );
        };
        socket.once("error", fail);
        socket.once("end", () => state.onEnding());
        socket.once("finish", () => state.onEnding());
        socket.once("close", () => {
          state.socket = undefined;
          if (pending) {
            fail(new Error("Connection closed"));
          }
          resumeLane(state);
          state.onClose();
        });
        socket.setTimeout(wait, () => fail(new Error("Connection timed out")));
        socket.once("connect", () => {
          if (!pending) {
            return;
          }
          pending = false;
          socket.setTimeout(0);
          socket.removeListener("error", fail);
          callback(null, { connection: socket });
        });
      };
      connect();
    },
    host: s.host,
    port: s.port,
    secure: s.tls_type === "TLS",
    ignoreTLS: s.tls_type === "none" || s.tls_type === "",
    requireTLS: s.tls_type === "STARTTLS",
    ...(s.hello_hostname ? { name: s.hello_hostname } : { name: "localhost" }),
    tls: {
      rejectUnauthorized: !s.tls_skip_verify,
      ...(isIP(s.host) ? {} : { servername: s.host }),
    },
    ...(["plain", "login", "cram"].includes(s.auth_protocol)
      ? {
          auth: { user: s.username, pass: s.password ?? "" },
          ...requiredAuth(
            method,
            s.tls_type === "TLS" ||
              s.tls_type === "STARTTLS" ||
              ["localhost", "127.0.0.1", "::1"].includes(s.host),
          ),
        }
      : {}),
    maxConnections: 1,
    maxMessages: MAX_MESSAGES,
    maxRequeues: 0,
    idleTimeout: idleTimeout(s, test),
    connectionTimeout: wait,
    greetingTimeout: wait,
    socketTimeout: test ? 5000 : 30_000,
    disableFileAccess: true,
    disableUrlAccess: true,
    ...(s.dkim
      ? {
          dkim: {
            domainName: s.dkim.domain_name,
            keySelector: s.dkim.key_selector,
            privateKey: s.dkim.private_key,
          },
        }
      : {}),
  });
  transport.use("stream", (mail, done) => {
    const { onEnvelope } = mail.data as Partial<Built>;
    onEnvelope?.(mail.message.getEnvelope() as SentEnvelope);
    done();
  });
  return transport;
}
type RefusedRecipient = {
  recipient?: string | undefined;
  response?: string | undefined;
  responseCode?: number | undefined;
  command?: string | undefined;
};
/** Nodemailer's record of a message in flight: it adds the recipients the server refuses here. */
interface SentEnvelope {
  rejectedErrors?: Array<RefusedRecipient>;
}
/** A message composed earlier, as the transport takes it. */
interface Built {
  envelope: ReturnType<typeof build>["envelope"];
  raw: Readable;
  messageId: string;
  onEnvelope: (envelope: SentEnvelope) => void;
}
const refusalsOf = (errors: Array<RefusedRecipient> | undefined) =>
  errors?.length
    ? {
        refusals: errors.map((error) => ({
          address: error.recipient ?? "",
          reply: error.response ?? "",
        })),
      }
    : {};
function permitted(context: PushContext) {
  try {
    context.refuse();
    return true;
  } catch {
    return false;
  }
}
const safeValue = (value: string) => !/[\r\n\0]/.test(value);
const headerName = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
function bareAddress(value: string): string {
  const parsed = parseAddress(trimSpace(value));
  return parsed === undefined ? "" : simpleLower(parsed);
}
/** Server headers that have no place on a 1:1 message: who else gets it, and that it is a mailing. */
const LIST_HEADERS = /^(?:cc|bcc|reply-to|resent-.*|list-.*|precedence)$/i;
/** A long word has no place to fold, and an SMTP line ends at 998 bytes. */
const UNFOLDABLE = /\S{200}/;
/** `value` in encoded words of at most 75 characters, which fold between any two. */
function encodedWords(value: string) {
  const words = [""];
  for (const character of value.toWellFormed()) {
    const word = words.at(-1) + character;
    if (Buffer.byteLength(word) > 45) {
      words.push(character);
    } else {
      words[words.length - 1] = word;
    }
  }
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word).toBase64()}?=`).join(" ");
}
const one = (value: string) => {
  const address = parseAddress(value);
  if (address === undefined) {
    throw new Error("Invalid mailbox");
  }
  return { address };
};
function build(
  s: SMTPServer,
  input: Message<Uint8Array | Readable>,
  id: string,
  now: Date,
  copyAllowed: (address: string) => boolean,
  copies: boolean,
) {
  const own = input.mailboxes;
  const headers = new Map<string, { name: string; value: string }>();
  const add = (name: string, raw: string | Array<string>) => {
    const value = Array.isArray(raw) ? (raw[0] ?? "") : raw;
    if (!headerName.test(name) || typeof value !== "string" || !safeValue(value)) {
      throw new Error("Invalid header");
    }
    const lower = name.toLowerCase();
    headers.set(lower, { name, value });
  };
  for (const group of s.email_headers ?? []) {
    for (const [k, v] of Object.entries(group ?? {})) {
      if (!own || !LIST_HEADERS.test(k)) {
        add(k, v);
      }
    }
  }
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    add(k, v);
  }
  if (!safeValue(input.from) || !safeValue(input.subject) || input.to.some((v) => !safeValue(v))) {
    throw new Error("Invalid address or subject");
  }
  const returnPath = headers.get("return-path")?.value;
  headers.delete("return-path");
  // Filter copies after merging server settings, so configured Cc/Bcc obey the same policy.
  // A message without copies (marketing) drops message and server Cc/Bcc entirely.
  const filtered = (value: string | undefined) =>
    copies
      ? value
          ?.split(",")
          .filter((part) => {
            const address = parseAddress(trimSpace(part));
            return address === undefined || copyAllowed(address);
          })
          .join(",")
      : undefined;
  const cc = own ? undefined : filtered(headers.get("cc")?.value);
  headers.delete("cc");
  const bcc = own ? undefined : filtered(headers.get("bcc")?.value);
  headers.delete("bcc");
  headers.delete("message-id");
  const from = own ? { ...own.from } : (headers.get("from")?.value ?? input.from);
  const to = own ? own.to.map((a) => ({ ...a })) : (headers.get("to")?.value ?? [...input.to]);
  const subject =
    own && UNFOLDABLE.test(input.subject)
      ? { prepared: true, foldLines: true, value: encodedWords(input.subject) }
      : own
        ? input.subject
        : (headers.get("subject")?.value ?? input.subject);
  const date = own ? now : (headers.get("date")?.value ?? now);
  for (const field of [
    "from",
    "to",
    "subject",
    "date",
    "content-type",
    "content-transfer-encoding",
  ]) {
    headers.delete(field);
  }
  if (s.dkim && headers.has("dkim-signature")) {
    throw new Error("Duplicate signature");
  }
  const attachments = (input.attachments ?? []).map((a) => {
    if (![a.name, a.cid ?? "", a.contentType ?? ""].every(safeValue)) {
      throw new Error("Invalid attachment");
    }
    return {
      filename: a.name,
      // A view: a campaign's messages share one buffer, which nothing here writes to.
      content:
        "byteLength" in a.content
          ? Buffer.from(a.content.buffer, a.content.byteOffset, a.content.byteLength)
          : a.content,
      ...(a.cid ? { cid: a.cid } : {}),
      ...(a.contentType ? { contentType: a.contentType } : {}),
      contentDisposition:
        a.disposition ?? (a.inline ? ("inline" as const) : ("attachment" as const)),
    };
  });
  const customHeaders = Array.from(headers.values(), ({ name: key, value }) => ({ key, value }));
  // Nodemailer 10 supports explicit address objects here. The separately pinned
  // @types/nodemailer 8 envelope type omits them. Keep this adapter at the SDK
  // boundary so an already parsed mailbox cannot be expanded as an address list.
  const named = own
    ? new Set([...own.to, ...own.cc, ...own.bcc].map(({ address }) => address))
    : input.to;
  const envelope = {
    from: one(returnPath || input.from),
    to: [
      ...Array.from(named, one),
      ...(cc ? cc.split(",").map((value) => one(trimSpace(value))) : []),
      ...(bcc ? bcc.split(",").map((value) => one(trimSpace(value))) : []),
    ],
  } as unknown as { from: string; to: Array<string> };
  return {
    from,
    to,
    // Nodemailer takes a prepared value for any header; its types name only text for this one.
    subject: subject as string,
    messageId: id,
    date,
    ...(own?.cc.length ? { cc: own.cc.map((a) => ({ ...a })) } : cc ? { cc } : {}),
    ...(own?.bcc.length ? { bcc: own.bcc.map((a) => ({ ...a })) } : bcc ? { bcc } : {}),
    envelope,
    ...(input.contentType === "plain"
      ? { text: Buffer.from(input.body) }
      : {
          html: Buffer.from(input.body),
          ...(input.altBody ? { text: Buffer.from(input.altBody) } : {}),
        }),
    headers: customHeaders,
    attachments,
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}
/** The host a generated Message-ID is named with: the root URL's host, else `localhost`. */
export function rootDomain(rootUrl: string): string {
  try {
    return new URL(rootUrl).hostname || "localhost";
  } catch {
    return "localhost";
  }
}
/**
 * A Message-ID chosen before a message is handed to the emailer, so a record of it can be written
 * first (B108). The emailer sends a message with the Message-ID the caller supplies.
 */
export function newMessageId(rootUrl: string): string {
  return `<${crypto.randomUUID()}@${rootDomain(rootUrl)}>`;
}
function suppliedId(
  s: SMTPServer | undefined,
  m: Message<Uint8Array | Readable>,
): string | undefined {
  let result: string | undefined;
  for (const group of s?.email_headers ?? []) {
    for (const [k, v] of Object.entries(group ?? {})) {
      if (k.toLowerCase() === "message-id") {
        result = v;
      }
    }
  }
  for (const [k, v] of Object.entries(m.headers ?? {})) {
    if (k.toLowerCase() === "message-id") {
      result = Array.isArray(v) ? v[0] : v;
    }
  }
  return m.messageId || result || undefined;
}
function createPool(server: SMTPServer, temporary = false): Pool {
  let resolve!: () => void;
  const done = new Promise<void>((finish) => {
    resolve = finish;
  });
  return {
    limit: temporary ? 1 : server.max_conns,
    createTransport: (state) => makeTransport(server, temporary, state),
    idleMs: idleTimeout(server, temporary),
    lanes: new Set(),
    active: 0,
    rotations: 0,
    operations: new Set(),
    retired: false,
    stopped: false,
    done,
    resolve,
  };
}

/** What a push is given besides its message: its context, and its wait for a start slot. */
export interface PushDelivery {
  readonly context: PushContext;
  /**
   * `false` sends to `message.to` only: Cc/Bcc from the message and from the server's
   * `email_headers` are dropped. Marketing sends use it (one admitted recipient).
   */
  readonly copies?: boolean;
  /** A test send's own pool (B101). */
  readonly testPool?: boolean;
  /** The start slot; none starts at once. The 60 s push deadline (D49) begins after it. */
  readonly wait?: StartWait;
}

/**
 * The instance's one SMTP sender (14-projects section 7): its pools are shared by every project, and
 * each push carries its project's context. Only the dispatcher builds one (src/messaging/dispatcher.ts).
 */
export function createEmailer(options: {
  smtp: () => Array<SMTPServer>;
  clock: Clock;
  select?: (count: number) => number;
  id?: () => string;
}) {
  const pools = new Map<string, Pool>();
  // Test sends (B101) use their own pools, keyed like real ones but apart from them, so a stalled
  // test cannot take the place of a real send that shares its server.
  const testPools = new Map<string, Pool>();
  const retired = new Set<Pool>();
  const selection = options.select ?? ((n: number) => Math.floor(Math.random() * n));
  const id = options.id ?? (() => crypto.randomUUID());
  let closed = false;
  let closing: Promise<void> | undefined;
  function createLane(pool: Pool): Lane {
    const state: SocketState = {
      stopped: false,
      onConnect() {
        lane.messages = 0;
        lane.sessionClosed = false;
      },
      onEnding() {
        if (!lane.busy && !state.stopped) {
          dropLane(pool, lane, false);
          pump(pool);
        }
      },
      onClose() {
        if (state.stopped || !lane.busy) {
          dropLane(pool, lane, false);
        }
        finishPool(pool);
        pump(pool);
      },
      onSessionAvailable() {
        if (!state.stopped && !lane.sessionClosed) {
          lane.available = true;
          lane.quitting = false;
        }
      },
      onSessionQuitting() {
        lane.ready = false;
        lane.available = false;
        lane.quitting = true;
      },
      onSessionClosed() {
        lane.ready = false;
        lane.available = false;
        lane.quitting = false;
        lane.sessionClosed = true;
        if (!lane.busy && !state.stopped) {
          dropLane(pool, lane, false);
          pump(pool);
        }
      },
    };
    const lane: Lane = {
      state,
      transport: pool.createTransport(state),
      busy: false,
      ready: false,
      available: false,
      quitting: false,
      sessionClosed: false,
      releasing: false,
      messages: 0,
      rotated: false,
      freeSince: 0,
    };
    lane.transport.on("clear", () => {
      state.onSessionClosed();
    });
    lane.transport.on("idle", () => {
      if (
        lane.busy ||
        state.stopped ||
        lane.rotated ||
        !lane.available ||
        lane.sessionClosed ||
        lane.quitting
      ) {
        return;
      }
      if (!socketOpen(state.socket)) {
        dropLane(pool, lane, false);
        pump(pool);
        return;
      }
      if (!lane.ready) {
        lane.freeSince = options.clock.now().getTime();
      }
      lane.ready = true;
      lane.releasing = false;
      pump(pool);
    });
    pool.lanes.add(lane);
    return lane;
  }
  /**
   * Hand mail only to a ready open session. After a successful send below MAX_MESSAGES Nodemailer
   * releases the connection on its next turn: wait for that idle event before opening a spare slot.
   * A reset after a refusal can take much longer: use a spare slot in the meantime, and measure
   * idle age only once the session is actually released.
   */
  function findReadyLane(pool: Pool, now: number): { lane?: Lane; releasing: boolean } {
    let releasing = false;
    for (const lane of pool.lanes) {
      if (lane.busy || lane.state.stopped) {
        continue;
      }
      if (lane.sessionClosed || !socketOpen(lane.state.socket)) {
        dropLane(pool, lane, false);
        continue;
      }
      if (lane.ready || lane.quitting) {
        if (now - lane.freeSince >= pool.idleMs) {
          // A peer may leave QUIT unanswered even when this is the only connection.
          dropLane(pool, lane, true);
          continue;
        }
        if (lane.ready && lane.available && lane.transport.isIdle()) {
          return { lane, releasing: false };
        }
      }
      if (lane.releasing) {
        releasing = true;
      }
    }
    return { releasing };
  }
  /** Stop the library queue first. Even a closing socket still counts towards max_conns. */
  function dropLane(pool: Pool, lane: Lane, force: boolean) {
    lane.ready = false;
    lane.available = false;
    lane.quitting = false;
    lane.releasing = false;
    if (!lane.state.stopped) {
      lane.state.stopped = true;
      resumeLane(lane.state);
      lane.transport.close();
    }
    if (!lane.state.socket) {
      if (pool.lanes.delete(lane) && lane.rotated && !pool.stopped) {
        lane.rotated = false;
        pool.rotations++;
      }
    } else if (force) {
      lane.rotated = false;
      lane.state.socket.destroy();
    }
  }
  function stopPool(pool: Pool, force: boolean) {
    pool.stopped = true;
    pool.rotations = 0;
    for (const lane of pool.lanes) {
      dropLane(pool, lane, force);
    }
  }
  function finishPool(pool: Pool) {
    if (!pool.retired || pool.operations.size !== 0) {
      return;
    }
    if (!pool.stopped) {
      // An obsolete configuration has no more users. Shutdown has its own five-second drain.
      stopPool(pool, !closed);
    }
    if (pool.lanes.size === 0) {
      retired.delete(pool);
      pool.resolve();
    }
  }
  function retire(pool: Pool) {
    if (pool.retired) {
      return;
    }
    pool.retired = true;
    retired.add(pool);
    finishPool(pool);
  }
  function cancelPool(pool: Pool) {
    stopPool(pool, true);
    for (const operation of Array.from(pool.operations)) {
      operation.cancel();
    }
    retired.delete(pool);
    pool.resolve();
  }
  function pump(pool: Pool) {
    if (pool.stopped) {
      pool.rotations = 0;
      return;
    }
    for (const operation of Array.from(pool.operations)) {
      if (pool.active >= pool.limit) {
        break;
      }
      if (operation.started) {
        continue;
      }
      const now = options.clock.now().getTime();
      const left = operation.deadline - now;
      if (left <= 0) {
        continue;
      }
      const { lane: ready, releasing } = findReadyLane(pool, now);
      const canConnect = left >= NEW_CONNECTION_MS || pool.rotations > 0;
      const canOpen = canConnect && !releasing && pool.lanes.size < pool.limit;
      if (!ready && !canOpen) {
        if (canConnect) {
          break;
        }
        continue;
      }
      if (!operation.admit()) {
        continue;
      }
      const lane = ready ?? createLane(pool);
      if (!ready && pool.rotations > 0) {
        pool.rotations--;
      }
      operation.start(lane);
    }
    const now = options.clock.now().getTime();
    let hasWaiter = false;
    for (const operation of pool.operations) {
      if (!operation.started && operation.deadline > now) {
        hasWaiter = true;
        break;
      }
    }
    pool.rotations = hasWaiter
      ? Math.min(pool.rotations, Math.max(0, pool.limit - pool.lanes.size))
      : 0;
  }
  function reconcile(servers: Array<SMTPServer>) {
    const keys = new Set(servers.map((s) => JSON.stringify(s)));
    for (const table of [pools, testPools]) {
      for (const [key, pool] of table) {
        if (!keys.has(key)) {
          table.delete(key);
          retire(pool);
        }
      }
    }
  }
  function dispatch(
    server: SMTPServer | undefined,
    message: Message<Uint8Array | Readable>,
    delivery: PushDelivery,
    temporary = false,
    startedAt = options.clock.now().getTime(),
    composed?: Omit<Built, "onEnvelope">,
  ): EmailerDispatch {
    const { context } = delivery;
    const copies = delivery.copies ?? true;
    const testPool = delivery.testPool ?? false;
    const serverId = suppliedId(server, message);
    const messageId = serverId ?? `<${id()}@${context.domain}>`;
    const localOutcome = (): Outcome => ({
      messageId,
      status: "proven-not-accepted",
      stage: "local",
      accepted: [],
      rejected: [],
    });
    const notPermittedOutcome = (): Outcome => ({
      messageId,
      status: "proven-not-accepted",
      stage: "not-permitted",
      accepted: [],
      rejected: [],
    });
    const waitTimeoutOutcome = (): Outcome => ({
      messageId,
      status: "proven-not-accepted",
      stage: "wait-timeout",
      accepted: [],
      rejected: [],
    });
    const notStartedOutcome = (): Outcome => ({
      messageId,
      status: "proven-not-accepted",
      stage: "not-started",
      accepted: [],
      rejected: [],
    });
    const done = (outcome: Outcome): EmailerDispatch => ({
      messageId,
      result: Promise.resolve(outcome),
      refusals: () => ({}),
      release: () => true,
    });
    const local = () => done(localOutcome());
    // A closed emailer never starts a message: the work is handed back (not-started), not failed.
    if (closed) {
      return done(notStartedOutcome());
    }
    if (!server || !validServer(server) || !/^<[^<>\s@]+@[^<>\s@]+>$/.test(messageId)) {
      return local();
    }
    let data: ReturnType<typeof build> | Built;
    let envelope: SentEnvelope | undefined;
    try {
      data = composed
        ? { ...composed, onEnvelope: (sent) => (envelope = sent) }
        : build(
            server,
            message,
            messageId,
            options.clock.now(),
            (address) => context.copyAllowed(address),
            copies,
          );
    } catch {
      return local();
    }
    if (options.clock.now().getTime() - startedAt >= (temporary ? 10_000 : 60_000)) {
      return local();
    }

    let timer: AbortController | undefined;
    let resolve!: (outcome: Outcome) => void;
    const result = new Promise<Outcome>((finish) => {
      resolve = finish;
    });
    let settled = false;
    let pool: Pool | undefined;
    let operation: Operation | undefined;
    let lane: Lane | undefined;

    const complete = (outcome: Outcome) => {
      if (settled) {
        return;
      }
      settled = true;
      timer?.abort();
      if (pool && operation) {
        pool.operations.delete(operation);
        if (lane) {
          pool.active--;
          lane.busy = false;
          lane.ready = false;
          if (
            outcome.stage !== "setup" &&
            outcome.stage !== "local" &&
            outcome.stage !== "not-permitted" &&
            outcome.stage !== "wait-timeout" &&
            outcome.stage !== "not-started"
          ) {
            lane.messages++;
          }
          const planned =
            !lane.state.stopped && outcome.status === "accepted" && lane.messages >= MAX_MESSAGES;
          lane.rotated = planned;
          lane.releasing =
            !lane.state.stopped && !lane.sessionClosed && outcome.status === "accepted" && !planned;
          if (lane.sessionClosed || !socketOpen(lane.state.socket)) {
            dropLane(pool, lane, false);
          } else if (!lane.state.stopped && !planned && lane.transport.isIdle()) {
            lane.available = true;
            lane.ready = true;
          }
        }
        finishPool(pool);
        if (lane) {
          pump(pool);
        }
      }
      resolve(outcome);
    };

    void (async () => {
      if (delivery.wait) {
        // The start slot (14-projects section 7). A wait that rejects (bounded, or its sender
        // stopped) never started: the work is handed back.
        try {
          await delivery.wait();
        } catch {
          if (!settled) {
            complete(notStartedOutcome());
          }
          return;
        }
      }
      if (settled || closed) {
        if (!settled) {
          complete(notStartedOutcome());
        }
        return;
      }
      if (!permitted(context)) {
        complete(notPermittedOutcome());
        return;
      }

      const remaining = temporary ? 10_000 : 60_000;
      const deadline = options.clock.now().getTime() + remaining;
      const armTimer = (ms: number) => {
        timer?.abort();
        const timeout = new AbortController();
        timer = timeout;
        void new Promise<void>((resolve) => {
          resolve(options.clock.sleep(ms, timeout.signal));
        }).then(
          () => {
            if (settled || timer !== timeout) {
              return;
            }
            if (operation) {
              operation.cancel();
            } else {
              complete(waitTimeoutOutcome());
            }
          },
          () => {},
        );
      };
      armTimer(remaining);

      if (temporary) {
        pool = createPool(server, true);
      } else {
        const key = JSON.stringify(server);
        const table = testPool ? testPools : pools;
        pool = table.get(key) ?? createPool(server);
        table.set(key, pool);
      }
      if (temporary) {
        pool.retired = true;
        retired.add(pool);
      }

      // The queued operation's methods reach it by its own name, and the pool it runs on by a constant:
      // both are assigned once above, before any method can run.
      const queuedPool = pool;
      const queued: Operation = {
        get started() {
          return lane !== undefined;
        },
        deadline,
        cancel() {
          if (lane && !queuedPool.stopped) {
            dropLane(queuedPool, lane, true);
          }
          // A queued operation that never started has not touched SMTP. Once close() has begun,
          // it is handed back as not-started, so its row stays queued instead of failing (B92).
          // Otherwise its 60 s wait for a connection expired without touching any socket (B193b).
          complete(
            queued.started
              ? {
                  messageId,
                  status: "ambiguous",
                  stage: "unknown",
                  accepted: [],
                  rejected: [],
                  ...refusalsOf(envelope?.rejectedErrors),
                }
              : closed
                ? notStartedOutcome()
                : waitTimeoutOutcome(),
          );
        },
        admit() {
          // A message can have waited here while sending was put on hold or the inbox was turned off.
          if (!permitted(context)) {
            complete(notPermittedOutcome());
            return false;
          }
          return true;
        },
        start(taken) {
          queuedPool.active++;
          lane = taken;
          lane.busy = true;
          lane.ready = false;
          lane.available = false;
          lane.quitting = false;
          lane.releasing = false;
          // D216 (B193b): ordinary mail gets 60 s to wait for a connection and 60 s once it has
          // one, so waiting no longer cuts a healthy send mid-flight. Temporary SMTP tests keep
          // their single 10 s total bound.
          if (!temporary) {
            armTimer(60_000);
          }
          const { transport } = lane;
          // The executor turns a synchronous throw from the transport into a rejection, so
          // nothing after the hand-off to a pool can throw out of `push`.
          void new Promise<{
            accepted: Array<unknown>;
            rejected: Array<unknown>;
            rejectedErrors?: Array<RefusedRecipient> | undefined;
            response: string;
          }>((resolve) => {
            resolve(transport.sendMail(data));
          })
            .then((info) =>
              complete({
                messageId,
                status: "accepted",
                stage: "smtp-complete",
                accepted: info.accepted.map(String),
                rejected: info.rejected.map(String),
                reply: info.response,
                host: server.host,
                ...refusalsOf(info.rejectedErrors),
              }),
            )
            .catch((error: unknown) => {
              const e = error as {
                command?: string;
                timeoutType?: string;
                ownerConnectRefused?: boolean;
                ownerAuthNotAccepted?: boolean;
                response?: string;
                responseCode?: number;
                rejected?: Array<unknown>;
                rejectedErrors?: Array<RefusedRecipient>;
              };
              const rejected =
                e.rejected?.map(String) ??
                e.rejectedErrors?.flatMap((r) => (r.recipient ? [r.recipient] : [])) ??
                [];
              if (
                e.ownerConnectRefused ||
                e.ownerAuthNotAccepted ||
                (e.command?.startsWith("AUTH ") &&
                  e.responseCode &&
                  e.responseCode >= 400 &&
                  e.responseCode < 600 &&
                  /^\d{3}[ -]/.test(e.response ?? ""))
              ) {
                complete({
                  messageId,
                  status: "proven-not-accepted",
                  stage: "setup",
                  accepted: [],
                  rejected: [],
                  ...(e.response ? { reply: e.response } : {}),
                  ...(e.ownerConnectRefused ||
                  (e.command?.startsWith("AUTH ") &&
                    e.responseCode &&
                    e.responseCode >= 400 &&
                    e.responseCode < 500 &&
                    /^4\d{2}[ -]/.test(e.response ?? ""))
                    ? { retry: "transient" as const }
                    : {}),
                });
              } else if (
                e.command === "RCPT TO" &&
                Array.isArray(e.rejected) &&
                e.rejected.length &&
                e.rejectedErrors?.length === e.rejected.length &&
                e.rejectedErrors.every(
                  (r) =>
                    r.recipient &&
                    r.command === "RCPT TO" &&
                    r.responseCode &&
                    r.responseCode >= 400 &&
                    r.responseCode < 600 &&
                    r.response?.startsWith(`${r.responseCode} `),
                )
              ) {
                complete({
                  messageId,
                  status: "proven-not-accepted",
                  stage: "recipients",
                  accepted: [],
                  rejected,
                  reply: e.rejectedErrors.map((r) => r.response).join("; "),
                  ...refusalsOf(e.rejectedErrors),
                  ...(e.rejectedErrors.some(
                    (r) => r.responseCode !== undefined && r.responseCode < 500,
                  )
                    ? { retry: "transient" as const }
                    : {}),
                });
              } else if (e.timeoutType === "GREETING_TIMEOUT") {
                // No greeting arrived, and a client writes nothing before the greeting, so nothing
                // reached the server and nothing was accepted (B118a). Like a refused connection, it
                // is proven not sent: a transactional send retries it, and no send is resent here.
                complete({
                  messageId,
                  status: "proven-not-accepted",
                  stage: "setup",
                  accepted: [],
                  rejected: [],
                  retry: "transient",
                });
              } else {
                complete({
                  messageId,
                  status: "ambiguous",
                  stage: rejected.length ? "recipients" : "unknown",
                  accepted: [],
                  rejected,
                  ...(e.response && e.responseCode && e.responseCode >= 400 && e.responseCode < 600
                    ? { reply: e.response }
                    : {}),
                  ...refusalsOf(envelope?.rejectedErrors),
                });
              }
            });
        },
      };
      operation = queued;
      pool.operations.add(operation);
      pump(pool);
    })();

    return {
      messageId,
      result,
      refusals: () => refusalsOf(envelope?.rejectedErrors),
      release() {
        if (settled) {
          return true;
        }
        if (operation?.started) {
          return false;
        }
        // Not started on a connection: nothing reached SMTP. Settling removes a queued operation from
        // its pool, and the start path checks `settled` after its wait, so it never starts now.
        complete(notStartedOutcome());
        return true;
      },
    };
  }
  /**
   * Picks the message's server and sends it. The caller (the dispatcher's sender) runs the hold check
   * before it; the emailer runs it again at the start, after the wait.
   */
  function push(message: Message, delivery: PushDelivery): EmailerDispatch {
    const startedAt = options.clock.now().getTime();
    return dispatch(closed ? undefined : choose(message), message, delivery, false, startedAt);
  }
  function choose(message: Message<Uint8Array | Readable>): SMTPServer | undefined {
    const servers = structuredClone(options.smtp()).filter((s) => s.enabled);
    reconcile(servers);
    let bucket =
      message.messenger && message.messenger !== "email"
        ? servers.filter((s) => s.name === message.messenger)
        : servers.filter((s) => !s.exclude_from_default);
    if (!message.messenger || message.messenger === "email") {
      const from = bareAddress(message.from);
      const exact = bucket.filter((s) =>
        (s.from_addresses ?? []).some((value) => simpleLower(trimSpace(value)) === from),
      );
      const domain = from.split("@").at(-1);
      const domains = bucket.filter(
        (s) =>
          domain &&
          (s.from_addresses ?? []).some((value) => simpleLower(trimSpace(value)) === domain),
      );
      bucket = exact.length ? exact : domains.length ? domains : bucket;
    }
    const index = bucket.length ? selection(bucket.length) : -1;
    return bucket[index];
  }
  /**
   * Picks the server and builds the message now, to be sent later. Undefined when no server can take
   * it; throws when the message cannot be built.
   */
  function compose(
    message: Message<Readable>,
    context: PushContext,
  ): Composed<EmailerDispatch, [PushDelivery]> | undefined {
    const server = closed ? undefined : choose(message);
    if (!server || !validServer(server)) {
      return undefined;
    }
    const messageId = message.messageId ?? `<${id()}@${context.domain}>`;
    const data = build(
      server,
      message,
      messageId,
      options.clock.now(),
      (address) => context.copyAllowed(address),
      true,
    );
    const mime = new MailComposer({ ...data, newline: "windows" }).compile();
    return {
      messageId,
      raw: () => mime.createReadStream(),
      signed: !!server.dkim,
      send: (source, delivery) =>
        dispatch(server, { ...message, messageId }, delivery, false, undefined, {
          envelope: data.envelope,
          raw: source,
          messageId,
        }),
    };
  }
  return {
    push,
    compose,
    /** The SMTP settings test: a temporary pool for `server`, with Cc/Bcc kept. */
    test: (server: SMTPServer, message: Message, delivery: PushDelivery) => {
      const startedAt = options.clock.now().getTime();
      return dispatch(structuredClone(server), message, delivery, true, startedAt);
    },
    /** True once close() has begun: nothing new starts, and the loops claim nothing. */
    get closed() {
      return closed;
    },
    close() {
      if (closing) {
        return closing;
      }
      closed = true;
      for (const pool of [...pools.values(), ...testPools.values()]) {
        retire(pool);
      }
      pools.clear();
      testPools.clear();
      const draining = [...retired];
      const timer = new AbortController();
      closing = (async () => {
        const timeout = options.clock.sleep(5000, timer.signal).then(
          () => {
            for (const pool of draining) {
              if (retired.has(pool)) {
                cancelPool(pool);
              }
            }
          },
          () => {},
        );
        await Promise.all(draining.map((pool) => pool.done));
        timer.abort();
        await timeout;
      })();
      return closing;
    },
  };
}
