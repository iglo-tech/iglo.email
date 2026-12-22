import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync, mkdirSync } from "node:fs";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { projectDirectory } from "@/projects/layout";
import { InboxStore } from "@/inbox/store";
import { createDelivery } from "@/inbox/deliver";
import type { ImportJob } from "@/inbox/types";
import { certificate, imapServer } from "@/test/inbox/imap-server";
import {
  adminCredentials,
  prepareExecutable,
  startInstance,
  request,
} from "@/test/projects/fixture";
import { instanceCall, instanceLogin } from "@/test/projects/admin-fixture";
import { readJson } from "@/test/read-body";
import { untilState, waitWall } from "@/test/wait";

const host = "127.0.0.1";
const password = "fixture-secret";
const base = "/api/instance/inbox/projects/main/import/";
const mail = (id: number, headers = "") =>
  Buffer.from(
    "Message-ID: <" +
      id +
      "@example.com>\r\nFrom: a@example.com\r\nSubject: Letter " +
      id +
      "\r\n" +
      headers +
      "\r\nHello",
  );

async function fixture(withOther = false) {
  const prepared = await prepareExecutable();
  const { directory, executable } = prepared;
  const admin = await adminCredentials();
  const data = join(directory, "data");
  const dir = projectDirectory(data, "main");
  certificate(directory);
  const token =
    crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const env = {
    IGLO_EMAIL_API_USER: "importer",
    IGLO_EMAIL_API_TOKEN: token,
    NODE_EXTRA_CA_CERTS: join(directory, "cert.pem"),
  };
  const first = await startInstance(executable, data, admin, env);
  if (withOther) {
    const operator = (await instanceLogin(first.port, host, admin)).session!;
    expect(
      (
        await instanceCall(first.port, host, operator, "POST", "/api/instance/projects", {
          name: "Other",
          slug: "other",
          hostname: "other.example.com",
        })
      ).status,
    ).toBe(200);
  }
  await first.stop();
  let otherMailbox = "";
  if (withOther) {
    const other = projectDirectory(data, "other");
    const secondary = openDatabase(other);
    otherMailbox = new InboxStore(secondary, other, createRealClock()).saveMailbox({
      address: "other@example.com",
    }).uuid;
    secondary.close();
  }
  const db = openDatabase(dir);
  const store = new InboxStore(db, dir, createRealClock());
  const mailbox = store.saveMailbox({ address: "team@example.com" }).uuid;
  await createDelivery(store)(mail(1), { mailbox });
  db.close();
  let live = await startInstance(executable, data, admin, env);
  let session = (await instanceLogin(live.port, host, admin)).session!;
  const call = (method: string, path: string, body?: unknown) =>
    instanceCall(live.port, host, session, method, path, body);
  async function job(method: string, path: string, body?: unknown) {
    const response = await call(method, base + path, body);
    const text = await response.text();
    expect(text).not.toContain(password);
    expect(text).not.toContain("wrong-secret");
    expect(response.status, text).toBe(200);
    return (await readJson<{ data: ImportJob }>(new Response(text))).data;
  }
  const status = (uuid: string) => job("GET", "jobs/" + uuid);
  async function finish(uuid: string) {
    let current = await status(uuid);
    await untilState(
      async () => {
        current = await status(uuid);
        return current.status !== "running";
      },
      { label: "IMAP import", progress: () => JSON.stringify(current), stallMs: 12_000 },
    );
    return current;
  }
  async function allow() {
    expect(
      (await call("PUT", "/api/instance/settings/webhooks.block_private_addresses", false)).status,
    ).toBe(200);
  }
  return {
    api: (path: string, body: unknown, authorization = "Basic " + btoa("importer:" + token)) =>
      request(live.port, host, path, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    otherMailbox,
    directory,
    dir,
    mailbox,
    call,
    job,
    finish,
    status,
    allow,
    get port() {
      return live.port;
    },
    async restart(clean = false) {
      if (clean) {
        expect((await live.stop()).code).toBe(0);
      } else {
        live.child.kill("SIGKILL");
      }
      await live.child.exited;
      live = await startInstance(executable, data, admin, env);
      session = (await instanceLogin(live.port, host, admin)).session!;
    },
    help: () => Bun.spawnSync([executable, "inbox", "import-imap", "--help"]),
    async cli(
      port: number,
      target = mailbox,
      key = "importer:" + token,
      exit = 0,
      include?: string,
    ) {
      const child = Bun.spawn(
        [
          executable,
          "inbox",
          "import-imap",
          "--url",
          "http://" + host + ":" + live.port,
          "--mailbox",
          target,
          "--host",
          host,
          "--user",
          "test",
          "--port",
          String(port),
          ...(include ? ["--include", include] : []),
        ],
        {
          env: { IGLO_API_TOKEN: key, IMAP_PASSWORD: password },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const output =
        (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
      expect(output).not.toContain(password);
      expect(await child.exited, output).toBe(exit);
      return output;
    },
    async stop() {
      const result = await live.stop();
      expect(result.stderr).not.toContain(password);
      expect(result.stderr).not.toContain("wrong-secret");
      expect(result.code).toBe(0);
      expect(readFileSync(join(dir, "iglo-email.db")).includes(password)).toBe(false);
    },
    cleanup: prepared.cleanup,
  };
}

test("compiled IMAP client, TLS, labels, sent replies, duplicate SES delivery and reconnect", async () => {
  const f = await fixture();
  const shared = { flag: "", count: 1, message: () => mail(2) };
  const server = await imapServer(f.directory, {
    INBOX: { flag: "", count: 2, message: (i) => mail(i) },
    "Labels/Praca &AUE-": shared,
    "Labels/Enviados": {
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
    Drafts: { ...shared, flag: String.raw`\Drafts` },
  });
  const input = { host, port: server.port, mailbox: f.mailbox, username: "test", password };
  try {
    expect((await request(f.port, host, "/api/inbox/import/jobs")).status).toBe(403);
    const blocked = await f.job("POST", "imap", input);
    expect((await f.finish(blocked.uuid)).error).toBe("IMAP address refused");
    expect(server.state.connections).toBe(0);
    await f.allow();
    const wrong = await f.job("POST", "imap", { ...input, password: "wrong-secret" });
    expect(await f.finish(wrong.uuid)).toMatchObject({
      status: "failed",
      error: "IMAP authentication failed",
    });
    server.state.specialUse = false;
    server.state.drop = 2;
    const output = await f.cli(server.port);
    expect(output).toContain("3 imported, 3 duplicates");
    expect(output).toContain("Skipped folders");
    expect(output).toContain("Junk");
    expect(output).toContain("Drafts");
    expect(server.state.fetched.slice(0, 3)).toEqual([1, 2, 2]);
    expect(await f.cli(server.port)).toContain("0 imported, 6 duplicates");
    server.state.specialUse = true;
    const all = await f.job("POST", "imap", input);
    expect(await f.finish(all.uuid)).toMatchObject({ imported: 0, duplicates: 6 });
    expect((await f.status(all.uuid)).folders.map((v) => v.name)).toContain("Labels/Praca Ł");
    expect(server.state.examined.at(-1)).toBe("All Mail");
    expect(server.state.examined).not.toContain("Junk");
    const included = await f.job("POST", "imap", {
      ...input,
      include: ["junk", "drafts"],
      host: "localhost",
    });
    expect(await f.finish(included.uuid)).toMatchObject({ status: "completed", duplicates: 8 });
    expect(server.state.examined).toContain("Drafts");
    expect(server.state.examined).toContain("Junk");
    await f.stop();
    const db = openDatabase(f.dir);
    try {
      const store = new InboxStore(db, f.dir, createRealClock());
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
  const server = await imapServer(f.directory, {
    INBOX: {
      flag: "",
      count: 4,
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
    expect(await f.finish((await start()).uuid)).toMatchObject({
      imported: 0,
      duplicates: 3,
      failed: 1,
    });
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
    expect(server.state.fetched).toEqual([1]);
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
        (i === 4 ? String.raw`\Spam` : i === 5 ? String.raw`\Trash` : "") +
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
    expect(first.folders.at(-1)).toEqual({ name: "Everything", total: 5, processed: 5 });
    expect(server.state.fetched).toEqual([1, 2]);
    expect(await f.finish((await start()).uuid)).toMatchObject({
      imported: 0,
      duplicates: 3,
      skipped: 3,
    });
    const included = await f.cli(server.port, undefined, undefined, 0, "junk,drafts");
    expect(included).toContain("2 imported, 3 duplicates, 0 failed, 1 skipped");
    expect(included).not.toContain("Skipped folders");
    await f.stop();
    const db = openDatabase(f.dir);
    try {
      const store = new InboxStore(db, f.dir, createRealClock());
      expect(store.threads({ view: "inbox" }).threads.map((t) => t.subject)).toContain("Letter 2");
      expect(store.threads({ view: "spam" }).threads.map((t) => t.subject)).toContain("Letter 5");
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
