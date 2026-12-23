import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { InboxStore } from "@/inbox/store";
import type { ImportJob } from "@/inbox/types";
import { certificate, imapServer } from "@/test/inbox/imap-server";
import { request } from "@/test/projects/fixture";
import { readJson } from "@/test/read-body";
import { waitWall } from "@/test/wait";
import { fixture, host, password, base, mail } from "@/test/inbox/imap-fixture";

test("compiled IMAP client, TLS, labels, sent replies, duplicate SES delivery and reconnect", async () => {
  const f = await fixture();
  const shared = { flag: "", count: 1, message: () => mail(2) };
  const server = await imapServer(f.directory, {
    INBOX: { flag: "", count: 2, message: (i) => mail(i) },
    "Labels/Praca &AUE-": shared,
    "INBOX/Enviados": {
      ...shared,
      flag: String.raw`\Sent`,
      message: () => mail(3, "References: <2@example.com>\r\nDate: 1 Jan 2099 00:00:00 +0000\r\n"),
    },
    "All Mail": {
      ...shared,
      flag: String.raw`\All`,
      count: 2,
      message: (i) => (i === 1 ? mail(2) : mail(4)),
    },
    Junk: { ...shared, flag: String.raw`\Junk` },
    Drafts: { ...shared, flag: String.raw`\Drafts`, message: () => mail(17) },
  });
  const input = { host, port: server.port, mailbox: f.mailbox, username: "test", password };
  try {
    expect((await request(f.port, host, "/api/inbox/import/jobs")).status).toBe(403);
    const blocked = await f.job("POST", "imap", input);
    expect((await f.finish(blocked.uuid)).error).toBe("IMAP address refused");
    const refused = await f.cli(server.port, undefined, undefined, 1);
    expect(refused).toContain("Check --host");
    expect(refused).not.toContain("Run the import again");
    expect(server.state.connections).toBe(0);
    await f.allow();
    const wrong = await f.job("POST", "imap", { ...input, password: "wrong-secret" });
    expect(await f.finish(wrong.uuid)).toMatchObject({
      status: "failed",
      error: "IMAP authentication failed",
    });
    server.state.loginLimit = "Invalid credentials";
    const denied = await f.cli(server.port, undefined, undefined, 1);
    expect(denied).toContain("app password");
    expect(denied).not.toContain("Run the import again");
    server.state.loginLimit = "";
    server.state.specialUse = false;
    server.state.drop = 2;
    const output = await f.cli(server.port, "TEAM@example.com");
    expect(output).toContain("3 imported, 3 duplicates");
    expect(output).toContain("Skipped folders");
    expect(output).toContain("Junk");
    expect(output).toContain("Drafts");
    expect(server.state.fetched.slice(0, 3)).toEqual([1, 2, 2]);
    const downloaded = server.state.fetched.length;
    expect(await f.cli(server.port)).toContain("0 imported, 6 duplicates");
    expect(server.state.fetched).toHaveLength(downloaded);
    server.state.specialUse = true;
    const all = await f.job("POST", "imap", input);
    expect(await f.finish(all.uuid)).toMatchObject({ imported: 0, duplicates: 6 });
    expect(server.state.fetched).toHaveLength(downloaded);
    expect((await f.status(all.uuid)).folders.map((v) => v.name)).toContain("Labels/Praca Ł");
    expect(output).toContain("Move messages you want to keep");
    expect((await f.call("POST", base + "imap", { ...input, include: ["junk"] })).status).toBe(400);
    const included = await f.job("POST", "imap", {
      ...input,
      include: ["drafts"],
      host: "localhost",
    });
    expect(await f.finish(included.uuid)).toMatchObject({
      status: "completed",
      imported: 1,
      duplicates: 6,
    });
    expect(server.state.examined).toContain("Drafts");
    expect(server.state.examined).toContain("Junk");
    await f.stop();
    const db = openDatabase(f.dir);
    try {
      const store = new InboxStore(db, f.dir, createRealClock());
      expect(store.threads({ view: "archive" }).threads.map((t) => t.subject)).toContain(
        "Letter 17",
      );
      const thread = store.threads({ view: "sent" }).threads[0]!;
      expect(thread).toMatchObject({ message_count: 2, is_starred: true, folder: "inbox" });
      const messages = store.thread(thread.uuid)!.messages;
      expect(messages.map((m) => m.status).sort()).toEqual(["received", "sent"]);
      for (const m of messages) {
        expect(m).toMatchObject({ is_read: true, message_at: "2021-01-02T12:00:00.000Z" });
      }
    } finally {
      db.close();
    }
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
}, 60_000);

test("cancel, restart and repeat, retained malformed mail, failed UID and 40 MiB source", async () => {
  const f = await fixture();
  let oversized = false;
  const server = await imapServer(f.directory, {
    INBOX: {
      flag: "",
      count: 4,
      metadata: (i) => (i === 2 && oversized ? " RFC822.SIZE 41943041" : ""),
      message: (i) =>
        i === 1
          ? Buffer.from("bad mail")
          : i === 2
            ? Buffer.alloc(0)
            : i === 3
              ? Buffer.alloc(40 * 1024 * 1024, 65)
              : mail(4),
    },
  });
  const start = () =>
    f.job("POST", "imap", {
      host,
      port: server.port,
      mailbox: f.mailbox,
      username: "test",
      password,
    });
  try {
    await f.allow();
    server.state.hold = 1;
    const job = await start();
    await waitWall(() => server.state.fetched.length > 0);
    expect(
      (
        await f.call("POST", base + "imap", {
          host,
          port: server.port,
          mailbox: f.mailbox,
          username: "test",
          password,
        })
      ).status,
    ).toBe(409);
    expect((await f.job("DELETE", "jobs/" + job.uuid)).status).toBe("cancelled");
    server.state.hold = 2;
    const interrupted = await start();
    await waitWall(() => server.state.fetched.length > 2);
    await f.restart();
    expect(await f.status(interrupted.uuid)).toMatchObject({
      status: "failed",
      error: "interrupted; run it again",
    });
    server.state.hold = 0;
    expect(await f.finish((await start()).uuid)).toMatchObject({
      status: "completed",
      imported: 2,
      duplicates: 1,
      failed: 1,
      failures: [{ folder: "INBOX", uid: 2 }],
    });
    server.state.fetched.length = 0;
    expect(await f.finish((await start()).uuid)).toMatchObject({
      imported: 0,
      duplicates: 3,
      failed: 1,
    });
    expect(server.state.fetched).toEqual([2]);
    oversized = true;
    const sizeWarning = await f.cli(server.port, undefined, undefined, 1);
    expect(sizeWarning).toContain("over 40 MiB");
    expect(sizeWarning).not.toContain("Run the import again");
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
}, 60_000);

test("access controls, generated MCP tools and untrusted certificate", async () => {
  const f = await fixture();
  const untrusted = join(f.directory, "untrusted");
  mkdirSync(untrusted);
  certificate(untrusted);
  const server = await imapServer(untrusted, {
    INBOX: { flag: "", count: 1, message: () => mail(1) },
  });
  const input = { host, port: server.port, mailbox: f.mailbox, username: "test", password };
  try {
    const role = await readJson<{ data: { id: number } }>(
      await f.api("/api/roles/users", { name: "Inbox reader", permissions: ["inbox:get"] }),
    );
    const user = await readJson<{ data: { password: string } }>(
      await f.api("/api/users", {
        username: "reader",
        type: "api",
        status: "enabled",
        user_role_id: role.data.id,
      }),
    );
    expect(
      (await f.api("/api/inbox/import/imap", input, "token reader:" + user.data.password)).status,
    ).toBe(403);
    expect(
      (
        await f.call("POST", "/api/instance/projects", {
          name: "Other",
          slug: "other",
          hostname: "other.example.com",
        })
      ).status,
    ).toBe(200);
    for (const version of ["0.2.0", "1.0.0"]) {
      const response = await request(
        f.port,
        host,
        "/admin/static/licenses/real-require@" + version + ".txt",
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Permission is hereby granted");
    }
    const help = f.help();
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("IGLO_API_TOKEN");
    expect(help.stdout.toString()).toContain("inbox:get");
    expect(help.stdout.toString()).toContain("IMAP_PASSWORD");
    expect(await f.cli(server.port, f.mailbox, "importer:wrong", 1)).toContain("IGLO_API_TOKEN");
    expect(await f.cli(server.port, f.mailbox, "reader:" + user.data.password, 1)).toContain(
      "inbox:manage",
    );
    expect(await f.cli(server.port, crypto.randomUUID(), undefined, 1)).toContain("--mailbox");
    const other = base.replace("/main/", "/other/");
    expect((await f.call("POST", other + "imap", input)).status).toBe(404);
    const tool = async (name: string, args: unknown) => {
      const response = await f.api("/api/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
      const text = await response.text();
      expect(text).not.toContain(password);
      expect(text).not.toContain('"isError":true');
      return text;
    };
    const started = await tool("inbox_import_imap", { body: input });
    const jobs = await readJson<{ data: Array<ImportJob> }>(await f.call("GET", base + "jobs"));
    const uuid = jobs.data[0]!.uuid;
    expect(started).toContain(uuid);
    expect(await tool("inbox_import_status", { uuid })).toContain(uuid);
    expect((await f.call("GET", other + "jobs/" + uuid)).status).toBe(404);
    await f.finish(uuid);
    await f.allow();
    const bad = await f.job("POST", "imap", input);
    expect((await f.finish(bad.uuid)).status).toBe("failed");
    expect(server.state.connections).toBe(0);
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
}, 60_000);

test("two simultaneous projects, mailbox protection, project removal and clean stop", async () => {
  const f = await fixture(true);
  const server = await imapServer(f.directory, {
    INBOX: { flag: "", count: 1, message: () => mail(1) },
  });
  server.state.hold = 1;
  const input = { host, port: server.port, mailbox: f.mailbox, username: "test", password };
  try {
    await f.allow();
    const other = base.replace("/main/", "/other/");
    expect(
      (await f.call("POST", other + "imap", { ...input, mailbox: f.otherMailbox })).status,
    ).toBe(200);
    await waitWall(() => server.state.fetched.length === 1);
    const first = await f.job("POST", "imap", input);
    await waitWall(async () => (await f.status(first.uuid)).folders[0]?.total === 1);
    await waitWall(() => server.state.fetched.length === 2);
    expect(server.state.fetched).toEqual([1, 1]);
    const db = openDatabase(f.dir);
    try {
      const store = new InboxStore(db, f.dir, createRealClock());
      expect(
        await store.deleteMailbox(f.mailbox, true).catch((error: unknown) => error),
      ).toMatchObject({
        status: 409,
      });
    } finally {
      db.close();
    }
    expect(
      (await f.call("DELETE", "/api/instance/projects/other", { confirm: "other" })).status,
    ).toBe(200);
    await waitWall(() => server.state.fetched.length === 2);
    expect((await f.status(first.uuid)).status).toBe("running");
    await f.restart(true);
    expect(await f.status(first.uuid)).toMatchObject({
      status: "failed",
      error: "interrupted; run it again",
    });
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
}, 60_000);

test("partial tagged OK batches retry gaps and retain the real missing UID", async () => {
  const f = await fixture();
  const server = await imapServer(f.directory, {
    INBOX: { flag: "", count: 3, message: (i) => mail(i) },
  });
  try {
    await f.allow();
    Object.assign(server.state, { offset: 41, omitOnce: 1, omitAlways: 2 });
    const job = await f.job("POST", "imap", {
      host,
      port: server.port,
      mailbox: f.mailbox,
      username: "test",
      password,
    });
    expect(await f.finish(job.uuid)).toMatchObject({
      status: "completed",
      imported: 2,
      failed: 1,
      failures: [{ folder: "INBOX", uid: 43 }],
      folders: [{ name: "INBOX", total: 3, processed: 3 }],
    });
    expect(server.state.fetched).toEqual([42, 44]);
    expect(await f.cli(server.port, undefined, undefined, 1)).toContain(
      '"INBOX" UID 43 Metadata unavailable',
    );
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
}, 60_000);

test("failed terminal update recovers on next request and older jobs remain addressable", async () => {
  const f = await fixture();
  const db = openDatabase(f.dir);
  const start = () =>
    f.job("POST", "imap", { host, mailbox: f.mailbox, username: "test", password });
  try {
    db.run(
      "CREATE TRIGGER reject_finish BEFORE UPDATE OF status ON inbox_import_jobs BEGIN SELECT RAISE(FAIL,'write refused'); END",
    );
    const first = await start();
    await waitWall(async () => (await f.call("GET", base + "jobs/" + first.uuid)).status === 500);
    db.run("DROP TRIGGER reject_finish");
    expect((await f.job("DELETE", "jobs/" + first.uuid)).status).toBe("failed");
    const ids = [];
    for (let i = 0; i < 20; i++) {
      const job = await start();
      ids.unshift(job.uuid);
      await f.finish(job.uuid);
    }
    const history = await readJson<{ data: Array<ImportJob> }>(await f.call("GET", base + "jobs"));
    expect(history.data.map((job) => job.uuid)).toEqual(ids);
    expect((await f.status(first.uuid)).status).toBe("failed");
  } finally {
    db.close();
    await f.stop();
    await f.cleanup();
  }
}, 60_000);

test("Gmail imports archived-only mail last, skips flagged mail and downloads a labeled message once", async () => {
  const f = await fixture();
  let restored = false;
  const server = await imapServer(f.directory, {
    Everything: {
      flag: String.raw`\All`,
      count: 5,
      message: (i) => mail(i + 1),
      metadata: (i) =>
        " X-GM-MSGID " +
        (i === 2 ? "17000000000000262140" : String(17_000_000_000_000_000_000n + BigInt(i))) +
        " FLAGS (" +
        (i === 3 ? String.raw`\Draft` : "") +
        ") X-GM-LABELS (" +
        (i === 4 ? String.raw`\Spam` : i === 5 && !restored ? String.raw`\Trash` : "") +
        ")",
    },
    INBOX: {
      flag: "",
      count: 1,
      message: () => mail(2),
      metadata: () => " X-GM-MSGID 17000000000000000001",
    },
    Junk: { flag: String.raw`\Junk`, count: 0, message: () => mail(1) },
    Drafts: { flag: String.raw`\Drafts`, count: 0, message: () => mail(1) },
  });
  server.state.gmail = true;
  try {
    await f.allow();
    const start = () =>
      f.job("POST", "imap", {
        host,
        port: server.port,
        mailbox: f.mailbox,
        username: "test",
        password,
      });
    const first = await f.finish((await start()).uuid);
    expect(first).toMatchObject({
      status: "completed",
      imported: 2,
      duplicates: 1,
      skipped: 3,
      failed: 0,
    });
    expect(first.skipped_folders.toSorted()).toEqual(["Drafts", "Junk"]);
    expect(first.folders.find((f) => f.name === "Everything")).toEqual({
      name: "Everything",
      skipped: 3,
      total: 5,
      processed: 5,
    });
    expect(server.state.fetched).toEqual([1, 2]);
    server.state.fetched.length = 0;
    expect(await f.finish((await start()).uuid)).toMatchObject({
      imported: 0,
      duplicates: 3,
      skipped: 3,
    });
    expect(server.state.fetched).toEqual([]);
    const included = await f.cli(server.port, undefined, undefined, 0, "drafts");
    expect(server.state.fetched).toEqual([3]);
    expect(included).toContain("1 imported, 3 duplicates, 0 failed, 2 skipped");
    expect(included).toContain("Junk");
    restored = true;
    expect(await f.finish((await start()).uuid)).toMatchObject({
      imported: 1,
      skipped: 1,
      duplicates: 4,
    });
    expect(server.state.fetched).toEqual([3, 5]);
    await f.stop();
    const db = openDatabase(f.dir);
    try {
      const store = new InboxStore(db, f.dir, createRealClock());
      expect(store.threads({ view: "inbox" }).threads.map((t) => t.subject)).toContain("Letter 2");
      expect(store.threads({ view: "spam" }).threads).toHaveLength(0);
      expect(store.threads({ view: "archive" }).threads.map((t) => t.subject)).toContain(
        "Letter 3",
      );
    } finally {
      db.close();
    }
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
}, 60_000);

test("turning the inbox off stops a running import and hides both mounts until re-enabled", async () => {
  const f = await fixture();
  const server = await imapServer(f.directory, {
    INBOX: { flag: "", count: 3, message: (i) => mail(i + 1) },
  });
  const start = () =>
    f.job("POST", "imap", {
      host,
      port: server.port,
      mailbox: f.mailbox,
      username: "test",
      password,
    });
  const turn = async (on: boolean) =>
    expect((await f.call("PUT", "/api/instance/settings/inbox.enabled", on)).status).toBe(200);
  try {
    await f.allow();
    server.state.hold = 2;
    const watching = f.cli(server.port, undefined, undefined, 1);
    await waitWall(() => server.state.fetched.includes(2));
    await turn(false);
    await waitWall(() => server.state.closed > 0);
    const output = await watching;
    expect(output).toContain("inbox is turned on");
    const uuid = output.split(" ")[0]!;
    expect((await f.call("GET", base + "jobs/" + uuid)).status).toBe(404);
    expect((await f.api("/api/inbox/import/imap", {})).status).toBe(404);
    expect(server.state.fetched).toEqual([1, 2]);
    server.state.hold = 0;
    await turn(true);
    expect(await f.finish(uuid)).toMatchObject({
      status: "failed",
      imported: 1,
      error: expect.stringContaining("Inbox turned off"),
    });
    expect(await f.finish((await start()).uuid)).toMatchObject({
      status: "completed",
      imported: 2,
      duplicates: 1,
    });
    expect(server.state.fetched).toEqual([1, 2, 2, 3]);
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
}, 60_000);
