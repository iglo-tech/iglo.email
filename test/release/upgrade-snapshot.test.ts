// What the gate's upgrade check must not accept, on answers and mails made here: the check itself
// compares two whole releases (upgrade-check.test.ts) and shows only that it passes.
import { expect, test } from "bun:test";
import { uuidOf, whole } from "@/test/release/upgrade-check";
import {
  readPaths,
  sameInstanceSettings,
  sameSnapshot,
  snapshot,
} from "@/test/release/upgrade-snapshot";
import type { Known } from "@/test/release/upgrade-snapshot";

const known: Known = {
  from: "2026-01-01",
  to: "2026-01-03",
  email: "a@example.net",
  externalId: "a",
  inbox: null,
};
const id = { name: "id", in: "path", required: true };
const lists = "/api/lists?per_page=100";

/** Crawls an API described by `paths`, answering `answers` and 404 to everything else. */
async function crawl(
  paths: Record<string, Array<object>>,
  answers: Record<string, unknown>,
  inbox: Known["inbox"] = null,
) {
  const document = Object.fromEntries(
    Object.entries(paths).map(([path, parameters]) => [path, { get: { parameters } }]),
  );
  const get = async (path: string) => {
    if (path === "/api/openapi.json") {
      return Response.json({ paths: document });
    }
    return path in answers
      ? Response.json({ data: answers[path] })
      : new Response("no", { status: path.includes("/worm") ? 403 : 404 });
  };
  return snapshot(get, await readPaths(get), { ...known, inbox });
}

/** A message in a thread's answer, with one file. */
const received = (uuid: string, virus = false) => ({
  uuid,
  status: "received",
  has_virus: virus,
  attachments: [{ uuid: `${uuid}-file` }],
});

/** Why it failed, or nothing. */
const failure = (run: Promise<unknown>) => run.then(() => "", String);

const roles = (...permissions: Array<string>) => ({
  "/api/roles/users": { data: [{ id: 1, name: "Super Admin", permissions }] },
});

test("every operation is read, or the crawl fails", async () => {
  const page = { "/api/lists": [{ name: "per_page", in: "query" }] };
  const one = { [lists]: { results: [{ id: 7 }], total: 1 } };
  const deep = { ...page, "/api/lists/{id}": [id] };
  expect(Object.keys(await crawl(deep, { ...one, "/api/lists/7": {} }))).toEqual([
    lists,
    "/api/lists/7",
  ]);
  expect(await failure(crawl(deep, one))).toContain("/api/lists/7: no");
  expect(await failure(crawl(deep, { [lists]: { results: [], total: 0 } }))).toContain(
    "nothing stored",
  );
  expect(await failure(crawl(page, { [lists]: { results: [{ id: 7 }], total: 2 } }))).toContain(
    "rows read",
  );
  const unknown = { "/api/new": [{ name: "kind", in: "query", required: true }] };
  expect(await failure(crawl(unknown, {}))).toContain("no value for the required kind");
});

test("an inbox is read down to its files, and one without a mailbox is empty", async () => {
  const uuid = { name: "uuid", in: "path", required: true };
  const threads = "/api/inbox/threads";
  const paths = {
    [threads]: [{ name: "view", in: "query", schema: { enum: ["inbox", "drafts"] } }],
    [`${threads}/{uuid}`]: [uuid],
    "/api/inbox/messages/{uuid}/raw": [uuid],
    "/api/inbox/attachments/{uuid}": [uuid],
  };
  const views = (word: string, rows: Array<object>, next: string | null = null) =>
    Object.fromEntries(
      ["view=inbox", "view=drafts", `q=${word}`, `view=drafts&q=${word}`].map((query) => [
        `${threads}?${query}&limit=100`,
        { threads: rows, next },
      ]),
    );
  const filled = {
    ...views("Letter", [{ uuid: "t" }]),
    [`${threads}/t`]: {
      messages: [received("m"), received("worm", true), { ...received("draft"), status: "draft" }],
    },
    [`${threads}/old`]: { messages: [received("m")] },
    "/api/inbox/messages/m/raw": "source",
    "/api/inbox/attachments/m-file": "bytes",
    "/api/inbox/attachments/draft-file": "unfinished",
  };
  const inbox = { word: "Letter", merged: ["old"] };
  const read = await crawl(paths, filled, inbox);
  expect(Object.keys(read).sort()).toEqual(
    [
      ...Object.keys(filled),
      "/api/inbox/messages/draft/raw",
      "/api/inbox/messages/worm/raw",
      "/api/inbox/attachments/worm-file",
    ].sort(),
  );
  const other = await crawl(paths, { ...filled, "/api/inbox/attachments/m-file": "byte" }, inbox);
  expect(() =>
    sameSnapshot(read, other, { superAdmin: [], settings: {}, message: {} }, "main"),
  ).toThrow("main: /api/inbox/attachments/m-file");
  const { "/api/inbox/attachments/m-file": _, ...lost } = filled;
  expect(await failure(crawl(paths, lost, inbox))).toContain("404 !== 200");
  const more = { ...filled, ...views("Letter", [{ uuid: "t" }], "cursor") };
  expect(await failure(crawl(paths, more, inbox))).toContain("more threads than one page");
  const search = `${threads}?view=drafts&q=Letter&limit=100`;
  const unsearchable = { ...filled, [search]: { threads: [], next: null } };
  expect(await failure(crawl(paths, unsearchable, inbox))).toContain(
    `${search}: whether it has rows`,
  );
  for (const [path, status] of [
    ["/api/inbox/messages/draft/raw", 404],
    ["/api/inbox/messages/worm/raw", 403],
    ["/api/inbox/attachments/worm-file", 403],
  ] as const) {
    const served = { ...filled, [path]: "unexpected download" };
    expect(await failure(crawl(paths, served, inbox))).toContain(`200 !== ${status}`);
  }

  expect(await failure(crawl(paths, views("word", [])))).toBe("");
  expect(await failure(crawl(paths, views("word", [{ uuid: "t" }])))).toContain(
    "whether it has rows",
  );
  const nobody = { [`${threads}/00000000-0000-4000-8000-000000000000`]: {} };
  expect(await failure(crawl(paths, { ...views("word", []), ...nobody }))).toContain("200 !== 404");
});

