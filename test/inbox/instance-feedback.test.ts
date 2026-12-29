import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "@/app";
import { createSnsClient } from "@/bounces/ses";
import { registerSesRoute, SES_PATH } from "@/bounces/ses-route";
import type { SesNotice, SesProject } from "@/bounces/ses-route";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { writeTransaction } from "@/db/transaction";
import { createTranslation } from "@/i18n/i18n";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { createInstanceFeedback } from "@/inbox/ses";
import { InboxStore } from "@/inbox/store";
import { domainRevision, domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { createPushStore } from "@/push/store";
import { createVapid } from "@/push/vapid";
import { Router } from "@/server/router";
import { envelope, network, TOPIC } from "@/test/bounces/ses-fixture";
import { fixturePageSite } from "@/test/public/site";
import { device } from "@/test/push/fixture";
import { TestClock } from "@/test/server/fixture";

const from = "team@local.test";
const to = "reader@away.test";
const local = "<native@local.test>";
const campaign = "<other@local.test>";
const clock = new TestClock();
let db: ReturnType<typeof openDatabase>,
  root: string,
  store: InboxStore,
  held: boolean,
  projects: Array<SesProject>,
  received: Array<SesNotice>,
  notify: (message: unknown, id?: string) => Promise<number>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "instance-feedback-"));
  db = openDatabase(root, "instance.db");
  runMigrations(db, root, clock, instanceMigrations);
  store = new InboxStore(db, root, clock);
  await store.prepare();
  held = false;
  projects = [];
  received = [];
  const app = createApp({
    db,
    clock,
    i18n: createTranslation(),
    bootstrap: {
      host: "127.0.0.1",
      port: 0,
      rootUrl: "http://fixture.test",
      dataDir: root,
      initialAdmin: { user: "fixture", password: "fixture" },
    },
    logger: {
      error(error) {
        throw error;
      },
      attention() {},
    },
  });
  const router = new Router();
  const reads = new ScopedInboxReads(db, { kind: "owner" });
  registerSesRoute(router, {
    clock,
    logger: app.logger,
    page: fixturePageSite,
    settings: () => ({ enabled: true, webhooksEnabled: true, ses: true, sesTopics: [TOPIC] }),
    limit: (_, next) => next(),
    sns: createSnsClient({ clock, fetch: network().fetch }),
    projects: () => projects,
    servedSeveral: () => false,
    feedback: createInstanceFeedback({
      store,
      held: () => held,
      routing: { unread: (limit) => reads.unread(limit) },
    }),
  });
  notify = async (message, id: string = crypto.randomUUID()) => {
    const body = envelope({ clock }, { Message: JSON.stringify(message), MessageId: id });
    const response = await router.handle(
      app,
      new Request("http://fixture.test" + SES_PATH, {
        method: "POST",
        headers: { "x-amz-sns-message-type": "Notification" },
        body: JSON.stringify(body),
      }),
    );
    return response.status;
  };
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

async function send() {
  const mailbox = store.saveMailbox({ address: from }).uuid;
  const draft = await store.createDraft({
    mailbox,
    from,
    to: [{ address: to, name: "" }],
    cc: [],
    bcc: [],
    subject: "Invoice",
    html: "Hello",
  });
  expect(
    await store.beginSend(
      draft.uuid,
      { revision: draft.revision, attachments: [] },
      local,
      Buffer.from("Hello"),
    ),
  ).toBe(true);
  store.recover();
  return draft;
}

const mail = (messageId: string, header = "") => ({
  messageId,
  destination: [to],
  commonHeaders: { messageId: header },
});
const bounce = { bounceType: "Permanent", bounceSubType: "General" };
const project = (): SesProject => ({
  claims: (header) => header === campaign,
  receive: (notice) => received.push(notice),
});

test("shared feedback follows a send across remapping and queues one owner bounce atomically", async () => {
  const registry = createRegistry(db, clock);
  for (const slug of ["alpha", "beta"]) {
    registry.add({ slug, name: slug, hostname: slug + ".test" });
  }
  const assign = (id: string | null) =>
    updateDomains(db, domainRevision(db), [{ domain: "local.test", project_id: id }]);
  const [a, b] = domainSnapshot(db).projects;
  assign(a!.id);
  const draft = await send();
  projects = [
    project(),
    {
      claims: () => false,
      receive: () => {
        throw new Error("wrong project");
      },
    },
  ];
  assign(b!.id);
  const pushes = createPushStore(db, clock);
  const vapid = createVapid({ store: pushes, clock, subject: "https://mail.example.test" });
  pushes.save(device("phone").subscription, await vapid.publicKey(), () => {});
  expect(await notify({ eventType: "Delivery", mail: mail("ses-1", local) })).toBe(200);
  expect(store.message(draft.uuid)?.status).toBe("sent");
  assign(null);
  const notice = { notificationType: "Bounce", mail: mail("ses-1", campaign), bounce };
  held = true;
  expect(await notify(notice, "retry")).toBe(503);
  expect(store.message(draft.uuid)?.status).toBe("sent");
  held = false;
  expect(await notify(notice, "retry")).toBe(200);
  store.patch({ uuids: [draft.thread_uuid], read: true });
  expect(await notify(notice, "retry")).toBe(200);
  expect(await notify({ mail: mail("ses-1"), bounce })).toBe(200);
  expect(await notify({ notificationType: "Complaint", mail: mail("", local) })).toBe(200);
  expect(store.message(draft.uuid)).toMatchObject({
    status: "bounced",
    is_read: true,
    status_detail: to + ": General\n" + to + ": reported this message as spam",
  });
  expect(received).toEqual([]);
  const claims = writeTransaction(db, () =>
    pushes.claim(clock.now(), new Date(clock.now().getTime() + 1000), () => 10),
  );
  expect(claims).toHaveLength(1);
  expect(JSON.parse(claims[0]!.payload)).toMatchObject({
    id: "bounce:" + draft.uuid,
    url: "/_/inbox/_/t/" + draft.thread_uuid,
    badge: 1,
  });
});

test("legacy notices settle without projects and unrelated feedback still requires a project's own record", async () => {
  const draft = await send();
  store.settle(draft.uuid, { status: "sent", sesId: "old-1" });
  expect(await notify({ mail: mail("old-1"), bounce })).toBe(200);
  expect(store.message(draft.uuid)?.status).toBe("bounced");
  projects = [project()];
  held = true;
  expect(await notify({ notificationType: "Bounce", mail: mail("unknown"), bounce })).toBe(200);
  expect(received).toEqual([]);
  for (const eventType of ["Bounce", "Complaint"]) {
    expect(await notify({ eventType, mail: mail("unrelated", campaign), bounce })).toBe(200);
  }
  expect(received.map((n) => [n.ownRecord, n.events[0]?.type])).toEqual([
    [true, "hard"],
    [true, "complaint"],
  ]);
});

test("the subscriber route resolves the current project after verification and retains single-project fallback before any send", async () => {
  const stale: Array<SesNotice> = [];
  projects = [{ claims: () => true, receive: (notice) => stale.push(notice) }];
  const pending = notify({ notificationType: "Complaint", mail: mail("first") });
  projects = [project()];
  expect(await pending).toBe(200);
  expect(stale).toEqual([]);
  expect(received).toHaveLength(1);
  expect(received[0]?.ownRecord).toBe(false);
});
