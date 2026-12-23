// What the gate's upgrade check must not accept, on answers and mails made here: the check itself
// compares two whole releases (upgrade-check.test.ts) and shows only that it passes.
import { expect, test } from "bun:test";
import { uuidOf, whole } from "@/test/release/upgrade-check";
import { readPaths, sameSnapshot, snapshot } from "@/test/release/upgrade-snapshot";

const known = { from: "2026-01-01", to: "2026-01-03", email: "a@example.net", externalId: "a" };
const id = { name: "id", in: "path", required: true };
const lists = "/api/lists?per_page=100";

/** Crawls an API described by `paths`, answering `answers` and 404 to everything else. */
async function crawl(paths: Record<string, Array<object>>, answers: Record<string, unknown>) {
  const document = Object.fromEntries(
    Object.entries(paths).map(([path, parameters]) => [path, { get: { parameters } }]),
  );
  const get = async (path: string) => {
    if (path === "/api/openapi.json") {
      return Response.json({ paths: document });
    }
    return path in answers
      ? Response.json({ data: answers[path] })
      : new Response("no", { status: 404 });
  };
  return snapshot(get, await readPaths(get), known);
}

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
  const off = { "/api/inbox/threads/{uuid}": [{ name: "uuid", in: "path", required: true }] };
  expect(await crawl(off, {})).toEqual({ "/api/inbox/threads/1": "no" });
  expect(await failure(crawl(off, { "/api/inbox/threads/1": {} }))).toContain("200 !== 404");
  const unknown = { "/api/new": [{ name: "kind", in: "query", required: true }] };
  expect(await failure(crawl(unknown, {}))).toContain("no value for the required kind");
});

test("the built-in role gains exactly the allowed permissions, once each", () => {
  const allowed = { superAdmin: ["inbox:get", "inbox:send"], settings: {} };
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
