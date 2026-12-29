import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Thread, ThreadPage, Draft } from "@/inbox/types";
import { must } from "@/invariant";
import { placeRestoreHold } from "@/settings/hold";
import { temporaryDirectory, removeDirectory, runBackup } from "@/test/backup/fixture";
import { wired, OTHER } from "@/test/inbox/wired";
import { instanceCall, instanceLogin } from "@/test/projects/admin-fixture";
import { request, startInstance } from "@/test/projects/fixture";
import { PRIMARY } from "@/test/projects/lifecycle-fixture";
import { asBody, readJson } from "@/test/read-body";

const executable = join(process.cwd(), "dist/iglo.email");
const inbox = "/api/instance/inbox",
  registry = "/api/instance/domain-mappings";
const alias = "desk@shared.test";
const date = "2026-01-01T10:00:00.000Z";

async function legacy(dir: string) {
  const f = await wired();
  try {
    const mailbox = (
      await f.mailbox("main", "team@home.test", {
        aliases: [{ address: alias, display_name: "Support" }],
      })
    ).uuid;
    const reader = await f.apiUser("other", ["inbox:get"]);
    const raw = Buffer.from(
      [
        "From: Ana <ana@away.test>",
        "To: " + alias,
        "Subject: Quarterly report",
        "Message-ID: <report@away.test>",
        "Content-Type: multipart/mixed; boundary=b",
        "",
        "--b",
        "Content-Type: text/plain",
        "",
        "Quarterly",
        "--b",
        "Content-Type: text/plain",
        "Content-Disposition: attachment; filename=report.txt",
        "",
        "Synthetic file",
        "--b--",
        "",
      ].join("\r\n"),
    );
    const proven = await f.deliver("main", mailbox, raw, {
      deliveredTo: alias,
      starred: true,
      receivedAt: new Date(date),
    });
    const unknown = await f.deliver(
      "main",
      mailbox,
      "From: Ben <ben@away.test>\r\nTo: " + alias + "\r\nSubject: Private\r\n\r\nUnverified",
      { deliveredTo: alias },
    );
    return { reader, mailbox, proven, unknown, raw, admin: f.admin };
  } finally {
    await f.close(true);
    renameSync(f.dataDir, dir);
  }
}

function hold(dir: string, mailbox: string, message: string, raw: Buffer) {
  const db = new Database(join(dir, "instance.db"));
  try {
    db.run("DELETE FROM push_outbox; DELETE FROM push_subscriptions");
    const route = {
      remaining: [],
      review: [],
      unknownReceipt: false,
      scanPending: false,
      envelope: [alias],
      sweptAt: null,
      hash: Bun.SHA256.hash(raw, "hex"),
      copies: [{ project: "main", mailbox, message, served: [alias] }],
    };
    db.run(
      `INSERT INTO inbox_intake(ses_id,bucket,object_key,recipients_json,source,state,next_attempt_at,received_at,created_at,updated_at)
VALUES('fixture','private','fixture',?,'sns','kept',?,?,?,?)`,
      [JSON.stringify(route), date, date, date, date],
    );
    placeRestoreHold(db, date);
  } finally {
    db.close(true);
  }
}

