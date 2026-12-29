import { openDatabase } from "@/db/connection";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDelivery } from "@/inbox/deliver";
import { InboxStore } from "@/inbox/store";
import { openInstance, openInstanceDatabase, smokeInstanceMail } from "@/projects/instance";
import { projectDirectory } from "@/projects/layout";
import { createInstanceSettings } from "@/settings/instance";
import { holdRecord, placeRestoreHold, releaseRestoreHold } from "@/settings/hold";
import { TestClock } from "@/test/server/fixture";
import {
  createProject,
  deleteProject,
  openLifecycle,
  PRIMARY,
  projectCall,
  projectSession,
} from "@/test/projects/lifecycle-fixture";
import type { LifecycleFixture } from "@/test/projects/lifecycle-fixture";
import { projectOnly, request } from "@/test/projects/fixture";
import { asBody } from "@/test/read-body";

const base = "/api/instance/inbox";
const mappings = "/api/instance/domain-mappings";
const alpha = { slug: "alpha", name: "Alpha", hostname: "alpha.test" };
let root: string, clock: TestClock, live: LifecycleFixture | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mail-runtime-"));
  clock = new TestClock();
});
afterEach(async () => {
  await live?.close();
  live = undefined;
  rmSync(root, { recursive: true, force: true });
});
async function open() {
  live = await openLifecycle(clock, {
    dataDir: root,
    transports: { inboxEndpoint: "http://127.0.0.1:0" },
  });
  return live;
}
async function startupError() {
  const result = await openInstance(
    {
      dataDir: root,
      rootUrl: "http://127.0.0.1",
      listen: { host: "127.0.0.1", port: 0 },
      seed: { admin: { user: undefined, password: undefined } },
    },
    clock,
  ).then(
    async (instance) => {
      await instance.close();
      return null;
    },
    (error: unknown) => error,
  );
  return result;
}
async function seed(held = false) {
  const db = openInstanceDatabase(root, clock);
  try {
    db.run("INSERT INTO inbox_generation VALUES(1,?)", [crypto.randomUUID()]);
    placeRestoreHold(db, clock.now().toISOString());
    if (!held) {
      releaseRestoreHold(db, holdRecord(db)!, clock.now().toISOString());
    }
    const settings = createInstanceSettings(db, clock);
    settings.update((current) => ({ ...current, "inbox.enabled": true }));
    settings.close();
    const store = new InboxStore(db, root, clock);
    await store.prepare();
    const mailbox = store.saveMailbox({ address: "owner@alpha.test" }).uuid;
    const raw = Buffer.from(
      "From: Ana <ana@away.test>\r\nSubject: Private\r\nMessage-ID: <a@away.test>\r\n\r\nHello",
    );
    return await createDelivery(store)(raw, {
      mailbox,
      evidence: {
        state: "complete",
        origin: "ses",
        source: "fixture",
        reason: "signed",
        digest: Bun.SHA256.hash(raw, "hex"),
        matches: [{ recipient: "owner@alpha.test" }],
      },
    });
  } finally {
    db.close();
  }
}
async function data<T>(response: Response) {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return asBody<{ data: T }>(JSON.parse(text)).data;
}
test("owner, instance project and project mounts follow current IDs and preserve mail on deletion", async () => {
  const { message, thread } = await seed();
  const f = await open();
  const path = "/messages/" + message;
  const mounted = base + "/projects/alpha";
  expect(f.instance.inboxes()).toEqual([]);
  expect((await f.call("GET", base + path)).status).toBe(200);
  expect((await request(f.port, PRIMARY, base + path)).status).toBe(401);
  expect(
    (await request(f.port, "foreign.test", base + path, { headers: { cookie: f.operator.cookie } }))
      .status,
  ).toBe(404);
  const summary = await data<{ unread: number; projects: Array<unknown>; revision: string }>(
    await f.call("GET", base + "/summary"),
  );
  expect(summary.unread).toBe(1);
  expect(summary.projects).toEqual([]);
  expect(
    (
      await request(f.port, PRIMARY, base + "/mailboxes?revision=" + summary.revision, {
        method: "POST",
        headers: { cookie: f.operator.cookie },
      })
    ).status,
  ).toBe(403);
  await createProject(f, alpha);
  expect(existsSync(join(projectDirectory(root, "alpha"), "inbox"))).toBe(false);
  const project = await projectSession(f, alpha.hostname);
  expect((await projectCall(f, PRIMARY, projectOnly(project), "GET", base + path)).status).toBe(
    401,
  );
  expect((await projectCall(f, PRIMARY, projectOnly(project), "GET", mounted + path)).status).toBe(
    401,
  );
  const local = () => projectCall(f, alpha.hostname, project, "GET", "/api/inbox" + path);
  expect((await local()).status).toBe(404);
  expect((await f.call("GET", mounted + path)).status).toBe(404);
  const snapshot = await data<{
    staged: boolean;
    revision: number;
    projects: Array<{ id: string }>;
  }>(await f.call("GET", mappings));
  expect(snapshot.staged).toBe(false);
  const assign = (revision: number, project_id: string | null) =>
    f.call("PUT", mappings, { revision, mappings: [{ domain: "alpha.test", project_id }] });
  const assigned = await data<{ revision: number }>(
    await assign(snapshot.revision, snapshot.projects[0]!.id),
  );
  expect((await local()).status).toBe(200);
  expect((await f.call("GET", mounted + path)).status).toBe(200);
  const page = await data<{ revision: string; version: string }>(
    await f.call("GET", mounted + "/threads"),
  );
  const directPage = await local();
  expect(directPage.headers.get("X-Inbox-Revision")).toBe(page.revision);
  expect(page.revision).not.toBe(summary.revision);
  expect(
    (
      await projectCall(
        f,
        alpha.hostname,
        project,
        "POST",
        "/api/inbox/mailboxes?revision=" + page.revision,
        { address: "bad@alpha.test" },
      )
    ).status,
  ).toBe(404);
  const patch = () =>
    f.call("PATCH", mounted + "/threads?revision=" + page.revision + "&version=" + page.version, {
      uuids: [thread],
      starred: true,
    });
  expect((await patch()).status).toBe(200);
  const unmapped = await data<{ revision: number }>(await assign(assigned.revision, null));
  expect((await patch()).status).toBe(409);
  expect((await local()).status).toBe(404);
  await data(await assign(unmapped.revision, snapshot.projects[0]!.id));
  expect((await deleteProject(f, "alpha")).status).toBe(200);
  expect((await f.call("GET", mounted + path)).status).toBe(404);
  expect((await f.call("GET", base + path)).status).toBe(200);
  await createProject(f, alpha);
  expect((await f.call("GET", mounted + path)).status).toBe(404);
  expect(f.failures).toEqual([]);
});
test("held smoke and startup allow owner reads while refusing writes", async () => {
  const { message } = await seed(true);
  expect(await smokeInstanceMail(root)).toBe(true);
  const f = await open();
  const read = await f.call("GET", base + "/messages/" + message);
  expect(read.status).toBe(200);
  const rev = read.headers.get("X-Inbox-Revision");
  expect(
    (await f.call("POST", base + "/mailboxes?revision=" + rev, { address: "new@local.test" }))
      .status,
  ).toBe(503);
  expect(f.failures).toEqual([]);
});
test("an isolated marker cannot activate or fall back to project stores", async () => {
  const db = openInstanceDatabase(root, clock);
  db.run("INSERT INTO inbox_generation VALUES(1,?)", [crypto.randomUUID()]);
  db.close();
  expect(await startupError()).toMatchObject({
    message: "Unverified instance Inbox generation",
  });
  expect(existsSync(join(root, "inbox"))).toBe(false);
});
test("legacy startup tolerates an empty directory but refuses orphaned files", async () => {
  const dir = join(root, "inbox");
  mkdirSync(dir);
  const first = await open();
  await first.close(true);
  live = undefined;
  const raw = join(dir, crypto.randomUUID());
  writeFileSync(raw, "synthetic");
  expect(await startupError()).toMatchObject({
    message: "Mixed instance and project Inbox files",
  });
  expect(existsSync(raw)).toBe(true);
});

