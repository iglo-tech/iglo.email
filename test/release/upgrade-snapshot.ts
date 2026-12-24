// Everything an install answers through its API, for comparing two releases on the same data: every
// GET operation of the previous release's own OpenAPI document, for every row its collections name.
// Each must answer 200 with every row it counts: an operation without a value for a parameter it
// needs, an empty collection behind an {id}, and an error answer all fail.
// The caller asks a held restore, where nothing moves, so any difference is the upgrade's doing.
import { deepStrictEqual, equal, ok } from "node:assert/strict";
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
/** Operations of modules the check leaves off, by path prefix: each must answer 404. */
const OFF: Record<string, string> = { "/api/inbox/": "the inbox is off until it is configured" };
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
  if (!isObject(data)) {
    return Array.isArray(data) ? data : [];
  }
  const rows = Array.isArray(data.results) ? data.results : [];
  if (typeof data.total === "number" && Array.isArray(data.results)) {
    equal(rows.length, data.total, `${path}: rows read of all there are`);
  }
  return rows;
}

const idsIn = (rows: Array<Json>) =>
  rows.flatMap((row) =>
    isObject(row) && (typeof row.id === "number" || typeof row.id === "string")
      ? [String(row.id)]
      : [],
  );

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

const deep = (path: string) => Number(path.includes("{") || path in ROWS);

export async function snapshot(
  get: Get,
  paths: Awaited<ReturnType<typeof readPaths>>,
  known: Known,
): Promise<Snapshot> {
  const answers: Snapshot = {};
  const ids = new Map<string, Array<string>>();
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
      const value = values[name];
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
  const read = async (path: string, expected = 200) => {
    const response = await get(path);
    const text = await response.text();
    equal(response.status, expected, `${path}: ${text}`);
    const answer = parse(text, path === WEEK ? WINDOW : TIMES);
    answers[path] = answer;
    return rowsIn(answer, path);
  };
  // The collections first: the other paths name their rows.
  for (const [path, parameters] of paths.toSorted(([a], [b]) => deep(a) - deep(b))) {
    if (Object.keys(OFF).some((prefix) => path.startsWith(prefix))) {
      await read(path.replaceAll(/\{\w+\}/g, "1"), 404);
      continue;
    }
    const name = /\{(\w+)\}/.exec(path)?.[1];
    if (!name) {
      ids.set(path, idsIn(await read(path + query(path, parameters))));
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

export function sameSnapshot(before: Snapshot, after: Snapshot, allowed: Allowed, label: string) {
  deepStrictEqual(Object.keys(after).sort(), Object.keys(before).sort(), `${label}: what exists`);
  for (const [path, old] of Object.entries(before)) {
    deepStrictEqual(
      superAdmin(after[path] ?? null, (has) => has),
      superAdmin(old, (had) => [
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
  deepStrictEqual(after, { ...before, ...added }, "instance settings");
}