async function migrate(root: string, dir: string, retirePrimary = false) {
  const backup = join(root, "backup"),
    plan = join(root, "plan.json"),
    approval = join(root, "approval.json");
  const common = ["--data-dir", dir];
  const backed = await runBackup(executable, [...common, "--output", backup]);
  expect(backed.exitCode, backed.stderr).toBe(0);
  expect((await runBackup(executable, ["--verify", backup])).exitCode).toBe(0);
  writeFileSync(
    plan,
    JSON.stringify({
      version: 1,
      projects: [{ slug: "main" }, { slug: "other" }],
      mappings: [],
      retirePrimary,
      previousBinarySha256: Bun.SHA256.hash("synthetic previous binary", "hex"),
    }),
    { mode: 0o600 },
  );
  function phase(action: string, consent?: Record<string, unknown>) {
    if (consent) {
      writeFileSync(approval, JSON.stringify({ action, ...consent }), { mode: 0o600 });
    }
    const r = Bun.spawnSync(
      [
        executable,
        "inbox",
        "migrate",
        "--" + action,
        ...common,
        "--backup",
        backup,
        "--plan",
        plan,
        ...(consent ? ["--approval", approval] : []),
      ],
      { env: { PATH: "", SQLITE_TMPDIR: root } },
    );
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return asBody<{
      sourceSha256: string;
      backupSha256: string;
      planSha256: string;
      phase: string;
      stagedSha256: string;
      disclosure?: unknown;
      counts: unknown;
    }>(JSON.parse(r.stdout.toString()));
  }
  const { sourceSha256, backupSha256, planSha256, counts } = phase("dry-run");
  expect(counts).toMatchObject({ messages: 2, unresolved: 1, assignments: 0 });
  const binding = { sourceSha256, backupSha256, planSha256 };
  const { stagedSha256, disclosure } = phase("prepare", binding);
  expect(
    phase("publish", {
      ...binding,
      stagedSha256,
      disclosure,
      historicalDisclosureReviewed: true,
      ...(retirePrimary
        ? {
            retirement: {
              action: "retire-primary-main",
              nonMailArchiveVerified: true,
              externalDependenciesReviewed: true,
            },
          }
        : {}),
    }).phase,
  ).toBe("completed");
  const released = await runBackup(executable, [
    ...common,
    "--release-hold",
    "--consent-reconciled",
  ]);
  expect(released.exitCode, released.stderr).toBe(0);
}

test("compiled cutover keeps an unproven alias copy private as history changes projects", async () => {
  const root = temporaryDirectory();
  try {
    const dir = join(root, "data");
    const { mailbox, reader, proven, unknown, raw, admin } = await legacy(dir);
    hold(dir, mailbox, proven.message, raw);
    await migrate(root, dir);
    const server = await startInstance(executable, dir, admin);
    try {
      const { port } = server;
      const session = must((await instanceLogin(port, PRIMARY, admin)).session, "owner");
      async function owner<T>(path: string, method = "GET", body?: unknown) {
        const r = await instanceCall(port, PRIMARY, session, method, path, body);
        expect(r.status, path).toBe(200);
        return (await readJson<{ data: T }>(r)).data;
      }
      const local = (path: string) =>
        request(port, OTHER, "/api/inbox" + path, { headers: { authorization: reader } });
      const detail = await owner<Thread>(inbox + "/threads/" + proven.thread);
      expect(detail).toMatchObject({
        last_message_at: date,
        is_starred: true,
        has_attachments: true,
      });
      const file = "/attachments/" + must(detail.messages[0]?.attachments[0], "attachment").uuid;
      const source = "/messages/" + proven.message + "/raw";
      const summary = await owner<{ revision: string }>(inbox + "/summary");
      expect(summary).toMatchObject({ unread: 2 });
      const reply = await owner<Draft>(inbox + "/drafts?revision=" + summary.revision, "POST", {
        mailbox,
        from: alias,
        to: [{ name: "Ben", address: "ben@away.test" }],
        cc: [],
        bcc: [],
        subject: "Re: Private",
        html: "<p>Reply</p>",
        reply_to_message: unknown.message,
      });
      const snapshot = await owner<{
        projects: Array<{ slug: string; id: string }>;
        revision: number;
        mappings: Array<unknown>;
      }>(registry);
      expect(snapshot.mappings).toEqual([]);
      let revision = snapshot.revision;
      async function assign(slug: string | null) {
        const project_id = slug
          ? must(
              snapshot.projects.find((p) => p.slug === slug),
              "project",
            ).id
          : null;
        revision = (
          await owner<{ revision: number }>(registry, "PUT", {
            revision,
            mappings: [{ domain: "shared.test", project_id }],
          })
        ).revision;
      }
      const threads = async () =>
        (
          await readJson<{ data: ThreadPage }>(await local("/threads?q=Quarterly"))
        ).data.threads.map((t) => t.uuid);
      expect(await threads()).toEqual([]);
      await assign("other");
      expect(await threads()).toEqual([proven.thread]);
      expect(await (await local(file)).text()).toBe("Synthetic file");
      expect(Buffer.from(await (await local(source)).arrayBuffer())).toEqual(raw);
      for (const path of ["/threads/" + unknown.thread, "/drafts/" + reply.uuid]) {
        expect((await local(path)).status).toBe(404);
      }
      await assign("main");
      expect(await threads()).toEqual([]);
      for (const path of [file, source]) {
        expect((await local(path)).status).toBe(404);
        const mounted = inbox + "/projects/main" + path;
        expect((await instanceCall(port, PRIMARY, session, "GET", mounted)).status).toBe(200);
      }
      await assign(null);
      expect(
        (await instanceCall(port, PRIMARY, session, "GET", inbox + "/projects/main" + file)).status,
      ).toBe(404);
      expect((await owner<ThreadPage>(inbox + "/threads?view=inbox")).threads).toHaveLength(2);
    } finally {
      await server.stop();
    }
  } finally {
    removeDirectory(root);
  }
});

