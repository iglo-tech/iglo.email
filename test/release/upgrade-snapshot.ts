// The previous release's project GET operations except LIVE, for the rows its collections name.
// Missing parameters, missing rows and unexpected statuses fail. Draft sources and unknown inbox
// UUIDs return 404, virus-blocked sources and attachments 403. Only 200 downloads are hashed.
// The caller compares the held copies and, while sending, the answers that should stay the same.
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { asBody } from "@/test/read-body";

type Json = null | boolean | number | string | Array<Json> | { [key: string]: Json };
export type Get = (path: string) => Promise<Response>;
export type Snapshot = Record<string, Json>;

/** Operations whose answer is not stored data, each with what makes it differ. */
const LIVE: Record<string, string> = {
  "/api/openapi.json": "the release's own description",
  "/api/logs": "the running process's log",
  "/api/mcp": "a protocol endpoint, not data",
  "/api/public/captcha/altcha": "a new challenge for each request",
  "/api/users/{id}/twofa/totp": "a new secret for each request",
  "/api/sending/capacity": "a forecast from the current time",
};
const INBOX = "/api/inbox/";
const THREADS = "/api/inbox/threads";
const THREAD = "/api/inbox/threads/{uuid}";
const MESSAGES = "/api/inbox/messages/{uuid}/";
const RAW = "/api/inbox/messages/{uuid}/raw";
const ATTACHMENT = "/api/inbox/attachments/{uuid}";
const DRAFT = "/api/inbox/drafts/{uuid}";
const MAILBOXES = "/api/inbox/mailboxes";
const CONTACTS = "/api/inbox/contacts";
/** Asked for one contact of one mailbox. */
const TRUST = "/api/inbox/contacts/trust";
/** Read as bytes: their checksum is compared. */
const FILES = new Set([RAW, ATTACHMENT]);
const NOBODY = "00000000-0000-4000-8000-000000000000";
/** Every use of an account moves these. */
const TIMES = new Set(["loggedin_at"]);
/** The one report without dates to ask for: its week ends at the request. */
const WEEK = "/api/deliverability/reputation";
const WINDOW = new Set([...TIMES, "from", "to"]);

/** What the caller stored, for the parameters no collection names. */
export interface Known {
  /** Days around everything stored before and during the check, as YYYY-MM-DD; at most 400. */
  readonly from: string;
  readonly to: string;
  readonly email: string;
  readonly externalId: string;
  /** Null for a project without a mailbox: its inbox must be empty. */
  readonly inbox: {
    /** A word that mail in the inbox has. */
    readonly word: string;
    /** Threads that were merged into another one, which they still open. */
    readonly merged: ReadonlyArray<string>;
  } | null;
}
const COUNTS = ["views", "clicks", "total_views", "total_clicks", "bounces"];
/** Path values that a document describes only as text. */
const TYPES: Record<string, ReadonlyArray<string>> = {
  "/api/lists/analytics/{type}": [...COUNTS, "links", "subscriptions", "unsubscriptions"],
  "/api/campaigns/analytics/{type}": [...COUNTS, "links"],
  "/api/maintenance/analytics/{type}/export": ["views", "clicks"],
};
/** The collection whose rows a required `id` in the query names. */
const ROWS: Record<string, string> = {
  "/api/lists/analytics/{type}": "/api/lists",
  "/api/campaigns/analytics/{type}": "/api/campaigns",
  "/api/sequences/counts": "/api/sequences",
};

interface Parameter {
  name: string;
  in: string;
  required?: boolean;
  schema?: { enum?: Array<string> };
}

