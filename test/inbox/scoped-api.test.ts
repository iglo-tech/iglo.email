import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createErrorLogger } from "@/app";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createTranslation } from "@/i18n/i18n";
import { createDelivery } from "@/inbox/deliver";
import { createRenderer, createRenderSlots } from "@/inbox/renderer";
import type { InboxScope } from "@/inbox/scope";
import { scopedReadRoutes } from "@/inbox/scoped-api";
import { scopedMailboxRoutes } from "@/inbox/scoped-mailboxes";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { InboxStore } from "@/inbox/store";
import type { FilterRule } from "@/inbox/filter";
import type { Envelope, Message, Thread } from "@/inbox/types";
import { must } from "@/invariant";
import { domainRevision, domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { HttpError } from "@/server/response";
import { Router } from "@/server/router";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { createByteGate } from "@/tx/gate";

const owner = "/api/instance/inbox",
  mounted = owner + "/projects/alpha",
  project = "/api/inbox";
const alpha = "team+tag@alpha.test",
  beta = "other@beta.test";
let dir: string,
  db: ReturnType<typeof openDatabase>,
  clock: TestClock,
  store: InboxStore,
  mailbox: string;
let get: (base: string, path: string, headers?: Record<string, string>) => Promise<Response>;
let afterRender: (() => void) | undefined;
let allowed: boolean;
let isBusy: boolean;
let held: boolean;
let change: (base: string, method: string, path: string, body?: unknown) => Promise<Response>;
let changes: number;

function assign(domain: string, project_id: string | null) {
  updateDomains(db, domainRevision(db), [{ domain, project_id }]);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "scoped-api-"));
  db = openDatabase(dir, "instance.db");
  clock = new TestClock();
  runMigrations(db, dir, clock, instanceMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  mailbox = store.saveMailbox({
    address: "private@hidden.test",
    display_name: "Private",
    signature_html: "classified",
    aliases: [
      { address: "team@alpha.test", display_name: "Team" },
      { address: beta, display_name: "Other" },
    ],
    catch_all_domain: "beta.test",
  }).uuid;
  const registry = createRegistry(db, clock);
  for (const slug of ["alpha", "beta"]) {
    registry.add({ slug, name: slug, hostname: slug + ".test" });
  }
  const projects = domainSnapshot(db).projects;
  for (const p of projects) {
    assign(p.slug + ".test", p.id);
  }
  const app = createApp({
    db,
    clock,
    logger: createErrorLogger(),
    i18n: createTranslation(),
    bootstrap: {
      host: "127.0.0.1",
      port: 0,
      dataDir: dir,
      rootUrl: "http://fixture.test",
      initialAdmin: { user: "fixture", password: "fixture" },
    },
  });
  const router = new Router();
  const renderer = createRenderer({ clock, slots: createRenderSlots(clock) });
  held = false;
  changes = 0;
  allowed = true;
  isBusy = false;
  afterRender = undefined;
  const routes = scopedReadRoutes({
    db,
    store,
    attachments: createByteGate({ clock, maxBytes: 1024, maxHolders: 1, waitMs: 1000 }),
    renderer: {
      ...renderer,
      async document(...args) {
        const response = await renderer.document(...args);
        afterRender?.();
        return response;
      },
      links: async (load) => (isBusy ? null : renderer.links(load)),
    },
  });
  const edits = scopedMailboxRoutes({
    db,
    store,
    renderer,
    assertWritable() {
      if (held) {
        throw new HttpError(503);
      }
    },
    addressesChanged() {
      changes++;
    },
  });
  change = (base, method, path, body) =>
    router.handle(
      app,
      new Request("http://fixture.test" + base + "/mailboxes" + path, {
        method,
        body: JSON.stringify(body ?? {}),
      }),
    );
  for (const base of [owner, mounted, project]) {
    const scope: InboxScope =
      base === owner ? { kind: "owner" } : { kind: "project", id: must(projects[0], "alpha").id };
    const reads = new ScopedInboxReads(db, scope);
    for (const route of edits) {
      router.route(route.method, base + route.path, ({ params, url, request }) =>
        route.handler({
          params,
          query: url.searchParams,
          scope,
          reads,
          revision: reads.revision(),
          revalidate() {
            if (!allowed) {
              throw new HttpError(403);
            }
          },
          async json() {
            return new Map(Object.entries(await readJson<Record<string, unknown>>(request)));
          },
        }),
      );
    }
    for (const route of routes) {
      router.route(route.method, base + route.path, ({ params, url, request }) =>
        route.handler({
          params,
          query: url.searchParams,
          scope,
          reads,
          revision: reads.revision(),
          revalidate() {
            if (
              !allowed ||
              request.headers.get("authorization") !==
                (base === project ? route.permission : "instance")
            ) {
              throw new HttpError(403);
            }
          },
        }),
      );
    }
  }
  get = (base, path, headers) =>
    router.handle(
      app,
      new Request("http://fixture.test" + base + path, {
        headers: { authorization: base === project ? "inbox:get" : "instance", ...headers },
      }),
    );
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function receive(key: string, recipients: Array<string>, reply = false, size = 6) {
  clock.advance(1000);
  const raw = Buffer.from(
    [
      "From: " + key + "@sender.test",
      "To: list@example.org",
      "Subject: " + key,
      "Message-ID: <" + key + "@example.org>",
      ...(reply ? ["References: <visible@example.org>"] : []),
      "MIME-Version: 1.0",
      "Content-Type: multipart/related; boundary=b1",
      "",
      "--b1",
      "Content-Type: text/html",
      "",
      "<p>" +
        key +
        ' body</p><a href="https://files.example/x"><img src="cid:pic@example.net"></a>',
      "--b1",
      "Content-Type: image/png",
      "Content-ID: <pic@example.net>",
      "Content-Transfer-Encoding: base64",
      "",
      "iVBORw0KGgo=",
      "--b1",
      "Content-Type: application/octet-stream",
      "Content-Disposition: attachment; filename=" + key + ".bin",
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.alloc(size, 65).toString("base64"),
      "--b1--",
      "",
    ].join("\r\n"),
  );
  const result = await createDelivery(store)(raw, {
    mailbox,
    imported: true,
    evidence: {
      state: recipients.length ? "complete" : "unknown",
      origin: "fixture",
      reason: "synthetic",
      source: key,
      digest: Bun.SHA256.hash(raw, "hex"),
      matches: recipients.map((recipient) => ({ recipient })),
    },
  });
  return { ...result, raw };
}
async function data<T = unknown>(base: string, path: string) {
  const response = await get(base, path);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return (await readJson<Envelope<T>>(response)).data;
}
async function file(message: string) {
  return must((await data<Message>(owner, "/messages/" + message)).attachments[0], "part").uuid;
}

test("both project mounts project the same visible rows, aliases, counts and contacts", async () => {
  const visible = await receive("visible", [alpha]);
  const hidden = await receive("hidden", [beta], true);
  const mixed = await receive("mixed", [alpha, beta], true);
  const unknown = await receive("unknown", [], true);
  const thread = "/threads/" + visible.thread;
  expect(await data(owner, thread)).toMatchObject({
    message_count: 4,
    has_owner_only: true,
    projects: [{ slug: "alpha" }, { slug: "beta" }],
  });
  expect(await data(owner, thread + "?owner_only=1")).toMatchObject({
    message_count: 2,
    projects: [],
  });
  expect(await data(owner, "/scope")).toMatchObject({ unread: 4 });
  expect(await data(owner, "/mailboxes")).toMatchObject([
    { signature_html: "classified", unread_count: 4 },
  ]);
  expect((await get(project, "/scope", { authorization: "inbox:send" })).status).toBe(403);
  for (const base of [project, mounted]) {
    expect(await data(base, "/scope")).toMatchObject({
      unread: 1,
      mailboxes: [{ mailbox_uuid: mailbox, thread_count: 1, unread_count: 1 }],
    });
    expect(await data(base, "/mailboxes")).toEqual([
      {
        uuid: mailbox,
        address: "",
        display_name: "",
        signature_html: "",
        is_default: false,
        catch_all_domain: null,
        aliases: [{ address: "team@alpha.test", display_name: "Team" }],
        thread_count: 1,
        unread_count: 1,
        draft_count: 0,
      },
    ]);
    expect(await data(base, "/threads?q=hidden")).toMatchObject({ threads: [] });
    expect(await data(base, "/contacts?q=hidden")).toEqual([]);
    expect(
      await data(
        base,
        thread + "?view=inbox&domain=alpha.test&address=" + encodeURIComponent(alpha),
      ),
    ).toMatchObject({
      message_count: 1,
      has_owner_only: false,
      messages: [{ uuid: visible.message, served_addresses: [alpha], project: { slug: "alpha" } }],
    });
    expect((await get(base, thread + "?domain=beta.test")).status).toBe(404);
    for (const copy of [hidden, mixed, unknown]) {
      const path = "/messages/" + copy.message;
      for (const url of [
        path,
        path + "/raw",
        path + "/document",
        path + "/quote",
        path + "/links",
        "/attachments/" + (await file(copy.message)),
      ]) {
        const denied = await get(base, url, { range: "bytes=0-1", "if-none-match": "*" });
        expect(denied.status).toBe(404);
        expect(denied.headers.has("content-disposition")).toBeFalse();
      }
    }
  }
  store.saveMailbox({ aliases: [] }, mailbox);
  expect(await data(project, "/mailboxes")).toMatchObject([
    { address: "", aliases: [], thread_count: 1 },
  ]);
  expect(await data(project, thread)).toMatchObject({ message_count: 1 });
});

test("original bytes, inline images and draft links stay within scope", async () => {
  const copy = await receive("visible", [alpha]);
  const path = "/messages/" + copy.message;
  expect(Buffer.from(await (await get(project, path + "/raw")).bytes())).toEqual(copy.raw);
  expect(await (await get(project, "/attachments/" + (await file(copy.message)))).text()).toBe(
    "AAAAAA",
  );
  expect(await (await get(mounted, path + "/document")).text()).toContain(
    "data:image/png;base64,iVBORw0KGgo=",
  );
  expect(await data(project, path + "/links")).toEqual({
    hosts: [{ host: "files.example", count: 1 }],
    disguised: [],
  });
  isBusy = true;
  expect((await get(project, path + "/links")).status).toBe(503);
  expect(await data(project, path + "/quote")).toMatchObject({
    html: expect.stringContaining("visible body"),
  });
  const draft = await store.createDraft({
    mailbox,
    from: beta,
    reply_to_message: copy.message,
    to: [],
    cc: [],
    bcc: [],
    subject: "private draft",
    html: "<p>draft</p>",
  });
  expect(await data(owner, "/drafts/" + draft.uuid)).toMatchObject({
    reply_to_message: copy.message,
  });
  expect((await get(mounted, "/drafts/" + draft.uuid)).status).toBe(404);
});

test("reassignment during rendering invalidates the response, open files and old revisions", async () => {
  const copy = await receive("visible", [alpha], false, 1024 * 1024);
  const path = "/messages/" + copy.message;
  const revision = must((await get(project, "/scope")).headers.get("X-Inbox-Revision"), "revision");
  const raw = await get(project, path + "/raw");
  const reader = must(
    (await get(mounted, "/attachments/" + (await file(copy.message)))).body,
    "file",
  ).getReader();
  expect((await reader.read()).done).toBeFalse();
  afterRender = () => assign("alpha.test", null);
  const rendered = await get(project, path + "/document");
  expect(rendered.status).toBe(409);
  expect(await rendered.text()).not.toContain("visible body");
  expect(await reader.read().catch((error: unknown) => error)).toBeInstanceOf(HttpError);
  expect(await raw.bytes().catch((error: unknown) => error)).toBeInstanceOf(HttpError);
  expect((await get(project, path)).status).toBe(404);
  expect((await get(project, "/threads?revision=" + revision)).status).toBe(409);
  const pending = await get(owner, path + "/raw");
  allowed = false;
  expect(await pending.bytes().catch((error: unknown) => error)).toBeInstanceOf(HttpError);
});

test("owner edits publish identity changes, reject stale clients and retain the deletion guard", async () => {
  const revision = (await data<{ revision: string }>(owner, "/scope")).revision;
  const query = "?revision=" + revision;
  const input = { address: "support@alpha.test" };
  expect((await change(project, "POST", query, input)).status).toBe(403);
  expect((await change(mounted, "DELETE", "/" + mailbox + query)).status).toBe(403);
  expect((await change(owner, "POST", "", input)).status).toBe(409);
  held = true;
  expect((await change(owner, "POST", query, input)).status).toBe(503);
  held = false;
  const created = await change(owner, "POST", query, input);
  expect(created.status).toBe(200);
  const next = must(created.headers.get("X-Inbox-Revision"), "next");
  expect(next).not.toBe(revision);
  const uuid = (await readJson<Envelope<{ uuid: string }>>(created)).data.uuid;
  expect((await change(owner, "DELETE", "/" + uuid + query)).status).toBe(409);
  const removed = await change(owner, "DELETE", "/" + uuid + "?revision=" + next);
  expect(removed.status).toBe(204);
  const current = must(removed.headers.get("X-Inbox-Revision"), "current");
  const updated = await change(owner, "PUT", "/" + mailbox + "?revision=" + current, {
    aliases: [],
    catch_all_domain: null,
  });
  expect(updated.status).toBe(200);
  expect(await data(project, "/mailboxes")).toEqual([]);
  expect(changes).toBe(3);
  await receive("visible", [alpha]);
  const final = must(updated.headers.get("X-Inbox-Revision"), "final");
  expect((await change(owner, "DELETE", "/" + mailbox + "?revision=" + final)).status).toBe(409);
  expect(await data(owner, "/mailboxes")).toMatchObject([{ uuid: mailbox, thread_count: 1 }]);
});

test("an active handoff prevents identity changes even on another mailbox", async () => {
  const draft = await store.createDraft({
    mailbox,
    from: beta,
    to: [],
    cc: [],
    bcc: [],
    subject: "synthetic",
    html: "<p>draft</p>",
  });
  await store.beginSend(
    draft.uuid,
    { revision: draft.revision, attachments: [] },
    "fixture@example.org",
    Buffer.from("synthetic"),
  );
  const revision = (await data<{ revision: string }>(owner, "/scope")).revision;
  expect(
    (await change(owner, "POST", "?revision=" + revision, { address: "new@alpha.test" })).status,
  ).toBe(409);
  expect(
    (await change(owner, "PUT", "/" + mailbox + "?revision=" + revision, { aliases: [] })).status,
  ).toBe(409);
  expect(changes).toBe(0);
  expect(await data(project, "/mailboxes")).toMatchObject([
    { aliases: [{ address: "team@alpha.test" }] },
  ]);
});

test("a shadow filter hit is served on the message over HTTP", async () => {
  const prize: FilterRule = {
    id: "test-prize",
    action: "spam",
    match: ({ mail }) => (mail.subject.includes("Prize") ? "prize in subject" : null),
  };
  const raw = Buffer.from(
    `From: Ana <ana@sender.test>\r\nTo: ${alpha}\r\nSubject: You won a Prize\r\nMessage-ID: <prize@example.org>\r\n\r\nHello`,
  );
  const at = clock.now().toISOString();
  const delivery = await createDelivery(store, undefined, undefined, { rules: [prize] })(raw, {
    mailbox,
    evidence: {
      state: "complete",
      origin: "fixture",
      reason: "synthetic",
      source: "prize",
      digest: Bun.SHA256.hash(raw, "hex"),
      matches: [{ recipient: alpha }],
    },
  });
  const thread = await data<Thread>(owner, "/threads/" + delivery.thread);
  expect(thread.folder).toBe("inbox");
  expect(thread.messages[0]?.filter_hits).toEqual([
    { rule: "test-prize", mode: "shadow", action: "spam", reason: "prize in subject", at },
  ]);
});