test("compiled retirement preserves live instance admin, settings and shared mail while quarantining main non-mail assets", async () => {
  const root = temporaryDirectory();
  try {
    const dir = join(root, "data");
    const { mailbox, proven, raw, admin } = await legacy(dir);
    hold(dir, mailbox, proven.message, raw);
    const mainDir = join(dir, "projects", "main");
    const mainDb = new Database(join(mainDir, "iglo-email.db"));
    try {
      mainDb.run("DELETE FROM sessions");
      mainDb.run(
        "INSERT INTO templates(name,type,subject,body,body_source,is_default) VALUES('Retained brand','campaign','Hi','<p>Brand</p>','','0')",
      );
      mainDb.run("UPDATE settings SET value=? WHERE key='app.site_name'", [
        JSON.stringify("Main Archive Brand"),
      ]);
      mainDb.run(
        "INSERT INTO subscribers(uuid,email,name,attribs,status) VALUES(?,'kept@example.test','Kept','{}','enabled')",
        [crypto.randomUUID()],
      );
    } finally {
      mainDb.close(true);
    }
    mkdirSync(join(mainDir, "uploads"), { recursive: true });
    writeFileSync(join(mainDir, "uploads", "brand.txt"), "non-mail upload");
    await migrate(root, dir, true);

    expect(existsSync(join(dir, "projects", "main"))).toBe(false);
    const quarantine = join(dir + ".inbox-generation.retirement", "main");
    expect(readFileSync(join(quarantine, "uploads", "brand.txt"), "utf-8")).toBe("non-mail upload");
    const archived = new Database(join(quarantine, "iglo-email.db"), { readonly: true });
    try {
      expect(
        archived.query("SELECT name FROM templates WHERE name='Retained brand'").get(),
      ).toEqual({ name: "Retained brand" });
      expect(archived.query("SELECT value FROM settings WHERE key='app.site_name'").get()).toEqual({
        value: JSON.stringify("Main Archive Brand"),
      });
      expect(
        archived.query("SELECT email FROM subscribers WHERE email='kept@example.test'").get(),
      ).toEqual({ email: "kept@example.test" });
    } finally {
      archived.close(true);
    }

    const server = await startInstance(executable, dir, admin);
    try {
      const { port } = server;
      const session = must((await instanceLogin(port, PRIMARY, admin)).session, "owner");
      const projectsResponse = await instanceCall(
        port,
        PRIMARY,
        session,
        "GET",
        "/api/instance/projects",
      );
      expect(projectsResponse.status).toBe(200);
      const listed = (await readJson<{ data: Array<{ slug: string }> }>(projectsResponse)).data;
      expect(listed.map((p) => p.slug)).toEqual(["other"]);
      const settingsResponse = await instanceCall(
        port,
        PRIMARY,
        session,
        "GET",
        "/api/instance/settings",
      );
      expect(settingsResponse.status).toBe(200);
      expect(
        (await readJson<{ data: { "inbox.enabled": boolean } }>(settingsResponse)).data[
          "inbox.enabled"
        ],
      ).toBe(true);
      const threadsResponse = await instanceCall(
        port,
        PRIMARY,
        session,
        "GET",
        inbox + "/threads?view=inbox",
      );
      expect(threadsResponse.status).toBe(200);
      expect((await readJson<{ data: ThreadPage }>(threadsResponse)).data.threads).toHaveLength(2);
    } finally {
      await server.stop();
    }
  } finally {
    removeDirectory(root);
  }
});
