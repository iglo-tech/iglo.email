import { receive } from "@/inbox/body";
import type { Room } from "@/inbox/body";
import { errorResponse, HttpError } from "@/server/response";
import { readJson } from "@/test/read-body";
import { scopedImportRoutes } from "@/inbox/instance-import-api";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createErrorLogger } from "@/app";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import { readEvidence } from "@/inbox/evidence";
import { ImportDownloads } from "@/inbox/imap-import";
import { createInstanceImport } from "@/inbox/instance-import";
import { accountBinding, importBinding } from "@/inbox/instance-import-proof";
import type { ImportAuthority } from "@/inbox/instance-import-proof";
import { messageProjectId, visibleMessages } from "@/inbox/scope";
import { InboxStore } from "@/inbox/store";
import { domainRevision, domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { certificate, imapServer } from "@/test/inbox/imap-server";
import { untilState } from "@/test/wait";

const clock = createRealClock();
const keys = generateKeyPairSync("ed25519");
const records = new Map<string, ReturnType<ImportAuthority["lookup"]>>();
const failure = (work: Promise<unknown>) => work.then(() => "", String);
const noop = () => {};
let db: ReturnType<typeof openDatabase>,
  store: InboxStore,
  dir: string,
  mailbox: string,
  a: string,
  b: string,
  held: boolean,
  imports: ReturnType<typeof createInstanceImport>;
const view = (id?: string) =>
  imports.forGrant({ scope: id ? { kind: "project", id } : { kind: "owner" }, revalidate: noop });
const input = () =>
  ({
    mailbox,
    direction: "inbound",
    folder: "inbox",
    read: false,
    starred: true,
    receivedAt: new Date("2025-02-01T10:00:00Z"),
  }) as const;
function raw(id: string, extra = "") {
  return Buffer.from(
    [
      "From: author@else.test",
      "To: team@visible.test",
      "Delivered-To: user@visible.test",
      "Date: Wed, 10 Jan 2024 10:00:00 +0100",
      "Subject: " + id,
      "Message-ID: <" + id + "@else.test>",
      extra + "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="part"',
      "",
      "--part",
      "Content-Type: text/plain",
      "",
      "Hello",
      "--part",
      "Content-Type: application/octet-stream",
      "Content-Disposition: attachment; filename=bytes.bin",
      "Content-Transfer-Encoding: base64",
      "",
      "AP+A",
      "--part--",
      "",
    ].join("\r\n"),
  );
}
function proof(binding: string, ...recipients: Array<string>) {
  const reference = crypto.randomUUID();
  const signature = sign(
    null,
    Buffer.from(JSON.stringify(["iglo.email/import/v1", binding, reference, recipients])),
    keys.privateKey,
  );
  records.set(binding, { reference, recipients, signature });
}
const bind = (bytes: Buffer, direction = "inbound") =>
  importBinding(mailbox, direction, Bun.SHA256.hash(bytes, "hex"));
function map(id: string) {
  updateDomains(db, domainRevision(db), [{ domain: "visible.test", project_id: id }]);
}
function messages() {
  return db.transaction(() => {
    const { sql } = visibleMessages(db, { kind: "owner" });
    return db
      .query<{ uuid: string; folder: string; is_starred: bigint; project_id: string | null }, []>(
        `SELECT uuid,folder,is_starred,project_id FROM (${sql}) ORDER BY id`,
      )
      .all();
  })();
}
beforeEach(async () => {
  records.clear();
  held = false;
  dir = mkdtempSync(join(tmpdir(), "instance-import-"));
  db = openDatabase(dir, "instance.db");
  runMigrations(db, dir, clock, instanceMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  mailbox = store.saveMailbox({ address: "team@other.test" }).uuid;
  for (const slug of ["alpha", "beta"]) {
    createRegistry(db, clock).add({ slug, name: slug, hostname: slug + ".test" });
  }
  const projects = domainSnapshot(db).projects;
  a = projects[0]!.id;
  b = projects[1]!.id;
  map(a);
  imports = createInstanceImport({
    app: { db, clock, logger: createErrorLogger() },
    store,
    deliver: createDelivery(store),
    downloads: new ImportDownloads(),
    ca: certificate(dir).cert,
    settings: {
      read: () => ({ "webhooks.block_private_addresses": false, "inbox.enabled": true }),
      subscribe: () => noop,
    },
    authority: { key: keys.publicKey, lookup: (binding) => records.get(binding) },
    assertWritable() {
      if (held) {
        throw new Error("restore hold");
      }
    },
  });
});
afterEach(async () => {
  await imports.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("selected history keeps flags, earlier Date, bytes and files without granting rights from headers or mailbox", async () => {
  const selected = [
    { raw: raw("inbox"), input: input() },
    {
      raw: raw("sent"),
      input: {
        ...input(),
        direction: "outbound",
        folder: "archive",
        read: true,
        starred: false,
      } as const,
    },
    { raw: raw("archive"), input: { ...input(), folder: "archive", read: true } as const },
  ];
  const owner = view();
  const checkpoints = Array<string>();
  const plan = await owner.dryRun(selected, (item) => checkpoints.push(item));
  expect(plan).toMatchObject({ messages: 3, ownerOnly: 3, proven: 0 });
  expect(messages()).toEqual([]);
  expect(await failure(owner.eml(raw("changed"), input(), noop, checkpoints[0]))).toContain(
    "source changed",
  );
  for (const [index, item] of selected.entries()) {
    expect(await failure(view(a).eml(item.raw, item.input, noop))).toContain("scope");
    const result = await owner.eml(item.raw, item.input, noop, checkpoints[index]);
    const uuid = result.message;
    expect(await owner.eml(item.raw, item.input, noop)).toEqual({ ...result, duplicate: true });
    expect(store.message(uuid)).toMatchObject({
      direction: item.input.direction,
      is_read: item.input.read,
      message_at: "2024-01-10T09:00:00.000Z",
    });
    expect(messages()[index]).toMatchObject({
      uuid,
      folder: item.input.folder,
      is_starred: BigInt(item.input.starred),
      project_id: null,
    });
    expect(await new Response(store.raw(uuid)).text()).toBe(item.raw.toString());
    const part = store.attachments(uuid)[0]!;
    expect(await new Response(store.attachment(part.uuid).stream).bytes()).toEqual(
      new Uint8Array([0, 255, 128]),
    );
    expect(readEvidence(db, uuid).sources[0]?.digest).toBe(Bun.SHA256.hash(item.raw, "hex"));
  }
  updateDomains(db, domainRevision(db), [
    { domain: "visible.test", project_id: b },
    { domain: "other.test", project_id: b },
  ]);
  expect(messages().map((m) => m.project_id)).toEqual([null, null, null]);
});

test("signed records bind bytes and direction, conflicts withhold access and tombstones survive retries", async () => {
  const original = raw("signed"),
    other = raw("signed", "Received: different\r\n");
  proof(bind(original), "local+tag@visible.test");
  records.set(bind(other), records.get(bind(original)));
  expect(await failure(view(a).eml(other, input(), noop))).toContain("scope");
  expect(
    await failure(view(a).eml(original, { ...input(), direction: "outbound" }, noop)),
  ).toContain("scope");
  const old = view(a);
  const { message, thread } = await old.eml(original, input(), noop);
  expect(messageProjectId(db, message)).toBe(a);
  map(b);
  expect(messageProjectId(db, message)).toBe(b);
  expect(await failure(old.eml(original, input(), noop))).toContain("assignments changed");
  proof(bind(other), "wrong@other.test");
  expect((await view().eml(other, input(), noop)).message).toBe(message);
  expect(messageProjectId(db, message)).toBe(b);
  proof(bind(original), "another@visible.test");
  await view().eml(original, input(), noop);
  expect(readEvidence(db, message).state).toBe("conflicting");
  expect(messageProjectId(db, message)).toBeNull();
  store.patch({ uuids: [thread], folder: "trash" });
  await store.deleteThreads([thread]);
  expect(await failure(view().eml(original, input(), noop))).toContain("permanently deleted");
  expect(messages()).toEqual([]);
});

test("hold and revocation interrupt delivery before commit, restored owner can retry", async () => {
  const bytes = raw("held");
  const owner = view();
  const attempt = owner.eml(bytes, input(), noop);
  held = true;
  expect(await failure(attempt)).toContain("restore hold");
  held = false;
  const second = owner.eml(bytes, input(), noop);
  map(b);
  expect(await failure(second)).toContain("assignments changed");
  expect(messages()).toEqual([]);
  const { message } = await view().eml(bytes, input(), noop);
  proof(bind(bytes), "local@visible.test");
  expect(await failure(view(b).eml(bytes, input(), noop))).toContain("scope");
  expect(messageProjectId(db, message)).toBeNull();
});

const mail = (uid: number) => raw("imap-" + uid);
test("IMAP requires verified account and individual UID, resumes rejected item and revokes jobs on transfer", async () => {
  const server = await imapServer(dir, {
    INBOX: { flag: String.raw`\Inbox`, count: 2, message: mail },
  });
  try {
    const accountInput = {
      host: "127.0.0.1",
      port: server.port,
      username: "fixture",
      password: "fixture-secret",
      mailbox,
    };
    const account = accountBinding(accountInput);
    const binding = (uid: number, validity = "1") =>
      importBinding(mailbox, "inbound", Bun.SHA256.hash(mail(uid), "hex"), {
        account,
        source: { folder: "INBOX", uidValidity: validity, uid },
      });
    const project = view(a);
    expect(() => project.start(accountInput)).toThrow("scope");
    proof(account, "all@visible.test");
    proof(binding(1), "first@visible.test");
    proof(binding(2, "2"), "second@visible.test");
    async function run() {
      const { uuid } = project.start(accountInput);
      await untilState(() => project.get(uuid).status !== "running", { label: "synthetic IMAP" });
      return project.get(uuid);
    }
    const first = await run();

    expect(first.status).toBe("failed");
    expect(messages().map((m) => m.project_id)).toEqual([a]);
    proof(binding(2), "second@visible.test");
    const second = await run();
    expect(second.status).toBe("completed");
    expect(messages().map((m) => m.project_id)).toEqual([a, a]);
    expect(server.state.fetched).toEqual([1, 2, 2]);
    expect(view(b).jobs()).toEqual([]);
    expect(() => view(b).get(second.uuid)).toThrow();
    map(b);
    expect(() => project.get(second.uuid)).toThrow();
    expect(view(b).jobs()).toEqual([]);
    expect(view().jobs()).toHaveLength(2);
    expect(messages().map((m) => m.project_id)).toEqual([b, b]);
  } finally {
    server.close();
  }
});

test("owner IMAP preserves Sent and unresolved mail across a UID reset and a restore hold", async () => {
  let generation = 1;
  const sent = () => raw("sent-" + generation);
  const incoming = () => raw("unknown-" + generation);
  const server = await imapServer(dir, {
    INBOX: { flag: String.raw`\Inbox`, count: 1, message: incoming },
    Sent: { flag: String.raw`\Sent`, count: 1, message: sent },
  });
  const accountInput = {
    host: "127.0.0.1",
    port: server.port,
    username: "fixture",
    password: "fixture-secret",
    mailbox,
  };
  const account = accountBinding(accountInput);
  const bindSent = (validity: string) =>
    importBinding(mailbox, "outbound", Bun.SHA256.hash(sent(), "hex"), {
      account,
      source: { folder: "Sent", uidValidity: validity, uid: 1 },
    });
  proof(bindSent("1"), "from@visible.test");
  async function run() {
    const owner = view();
    const { uuid } = owner.start(accountInput);
    await untilState(() => owner.get(uuid).status !== "running", { label: "owner IMAP" });
    return owner.get(uuid);
  }
  try {
    held = true;
    expect(() => view().start(accountInput)).toThrow("restore hold");
    held = false;
    expect(await run()).toMatchObject({ status: "completed", imported: 2 });
    const [unknown, proven] = messages();
    expect(unknown).toMatchObject({ project_id: null, folder: "inbox", is_starred: 1n });
    expect(proven).toMatchObject({ project_id: a, folder: "archive", is_starred: 1n });
    expect(store.message(proven!.uuid)).toMatchObject({
      direction: "outbound",
      is_read: true,
      message_at: "2021-01-02T12:00:00.000Z",
      delivered_to: "",
    });
    expect(await new Response(store.raw(proven!.uuid)).text()).toBe(sent().toString());
    expect(view(a).jobs()).toEqual([]);
    generation = 2;
    server.state.validity = 2;
    proof(bindSent("1"), "from@visible.test");
    expect(await run()).toMatchObject({ status: "completed", imported: 2 });
    map(b);
    expect(messages().map((m) => m.project_id)).toEqual([null, b, null, null]);
  } finally {
    server.close();
  }
});

test("project cannot cancel a foreign job and reassignment during download blocks the copy", async () => {
  const server = await imapServer(dir, {
    INBOX: {
      flag: String.raw`\Inbox`,
      count: 1,
      message(uid) {
        map(b);
        return mail(uid);
      },
    },
  });
  const accountInput = {
    host: "127.0.0.1",
    port: server.port,
    username: "fixture",
    password: "fixture-secret",
    mailbox,
  };
  const account = accountBinding(accountInput);
  proof(account, "all@visible.test");
  proof(
    importBinding(mailbox, "inbound", Bun.SHA256.hash(mail(1), "hex"), {
      account,
      source: { folder: "INBOX", uidValidity: "1", uid: 1 },
    }),
    "user@visible.test",
  );
  try {
    const first = view(a).start(accountInput);
    expect(await failure(view(b).cancel(first.uuid))).toContain("not found");
    await untilState(() => view().get(first.uuid).status !== "running", {
      label: "revoked import",
    });
    expect(view().get(first.uuid).status).toBe("failed");
    expect(messages()).toEqual([]);
    const next = view(b).start(accountInput);
    await untilState(() => view().get(next.uuid).status !== "running", {
      label: "reassigned import",
    });
    expect(view().get(next.uuid).status).toBe("completed");
    expect(messages().map((m) => m.project_id)).toEqual([b]);
  } finally {
    server.close();
  }
});

test("scoped routes require a fresh revision before and after upload and reject caller attribution", async () => {
  const routes = scopedImportRoutes(imports);
  const eml = routes.find((route) => route.path === "/import/eml")!;
  const imap = routes.find((route) => route.path === "/import/imap")!;
  const query = new URLSearchParams({
    mailbox,
    direction: "inbound",
    folder: "archive",
    read: "true",
    starred: "false",
    received_at: "2025-02-01T10:00:00Z",
  });
  let revision = "fresh",
    uploads = 0;
  const call = {
    request: new Request("http://fixture.test/import/eml", {
      method: "POST",
      headers: { "Content-Type": "message/rfc822" },
    }),
    scope: { kind: "owner" } as const,
    params: {},
    query,
    revision,
    reads: { revision: () => revision },
    revalidate: noop,
    json: async () => new Map([["project_id", a]]),
    body: async () => {
      uploads++;
      return new Uint8Array(raw("selected-route"));
    },
  };
  expect(await failure(eml.handler(call))).toContain("Reload");
  query.set("revision", revision);
  query.set("domain", "visible.test");
  expect(await failure(eml.handler(call))).toContain("import parameters");
  expect(uploads).toBe(0);
  query.delete("domain");
  expect(
    await failure(imap.handler({ ...call, query: new URLSearchParams({ revision }) })),
  ).toContain("Invalid IMAP");
  expect(
    await failure(
      eml.handler({
        ...call,
        body: async () => {
          revision = "changed";
          return call.body();
        },
      }),
    ),
  ).toContain("Reload");
  expect(messages()).toEqual([]);
  const response = await eml.handler({
    ...call,
    revision,
    query: new URLSearchParams({ ...Object.fromEntries(query), revision }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("X-Inbox-Revision")).toBe(revision);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(messages()).toMatchObject([{ folder: "archive", project_id: null }]);
});

test("owner HTTP preflight keeps the original private, checks the selected source and writes only on apply", async () => {
  const route = scopedImportRoutes(imports).find((r) => r.path === "/import/eml")!;
  const owner = "/api/instance/inbox/import/eml";
  const project = "/api/inbox/import/eml";
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const rooms = Array<Room>();
      try {
        return await route.handler({
          request,
          params: {},
          query: url.searchParams,
          scope: url.pathname === owner ? { kind: "owner" } : { kind: "project", id: a },
          revision: "current",
          reads: { revision: () => "current" },
          revalidate: noop,
          json: async () => new Map(),
          body: (rules) => receive(request, rules, (room) => rooms.push(room)),
        });
      } catch (error) {
        if (error instanceof HttpError) {
          return errorResponse(error, request.method);
        }
        throw error;
      } finally {
        for (const room of rooms) {
          room.release();
        }
      }
    },
  });
  const original = raw("private");
  const query = new URLSearchParams({
    mailbox,
    direction: "inbound",
    folder: "archive",
    read: "true",
    starred: "false",
    revision: "current",
  });
  const send = (path: string, extra: string, checkpoint?: string, bytes = original) => {
    const headers = new Headers({ "Content-Type": "message/rfc822" });
    if (checkpoint !== undefined) {
      headers.set("X-Inbox-Import-Checkpoint", checkpoint);
    }
    return fetch(new URL(path + "?" + query.toString() + extra, server.url), {
      method: "POST",
      headers,
      body: bytes,
    });
  };
  const dry = "&dry_run=true";
  const apply = "&dry_run=false";
  const preflight = async () => {
    const response = await send(owner, dry);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    return (
      await readJson<{
        data: {
          messages: number;
          bytes: number;
          owner_only: number;
          proven: number;
          replays: number;
          deleted: number;
          checkpoint: string;
        };
      }>(response)
    ).data;
  };
  const initial = await preflight();
  expect(initial).toEqual({
    messages: 1,
    bytes: original.length,
    owner_only: 1,
    proven: 0,
    replays: 0,
    deleted: 0,
    checkpoint: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(initial.checkpoint).not.toBe(Bun.SHA256.hash(original, "hex"));
  proof(bind(original), "local@visible.test");
  expect((await send(owner, apply, initial.checkpoint)).status).toBe(409);
  const verified = await preflight();
  expect(verified).toMatchObject({ proven: 1, owner_only: 0 });
  expect((await send(project, dry)).status).toBe(403);
  expect((await send(project, apply, verified.checkpoint)).status).toBe(403);
  expect((await send(owner, apply)).status).toBe(400);
  expect((await send(owner, "", verified.checkpoint)).status).toBe(400);
  expect((await send(owner, dry + dry)).status).toBe(400);
  expect((await send(owner, dry, verified.checkpoint)).status).toBe(400);
  expect((await send(owner, apply, "invalid")).status).toBe(400);
  expect((await send(owner, "&checkpoint=" + verified.checkpoint)).status).toBe(400);
  const mismatch = await send(owner, apply, verified.checkpoint, raw("replacement"));
  expect(mismatch.status).toBe(409);
  expect(await mismatch.text()).not.toContain(verified.checkpoint);
  query.set("read", "false");
  expect((await send(owner, apply, verified.checkpoint)).status).toBe(409);
  query.set("read", "true");
  map(b);
  expect((await send(owner, apply, verified.checkpoint)).status).toBe(409);
  expect(messages()).toEqual([]);
  expect(view().jobs()).toEqual([]);
  const current = await preflight();
  expect((await send(owner, apply, current.checkpoint)).status).toBe(200);
  expect(await preflight()).toMatchObject({ replays: 1, checkpoint: current.checkpoint });
  const retry = await send(owner, apply, current.checkpoint);
  expect(await readJson(retry)).toMatchObject({ data: { duplicate: true } });
  expect(messages().map((m) => m.project_id)).toEqual([b]);
});

test("GET job routes compare revision when supplied and start routes check project authority before busy", async () => {
  const routes = scopedImportRoutes(imports);
  const jobsRoute = routes.find((route) => route.path === "/import/jobs")!;
  const detailRoute = routes.find(
    (route) => route.method === "GET" && route.path === "/import/jobs/:uuid",
  )!;
  const imapRoute = routes.find((route) => route.path === "/import/imap")!;
  const server = await imapServer(dir, {
    INBOX: {
      flag: String.raw`\Inbox`,
      count: 1,
      message: mail,
    },
  });
  const accountInput = {
    host: "127.0.0.1",
    port: server.port,
    username: "fixture",
    password: "fixture-secret",
    mailbox,
  };
  try {
    const owner = view();
    const job = owner.start(accountInput);
    expect(owner.get(job.uuid).status).toBe("running");
    const baseCall = {
      request: new Request("http://fixture.test/import/jobs"),
      scope: { kind: "owner" } as const,
      params: { uuid: job.uuid },
      revision: "rev-1",
      reads: { revision: () => "rev-1" },
      revalidate: noop,
      json: async () => new Map(Object.entries(accountInput)),
      body: async () => new Uint8Array(raw("blocked")),
    };
    for (const route of [jobsRoute, detailRoute]) {
      expect((await route.handler({ ...baseCall, query: new URLSearchParams() })).status).toBe(200);
      expect(
        (await route.handler({ ...baseCall, query: new URLSearchParams({ revision: "rev-1" }) }))
          .status,
      ).toBe(200);
      expect(
        await failure(
          route.handler({ ...baseCall, query: new URLSearchParams({ revision: "stale" }) }),
        ),
      ).toContain("Reload");
      const duplicate = new URLSearchParams();
      duplicate.append("revision", "rev-1");
      duplicate.append("revision", "stale");
      expect(await failure(route.handler({ ...baseCall, query: duplicate }))).toContain("Reload");
    }
    expect(
      await failure(
        imapRoute.handler({
          ...baseCall,
          scope: { kind: "project", id: a },
          query: new URLSearchParams({ revision: "rev-1" }),
        }),
      ),
    ).toContain("scope");
    expect(
      await failure(
        imapRoute.handler({
          ...baseCall,
          scope: { kind: "owner" },
          query: new URLSearchParams({ revision: "rev-1" }),
        }),
      ),
    ).toContain("running");
    await untilState(() => owner.get(job.uuid).status !== "running", {
      label: "owner IMAP finish",
    });

    const noAuthority = createInstanceImport({
      app: { db, clock, logger: createErrorLogger() },
      store,
      deliver: createDelivery(store),
      downloads: new ImportDownloads(),
      ca: readFileSync(join(dir, "cert.pem")),
      settings: {
        read: () => ({ "webhooks.block_private_addresses": false, "inbox.enabled": true }),
        subscribe: () => noop,
      },
      assertWritable: noop,
    });
    try {
      const noAuthRoutes = scopedImportRoutes(noAuthority);
      const noAuthEml = noAuthRoutes.find((route) => route.path === "/import/eml")!;
      const noAuthImap = noAuthRoutes.find((route) => route.path === "/import/imap")!;
      const ownerJob = noAuthority
        .forGrant({ scope: { kind: "owner" }, revalidate: noop })
        .start(accountInput);
      expect(
        noAuthority.forGrant({ scope: { kind: "owner" }, revalidate: noop }).get(ownerJob.uuid)
          .status,
      ).toBe("running");
      let uploads = 0;
      const emlQueryParams = new URLSearchParams({
        mailbox,
        direction: "inbound",
        folder: "inbox",
        read: "false",
        starred: "false",
        revision: "rev-1",
      });
      expect(
        await failure(
          noAuthImap.handler({
            ...baseCall,
            scope: { kind: "project", id: a },
            query: new URLSearchParams({ revision: "rev-1" }),
          }),
        ),
      ).toContain("scope");
      expect(
        await failure(
          noAuthImap.handler({
            ...baseCall,
            scope: { kind: "owner" },
            query: new URLSearchParams({ revision: "rev-1" }),
          }),
        ),
      ).toContain("running");
      expect(
        await failure(
          noAuthEml.handler({
            ...baseCall,
            request: new Request("http://fixture.test/import/eml", {
              method: "POST",
              headers: { "Content-Type": "message/rfc822" },
            }),
            scope: { kind: "project", id: a },
            query: emlQueryParams,
            body: async () => {
              uploads++;
              return new Uint8Array(raw("never-read"));
            },
          }),
        ),
      ).toContain("scope");
      expect(uploads).toBe(0);
      await untilState(
        () =>
          noAuthority.forGrant({ scope: { kind: "owner" }, revalidate: noop }).get(ownerJob.uuid)
            .status !== "running",
        { label: "no-authority owner IMAP" },
      );
    } finally {
      await noAuthority.stop();
    }
  } finally {
    server.close();
  }
});