const isObject = (value: Json | undefined): value is { [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An answer as stored data. */
export function parse(text: string, left = TIMES): Json {
  try {
    return asBody<Json>(
      JSON.parse(text, (key, value: Json) => (left.has(key) ? undefined : value)),
    );
  } catch {
    // An export or a rendered preview.
    return text;
  }
}

/** The rows of a collection's answer, whether a page or a plain array. */
function rowsIn(answer: Json, path: string): Array<Json> {
  const data = isObject(answer) ? answer.data : undefined;
  if (isObject(data) && Array.isArray(data.threads)) {
    equal(data.next, null, `${path}: more threads than one page`);
    return data.threads;
  }
  if (!isObject(data)) {
    return Array.isArray(data) ? data : [];
  }
  const rows = Array.isArray(data.results) ? data.results : [];
  if (typeof data.total === "number" && Array.isArray(data.results)) {
    equal(rows.length, data.total, `${path}: rows read of all there are`);
  }
  return rows;
}

const idsIn = (rows: Array<Json>, name = "id") =>
  rows.flatMap((row) => {
    const id = isObject(row) ? row[name] : undefined;
    return typeof id === "number" || typeof id === "string" ? [String(id)] : [];
  });

/** The GET paths of a release's OpenAPI document, as [path, parameters]. */
export async function readPaths(get: Get): Promise<Array<[string, Array<Parameter>]>> {
  const response = await get("/api/openapi.json");
  equal(response.status, 200, "/api/openapi.json");
  const { paths } = asBody<{
    paths: Record<
      string,
      { parameters?: Array<Parameter>; get?: { parameters?: Array<Parameter> } }
    >;
  }>(await response.json());
  return Object.entries(paths).flatMap(([path, item]): Array<[string, Array<Parameter>]> =>
    item.get && !(path in LIVE)
      ? [[path, [...(item.parameters ?? []), ...(item.get.parameters ?? [])]]]
      : [],
  );
}

/** Threads name the messages, files and drafts of the paths after them. */
const deep = (path: string) =>
  path === THREAD ? 1 : path.includes("{") || path in ROWS || path === TRUST ? 2 : 0;

const digest = async (response: Response) =>
  parse(
    JSON.stringify({
      type: response.headers.get("content-type"),
      name: response.headers.get("content-disposition"),
      sha256: new Bun.CryptoHasher("sha256").update(await response.bytes()).digest("hex"),
    }),
  );

export async function snapshot(
  get: Get,
  paths: Awaited<ReturnType<typeof readPaths>>,
  known: Known,
): Promise<Snapshot> {
  const answers: Snapshot = {};
  const ids = new Map<string, Array<string>>();
  /** What the threads hold, with the status that asking for its bytes must answer. */
  const messages = new Map<string, number>();
  const attachments = new Map<string, number>();
  const drafts = new Set<string>();
  const values: Record<string, string> = {
    per_page: "100",
    from: known.from,
    to: known.to,
    since: `${known.from}T00:00:00Z`,
    email: known.email,
    external_id: known.externalId,
  };
  const query = (path: string, parameters: Array<Parameter>) => {
    const search = new URLSearchParams();
    for (const { name, in: place, required } of parameters) {
      const value = name === "limit" && path.startsWith(INBOX) ? "100" : values[name];
      if (place !== "query") {
        continue;
      }
      if (value !== undefined) {
        search.append(name, value);
      } else if (required) {
        const rows = name === "id" ? ids.get(ROWS[path] ?? "") : undefined;
        ok(rows?.length, `${path}: no value for the required ${name}`);
        rows.forEach((id) => search.append(name, id));
      }
    }
    return search.size ? `?${search}` : "";
  };
  const read = async (path: string, expected = 200, file = false) => {
    const response = await get(path);
    if (file && response.status === expected && expected === 200) {
      answers[path] = await digest(response);
      return [];
    }
    // A message's page has a new nonce each time.
    const text = (await response.text()).replaceAll(/nonce="[^"]*"/g, "nonce");
    equal(response.status, expected, `${path}: ${text}`);
    const answer = parse(text, path === WEEK ? WINDOW : TIMES);
    answers[path] = answer;
    return rowsIn(answer, path);
  };
  /** Search drafts separately. A hit on another message can hide a draft's lost text. */
  const threads = async (parameters: Array<Parameter>) => {
    const views = parameters.find(({ name }) => name === "view")?.schema?.enum ?? [];
    ok(views.length, `${THREADS}: no views`);
    const found = new Set<string>(known.inbox?.merged);
    const q = known.inbox?.word ?? "word";
    const searches = views.map((view) => new URLSearchParams({ view }));
    searches.push(new URLSearchParams({ q }));
    if (views.includes("drafts")) {
      searches.push(new URLSearchParams({ view: "drafts", q }));
    }
    for (const search of searches) {
      search.set("limit", "100");
      const rows = await read(`${THREADS}?${search}`);
      equal(rows.length > 0, known.inbox !== null, `${THREADS}?${search}: whether it has rows`);
      idsIn(rows, "uuid").forEach((uuid) => found.add(uuid));
    }
    return [...found];
  };
  const thread = async (uuid: string) => {
    await read(`${THREADS}/${uuid}`);
    const { data } = asBody<{
      data: {
        messages: Array<{
          uuid: string;
          status: string;
          has_virus: boolean;
          attachments: Array<{ uuid: string }>;
        }>;
      };
    }>(answers[`${THREADS}/${uuid}`]);
    for (const message of data.messages) {
      const draft = message.status === "draft";
      messages.set(message.uuid, draft ? 404 : message.has_virus ? 403 : 200);
      message.attachments.forEach((file) =>
        attachments.set(file.uuid, message.has_virus ? 403 : 200),
      );
      if (draft) {
        drafts.add(message.uuid);
      }
    }
  };
  /** The uuids an inbox path is read with, each with the status it must answer. */
  const inInbox = (path: string): Array<[string, number]> => {
    if (!known.inbox) {
      return [[NOBODY, 404]];
    }
    if (path === RAW) {
      return [...messages];
    }
    if (path === ATTACHMENT) {
      return [...attachments];
    }
    const uuids = path.startsWith(MESSAGES)
      ? [...messages.keys()]
      : path === DRAFT
        ? [...drafts]
        : (ids.get(path.slice(0, path.indexOf("/{"))) ?? []);
    return uuids.map((uuid) => [uuid, 200]);
  };
  // The collections first: the other paths name their rows.
  for (const [path, parameters] of paths.toSorted(([a], [b]) => deep(a) - deep(b))) {
    if (path === THREADS) {
      ids.set(path, await threads(parameters));
      continue;
    }
    if (path === TRUST) {
      for (const mailbox of ids.get(MAILBOXES) ?? []) {
        for (const address of ids.get(CONTACTS) ?? []) {
          await read(`${path}?${new URLSearchParams({ mailbox, address })}`);
        }
      }
      continue;
    }
    if (path.startsWith(INBOX) && path.includes("{")) {
      const found = inInbox(path);
      ok(found.length, `${path}: nothing stored to read it with`);
      for (const [uuid, status] of found) {
        await (path === THREAD && known.inbox
          ? thread(uuid)
          : read(path.replace("{uuid}", uuid), status, FILES.has(path)));
      }
      continue;
    }
    const name = /\{(\w+)\}/.exec(path)?.[1];
    if (!name) {
      const rows = await read(path + query(path, parameters));
      if (path.startsWith(INBOX)) {
        equal(rows.length > 0, known.inbox !== null, `${path}: whether it has rows`);
      }
      ids.set(
        path,
        idsIn(rows, path === CONTACTS ? "address" : path.startsWith(INBOX) ? "uuid" : "id"),
      );
      continue;
    }
    const found =
      parameters.find((parameter) => parameter.name === name)?.schema?.enum ??
      TYPES[path] ??
      (name === "external_id" ? [known.externalId] : ids.get(path.slice(0, path.indexOf("/{"))));
    ok(found?.length, `${path}: nothing stored to read it with`);
    for (const value of found) {
      await read(path.replace(`{${name}}`, encodeURIComponent(value)) + query(path, parameters));
    }
  }
  return answers;
}

/** What a release may change, applied to the new answers so that every other difference fails. */
export interface Allowed {
  /** Permissions added to the built-in Super Admin role, and to nothing else. */
  readonly superAdmin: ReadonlyArray<string>;
  /** New instance settings with the values they must have. */
  readonly settings: Readonly<Record<string, Json>>;
  /** Instance settings a migration rewrites when they hold exactly `from`. */
  readonly migrated?: Readonly<Record<string, { readonly from: Json; readonly to: Json }>>;
  /** New fields of an Inbox message with the values they must have on mail received earlier. */
  readonly message: Readonly<Record<string, Json>>;
}

/** `value` with `change` made to the built-in role's permissions, wherever the role appears. */
function superAdmin(value: Json, change: (permissions: Array<Json>) => Array<Json>): Json {
  if (Array.isArray(value)) {
    return value.map((item) => superAdmin(item, change));
  }
  if (!isObject(value)) {
    return value;
  }
  const builtIn = value.id === 1 && value.name === "Super Admin";
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      builtIn && key === "permissions" && Array.isArray(item)
        ? change(item).map(String).sort()
        : superAdmin(item, change),
    ]),
  );
}