test("a project restore hold blocks mutation, mapping and deletion while preserving owner reads", async () => {
  const { message } = await seed();
  const first = await open();
  await createProject(first, alpha);
  await first.close(true);
  live = undefined;
  const project = openDatabase(projectDirectory(root, alpha.slug));
  placeRestoreHold(project, clock.now().toISOString());
  project.close();
  const f = await open();
  const read = await f.call("GET", base + "/messages/" + message);
  expect(read.status).toBe(200);
  const revision = read.headers.get("X-Inbox-Revision");
  expect(
    (
      await f.call("POST", base + "/mailboxes?revision=" + revision, {
        address: "foreign@beta.test",
      })
    ).status,
  ).toBe(503);
  const current = await data<{ revision: number; projects: Array<{ id: string }> }>(
    await f.call("GET", mappings),
  );
  expect(
    (
      await f.call("PUT", mappings, {
        revision: current.revision,
        mappings: [{ domain: alpha.hostname, project_id: current.projects[0]!.id }],
      })
    ).status,
  ).toBe(503);
  expect((await deleteProject(f, alpha.slug)).status).toBe(409);
  expect(f.instance.projects().map((p) => p.slug)).toEqual([alpha.slug]);
});

test("zero-project drafts retain an unmapped sender when handoff is denied", async () => {
  await seed();
  const f = await open();
  const res = await f.call("GET", base + "/mailboxes");
  const boxes = await data<Array<{ uuid: string; address: string }>>(res);
  const box = boxes[0]!;
  const token = res.headers.get("X-Inbox-Revision");
  const saved = await f.call("POST", base + "/drafts?revision=" + token, {
    mailbox: box.uuid,
    from: box.address,
    to: [{ name: "Ana", address: "ana@away.test" }],
    cc: [],
    bcc: [],
    subject: "Owner draft",
    html: "",
  });
  const draft = await data<{ uuid: string; revision: number }>(saved);
  const path = base + "/drafts/" + draft.uuid;
  const sent = await f.call(
    "POST",
    path + "/send?revision=" + saved.headers.get("X-Inbox-Revision"),
    { revision: draft.revision, attachments: [] },
  );
  expect(sent.status).toBe(403);
  expect(await data(await f.call("GET", path))).toMatchObject({
    from: box.address,
    subject: "Owner draft",
  });
});