test("the built-in role gains exactly the allowed permissions, once each", () => {
  const allowed = { superAdmin: ["inbox:get", "inbox:send"], settings: {}, message: {} };
  const compare = (after: ReturnType<typeof roles>, before = roles("lists:get")) =>
    sameSnapshot(before, after, allowed, "main");
  compare(roles("inbox:get", "inbox:send", "lists:get"));
  compare(roles("inbox:get", "inbox:send"), roles("inbox:get", "inbox:send"));
  for (const wrong of [
    roles("lists:get"),
    roles("lists:get", "inbox:get"),
    roles("lists:get", "inbox:get", "inbox:get"),
    roles("lists:get", "inbox:get", "inbox:get", "inbox:send"),
    roles("lists:get", "inbox:get", "inbox:send", "inbox:manage"),
    roles("inbox:get", "inbox:send"),
  ]) {
    expect(() => compare(wrong)).toThrow("main: /api/roles/users");
  }
});

const thread = (fields: Record<string, Array<string> | boolean | null>) => ({
  "/api/inbox/threads/t": {
    data: { messages: [{ uuid: "m", has_virus: false, attachments: [], ...fields }] },
  },
});

test("only the allowed message fields are new, with exactly their values", () => {
  const allowed = { superAdmin: [], settings: {}, message: { filter_hits: [], flagged: false } };
  const compare = (after: Parameters<typeof thread>[0], before = {}) =>
    sameSnapshot(thread(before), thread(after), allowed, "main");
  compare({ filter_hits: [], flagged: false });
  compare({ filter_hits: [], flagged: true }, { filter_hits: [], flagged: true });
  for (const wrong of [
    {},
    { filter_hits: [] },
    { filter_hits: ["hit"], flagged: false },
    { filter_hits: [], flagged: true },
    { filter_hits: [], flagged: false, other: null },
  ]) {
    expect(() => compare(wrong)).toThrow("main: /api/inbox/threads/t");
  }
});

const message = (fields: { sender_check?: string; sender?: Record<string, string> }) => ({
  "/api/inbox/threads/t": {
    data: { messages: [{ has_virus: false, attachments: [], ...fields }] },
  },
});

test("the sender report says what the field it replaced said", () => {
  const allowed = { superAdmin: [], settings: {}, message: {} };
  const sender = { level: "unconfirmed", spf: "pass", dkim: "fail", dmarc: "none" };
  const failed = { level: "forged", spf: "fail", dkim: "none", dmarc: "fail" };
  sameSnapshot(message({ sender_check: "verified" }), message({ sender }), allowed, "main");
  sameSnapshot(
    message({ sender_check: "unverified" }),
    message({ sender: failed }),
    allowed,
    "main",
  );
  sameSnapshot(message({ sender }), message({ sender }), allowed, "main");
  for (const [before, after] of [
    [{ sender_check: "unchecked" }, { sender }],
    [{ sender_check: "verified" }, { sender: failed }],
    [{ sender_check: "verified" }, {}],
    [{ sender }, { sender: failed }],
  ] as const) {
    expect(() => sameSnapshot(message(before), message(after), allowed, "main")).toThrow("main:");
  }
});

test("a setting may be migrated only from the value named", () => {
  const allowed = {
    superAdmin: [],
    settings: {},
    message: {},
    migrated: { a: { from: 1, to: 2 } },
  };
  sameInstanceSettings({ a: 1, b: 1 }, { a: 2, b: 1 }, allowed);
  sameInstanceSettings({ a: 3 }, { a: 3 }, allowed);
  expect(() => sameInstanceSettings({ a: 1 }, { a: 1 }, allowed)).toThrow("instance settings");
  expect(() => sameInstanceSettings({ a: 3 }, { a: 2 }, allowed)).toThrow("instance settings");
});

test("two mails of a kind differ only in what must differ", async () => {
  const [a, b, campaign] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const names = new Map([
    [a, uuidOf("a@example.net")],
    [b, uuidOf("b@example.net")],
    [campaign, uuidOf("Fresh main")],
  ]);
  const mail = (to: string, reader: string, end = "", from = "letters@example.org") =>
    whole(
      {
        from,
        to: [to],
        data: `Subject: Fresh main\r\nTo: ${to}\r\nDate: ${new Date().toUTCString()}\r\n\r\nText of Fresh main https://example.org/${campaign}/${reader}${end}\r\n`,
      },
      names,
    );
  const model = await mail("a@example.net", a);
  expect(await mail("b@example.net", b)).toBe(model);
  expect(await mail("b@example.net", b, "\r\nAnother line")).not.toBe(model);
  expect(await mail("b@example.net", a)).not.toBe(model);
  expect(await mail("b@example.net", "b@example.net")).not.toBe(model);
  expect(await mail("b@example.net", crypto.randomUUID())).not.toBe(model);
  expect(await mail("b@example.net", b, "", "else@example.org")).not.toBe(model);
});