/** `value` with the `added` fields on every Inbox message that lacks them. */
function messageFields(value: Json, added: Allowed["message"]): Json {
  if (Array.isArray(value)) {
    return value.map((item) => messageFields(item, added));
  }
  if (!isObject(value)) {
    return value;
  }
  const fields = Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, messageFields(item, added)]),
  );
  return "has_virus" in value && "attachments" in value ? { ...added, ...fields } : fields;
}

/** `value` with the `sender` report of every Inbox message as the `sender_check` it replaced in v2.14.0. */
function senderChecks(value: Json): Json {
  if (Array.isArray(value)) {
    return value.map(senderChecks);
  }
  if (!isObject(value)) {
    return value;
  }
  const { sender, ...fields } = Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, senderChecks(item)]),
  );
  if (sender === undefined || !isObject(sender) || !("has_virus" in value)) {
    return sender === undefined ? fields : { ...fields, sender };
  }
  const hasPassed = [sender.spf, sender.dkim, sender.dmarc].includes("pass");
  const check = sender.level === "unchecked" ? "unchecked" : "unverified";
  return { ...fields, sender_check: hasPassed ? "verified" : check };
}

export function sameSnapshot(before: Snapshot, after: Snapshot, allowed: Allowed, label: string) {
  deepStrictEqual(Object.keys(after).sort(), Object.keys(before).sort(), `${label}: what exists`);
  for (const [path, old] of Object.entries(before)) {
    const now = after[path] ?? null;
    const isOlder = JSON.stringify(old).includes('"sender_check":');
    deepStrictEqual(
      superAdmin(isOlder ? senderChecks(now) : now, (has) => has),
      superAdmin(messageFields(old, allowed.message), (had) => [
        ...had,
        ...allowed.superAdmin.filter((permission) => !had.includes(permission)),
      ]),
      `${label}: ${path}`,
    );
  }
}

export function sameInstanceSettings(before: Snapshot, after: Snapshot, allowed: Allowed) {
  const added = Object.fromEntries(
    Object.entries(allowed.settings).filter(([key]) => !(key in before)),
  );
  const migrated = Object.fromEntries(
    Object.entries(allowed.migrated ?? {})
      .filter(([key, { from }]) => isDeepStrictEqual(before[key], from))
      .map(([key, { to }]) => [key, to]),
  );
  deepStrictEqual(after, { ...before, ...migrated, ...added }, "instance settings");
}