test("a second project mail store stops startup without cleaning either directory", async () => {
  await seed();
  const f = await open();
  await createProject(f, alpha);
  await f.close(true);
  live = undefined;
  const directory = projectDirectory(root, alpha.slug);
  const db = openDatabase(directory);
  const store = new InboxStore(db, directory, clock);
  store.saveMailbox({ address: "other@alpha.test" });
  db.close();
  expect(await startupError()).toMatchObject({
    message: "Mixed instance and project Inbox data",
  });
  expect(existsSync(join(directory, "inbox"))).toBe(false);
  expect(existsSync(join(root, "inbox"))).toBe(true);
});

test("an unreadable release timestamp cannot activate a writer", async () => {
  await seed(true);
  const db = openInstanceDatabase(root, clock);
  releaseRestoreHold(db, holdRecord(db)!, "invalid");
  db.close();
  expect(await startupError()).toMatchObject({ message: "Unverified instance Inbox generation" });
});

test("an earlier staged schema cannot pass smoke or start without composition history", async () => {
  await seed(true);
  const db = openInstanceDatabase(root, clock);
  db.run("DROP TABLE inbox_composition_roots");
  db.close();
  const refused = { message: "Unverified instance Inbox generation" };
  expect(await smokeInstanceMail(root).catch((error: unknown) => error)).toMatchObject(refused);
  expect(await startupError()).toMatchObject(refused);
});
