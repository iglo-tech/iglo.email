// Everything an install answers through its API, for comparing two releases on the same data: every
// GET operation of the previous release's own OpenAPI document, for every row its collections name.
// The caller asks a held restore, where nothing moves, so any difference is the upgrade's doing.
import { deepStrictEqual, equal } from "node:assert/strict";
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
/** Every use of an account moves these. */
const TIMES = new Set(["loggedin_at"]);
/** A report's window ends at the request. */
const WINDOW = new Set([...TIMES, "from", "to"]);
const REPORTS = "/api/deliverability/";

interface Parameter {
  name: string;
  in: string;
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

/** The ids in a collection's answer, whether a page or a plain array. */
function idsIn(answer: Json | undefined): Array<string> {
  const body = isObject(answer) ? answer.body : undefined;
  const data = isObject(body) ? body.data : undefined;
  const rows = isObject(data) ? data.results : data;
  return Array.isArray(rows)
    ? rows.flatMap((row) =>
        isObject(row) && (typeof row.id === "number" || typeof row.id === "string")
          ? [String(row.id)]
          : [],
      )
    : [];
}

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

const query = (parameters: Array<Parameter>) =>
  parameters.some(({ name }) => name === "per_page") ? "?per_page=100" : "";

export async function snapshot(
  get: Get,
  paths: Awaited<ReturnType<typeof readPaths>>,
): Promise<Snapshot> {
  const answers: Snapshot = {};
  const read = async (path: string) => {
    const response = await get(path);
    answers[path] = {
      status: response.status,
      body: parse(await response.text(), path.startsWith(REPORTS) ? WINDOW : TIMES),
    };
  };
  const plain = paths.filter(([path]) => !path.includes("{"));
  for (const [path, parameters] of plain) {
    await read(path + query(parameters));
  }
  const collections = new Map(
    plain.map(([path, parameters]) => [path, idsIn(answers[path + query(parameters)])]),
  );
  for (const [path, parameters] of paths) {
    const name = /\{(\w+)\}/.exec(path)?.[1];
    if (!name) {
      continue;
    }
    const kinds = parameters.find((parameter) => parameter.name === name)?.schema?.enum;
    for (const value of kinds ?? collections.get(path.slice(0, path.indexOf("/{"))) ?? []) {
      await read(path.replace(`{${name}}`, value) + query(parameters));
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

/** `value` without the permissions `allowed` adds to the built-in role, wherever it appears. */
function withoutNewPermissions(value: Json, allowed: Allowed, before: Json): Json {
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      withoutNewPermissions(item, allowed, Array.isArray(before) ? (before[index] ?? null) : null),
    );
  }
  if (!isObject(value)) {
    return value;
  }
  const old = isObject(before) ? before : {};
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (key === "permissions" && value.id === 1 && Array.isArray(item)) {
        const had = Array.isArray(old[key]) ? old[key] : [];
        return [
          key,
          item.filter(
            (permission) =>
              had.includes(permission) || !allowed.superAdmin.includes(String(permission)),
          ),
        ];
      }
      return [key, withoutNewPermissions(item, allowed, old[key] ?? null)];
    }),
  );
}

export function sameSnapshot(before: Snapshot, after: Snapshot, allowed: Allowed, label: string) {
  deepStrictEqual(Object.keys(after).sort(), Object.keys(before).sort(), `${label}: what exists`);
  for (const [path, old] of Object.entries(before)) {
    deepStrictEqual(
      withoutNewPermissions(after[path] ?? null, allowed, old),
      old,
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
