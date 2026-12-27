import { afterEach, beforeEach, expect, test } from "bun:test";
import { openDatabase } from "@/db/connection";
import type { InboxSummary } from "@/inbox/types";
import { projectDirectory } from "@/projects/layout";
import { pushFixture } from "@/test/push/fixture";
import type { PushFixture } from "@/test/push/fixture";
import { asBody } from "@/test/read-body";

let push: PushFixture;
beforeEach(async () => {
  push = await pushFixture();
});
afterEach(async () => {
  await push.close();
});

const summary = async () => {
  const response = await push.f.call("GET", "/api/instance/inbox/summary");
  expect(response.status).toBe(200);
  return asBody<{ data: InboxSummary }>(await response.json()).data;
};
const deliver = async (slug: string, subject: string) => {
  const inbox = push.f.instance.inboxes().find((project) => project.slug === slug)!;
  push.clock.advance(1000);
  await inbox.deliver(
    Buffer.from(
      `From: Ada <ada@example.org>\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@example.org>\r\n` +
        `Date: ${push.clock.now().toUTCString()}\r\n\r\nHello`,
    ),
    { mailbox: push.mailboxes.get(slug)! },
  );
};
const intake = (states: ReadonlyArray<string>) => {
  const db = openDatabase(push.dataDir, "instance.db");
  const now = push.clock.now().toISOString();
  const received = new Date(push.clock.now().getTime() - 10 * 60_000).toISOString();
  for (const [index, state] of states.entries()) {
    db.run(
      `INSERT INTO inbox_intake(ses_id,bucket,object_key,source,state,next_attempt_at,received_at,created_at,updated_at)
VALUES(?,'bucket',?,'sns',?,?,?,?,?)`,
      [`id-${index}`, `mail/${index}`, state, now, received, now, now],
    );
  }
  db.close();
};
const row = async () => (await push.f.call("GET", "/_/admin/instance/projects")).text();

test("the summary totals every project and merges the newest unread threads", async () => {
  expect(await summary()).toMatchObject({
    receiving: false,
    unread: 0,
    threads: [],
    waiting: 0,
    unrouted: 0,
    projects: [
      { slug: "main", unread: 0 },
      { slug: "other", name: "Other", unread: 0 },
    ],
  });
  await deliver("main", "first");
  await deliver("other", "second");
  await deliver("main", "third");
  intake(["pending", "pending", "unrouted", "done"]);
  const found = await summary();
  expect(found.unread).toBe(3);
  expect(found.projects.map(({ slug, unread }) => [slug, unread])).toEqual([
    ["main", 2],
    ["other", 1],
  ]);
  expect(found.threads.map(({ project, subject }) => [project, subject])).toEqual([
    ["main", "third"],
    ["other", "second"],
    ["main", "first"],
  ]);
  expect(found).toMatchObject({ waiting: 2, unrouted: 1 });
  await deliver("other", "fourth");
  const next = await summary();
  expect(next.projects[0]?.version).toBe(found.projects[0]!.version);
  expect(next.projects[1]?.version).not.toBe(found.projects[1]!.version);
  for (let i = 0; i < 25; i++) {
    await deliver("other", `more-${i}`);
  }
  const many = await summary();
  expect(many.unread).toBe(29);
  expect(many.threads).toHaveLength(20);
  for (const [key, value] of [
    ["inbox.s3_bucket", "mail-example"],
    ["inbox.ses_topic_arns", ["arn:aws:sns:eu-west-1:123456789012:inbound"]],
    ["inbox.enabled", true],
  ] as const) {
    expect((await push.f.call("PUT", `/api/instance/settings/${key}`, value)).status).toBe(200);
  }
  expect((await summary()).receiving).toBe(true);
});

test("one project that cannot be read does not break the summary or the page", async () => {
  await deliver("main", "kept");
  await deliver("other", "lost");
  await push.f.call("PUT", "/api/instance/settings/inbox.enabled", true);
  const db = openDatabase(projectDirectory(push.dataDir, "other"));
  db.run("ALTER TABLE inbox_state RENAME TO inbox_state_away");
  try {
    for (let poll = 0; poll < 3; poll++) {
      const found = await summary();
      expect(found.unread).toBe(1);
      expect(found.threads.map((thread) => thread.subject)).toEqual(["kept"]);
      expect(found.projects[1]).toEqual({ slug: "other", name: "Other", unread: 0, version: "" });
    }
    expect((await row()).split('data-testid="project-unread"')[2]).toContain("–");
    const logs = await push.f.logs();
    expect(logs.split("The inbox overview could not read project other")).toHaveLength(2);
  } finally {
    db.run("ALTER TABLE inbox_state_away RENAME TO inbox_state");
    db.close();
  }
  expect((await summary()).unread).toBe(2);
});

test("the Projects page shows mail counts only while the inbox is on", async () => {
  await deliver("other", "unread");
  intake(["pending", "unrouted", "unrouted"]);
  await push.f.call("PUT", "/api/instance/settings/inbox.enabled", false);
  const off = await row();
  expect(off).not.toContain("Unread mail");
  expect(off).not.toContain('href="/_/inbox/');
  expect(off).not.toContain("are waiting for you to decide where they go");
  await push.f.call("PUT", "/api/instance/settings/inbox.enabled", true);
  const on = await row();
  expect(on).toContain("Unread mail");
  expect(on).toContain('href="/_/inbox/other/" aria-label="Unread mail in Other: 1"');
  expect(on).toContain("1 message is late and not delivered yet.");
  expect(on).toContain("2 messages are waiting for you to decide where they go.");
  expect(on).toContain('href="/_/inbox/"');
});
