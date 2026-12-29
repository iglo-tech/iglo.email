import { expect } from "bun:test";
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { projectDirectory } from "@/projects/layout";
import { InboxStore } from "@/inbox/store";
import { createDelivery } from "@/inbox/deliver";
import type { ImportJob, ImapImportInput } from "@/inbox/types";
import { certificate, imapServer } from "@/test/inbox/imap-server";
import {
  adminCredentials,
  prepareExecutable,
  startInstance,
  request,
} from "@/test/projects/fixture";
import { instanceCall, instanceLogin } from "@/test/projects/admin-fixture";
import { readJson } from "@/test/read-body";
import { untilState } from "@/test/wait";

export const host = "127.0.0.1";
export const password = "fixture-secret";
export const base = "/api/instance/inbox/projects/main/import/";
export const mail = (id: number, headers = "") =>
  Buffer.from(
    "Message-ID: <" +
      id +
      "@example.com>\r\nFrom: a@example.com\r\nSubject: Letter " +
      id +
      "\r\n" +
      headers +
      "\r\nHello",
  );

export async function fixture(withOther = false) {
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
  registerLegacyPrimary(data);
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
  expect((await call("PUT", "/api/instance/settings/inbox.enabled", true)).status).toBe(200);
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
    eml: (body: Uint8Array<ArrayBuffer>) =>
      request(
        live.port,
        host,
        base + `eml?mailbox=${mailbox}&direction=inbound&folder=inbox&read=false&starred=false`,
        {
          method: "POST",
          headers: {
            cookie: session.cookie,
            "x-csrf-token": session.csrf,
            "content-type": "message/rfc822",
          },
          body,
        },
      ),
    api: (path: string, body?: unknown, authorization = "Basic " + btoa("importer:" + token)) =>
      request(live.port, host, path, {
        method: body === undefined ? "GET" : "POST",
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
      sourceHost = host,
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
          sourceHost,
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

export const box = (id: number) => ({ flag: "", count: 1, message: () => mail(id) });
export async function runImport(
  boxes: Parameters<typeof imapServer>[1],
  work: (
    state: Awaited<ReturnType<typeof imapServer>>["state"],
    start: (include?: ImapImportInput["include"]) => Promise<ImportJob>,
    dir: string,
  ) => Promise<void>,
) {
  const f = await fixture();
  const server = await imapServer(f.directory, boxes);
  try {
    await f.allow();
    await work(
      server.state,
      async (include) =>
        f.finish(
          (
            await f.job("POST", "imap", {
              host,
              port: server.port,
              mailbox: f.mailbox,
              username: "test",
              password,
              include,
            })
          ).uuid,
        ),
      f.dir,
    );
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
}
