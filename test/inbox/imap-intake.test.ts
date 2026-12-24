import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDelivery } from "@/inbox/deliver";
import { importImap, ImportDownloads } from "@/inbox/imap-import";
import type { InboxStore } from "@/inbox/store";
import { readJson } from "@/test/read-body";
import { certificate, imapServer } from "@/test/inbox/imap-server";
import { fixture, message } from "@/test/intake/fixture";
import { LAST_RESORT_MS } from "@/test/progress";
import { projectDirectory } from "@/projects/layout";

// What hangs or spins is ended, by name, by the fixture's wait.
setDefaultTimeout(LAST_RESORT_MS);

const copy = (encoding: string, body: string) =>
  Buffer.from(
    message(
      "shared",
      "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: " + encoding + "\r\n",
    ).replace(/Body$/, body),
  );

async function runImport(store: InboxStore, port: number, ca: Buffer) {
  let totals = { imported: 0, duplicates: 0, failed: 0 };
  const error = await importImap(
    {
      mailbox: store.mailboxes()[0]!.uuid,
      host: "127.0.0.1",
      port,
      username: "test",
      password: "fixture-secret",
    },
    {
      db: store.db,
      ca,
      clock: store.clock,
      signal: new AbortController().signal,
      downloads: new ImportDownloads(),
      blockPrivate: () => false,
      deliver: createDelivery(store),
      save(progress) {
        totals = {
          imported: progress.imported,
          duplicates: progress.duplicates,
          failed: progress.failed,
        };
      },
    },
  );
  expect(error).toBe("");
  return totals;
}

test("a signed SES delivery and an IMAP copy with different transfer encoding and line endings share one message", async () => {
  const f = await fixture();
  const root = mkdtempSync(join(tmpdir(), "imap-intake-"));
  try {
    f.s3.put("shared", copy("quoted-printable", "First=20line\r\nSecond"));
    expect(await f.notify("shared")).toBe(200);
    await f.wait(() => !f.s3.has("shared"));
    const ca = certificate(root).cert;
    const server = await imapServer(root, {
      INBOX: {
        flag: "",
        count: 1,
        message: () => copy("base64", Buffer.from("First line\nSecond").toString("base64")),
      },
    });
    const store = f.project();
    try {
      const before = store.unread(10).threads;
      expect(before).toHaveLength(1);
      const thread = before[0]!.uuid;
      const original = store.thread(thread)!.messages[0]!.uuid;
      const { duplicates } = await runImport(store, server.port, ca);
      expect(server.state.fetched).toEqual([1]);
      expect(duplicates).toBe(1);
      expect(store.threads({ view: "inbox" }).threads.map((t) => t.uuid)).toEqual([thread]);
      expect(store.thread(thread)!.messages.map((m) => m.uuid)).toEqual([original]);
    } finally {
      store.db.close();
      server.close();
    }
  } finally {
    await f.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a damaged imported copy explains why the differently encoded SES original is waiting", async () => {
  const f = await fixture();
  const root = mkdtempSync(join(tmpdir(), "imap-damaged-"));
  try {
    const ca = certificate(root).cert;
    const server = await imapServer(root, {
      INBOX: {
        flag: "",
        count: 1,
        message: () => copy("base64", Buffer.from("First line\nSecond").toString("base64")),
      },
    });
    const store = f.project();
    try {
      expect((await runImport(store, server.port, ca)).imported).toBe(1);
      await store.files.discard(
        readdirSync(join(projectDirectory(f.live.dataDir, "main"), "inbox")),
      );
      f.s3.put("shared", copy("quoted-printable", "First=20line\r\nSecond"));
      expect(await f.notify("shared")).toBe(200);
      const waiting = async () =>
        (
          await readJson<{ data: Array<{ reason: string }> }>(
            await f.call("GET", "/api/instance/inbox/waiting"),
          )
        ).data;
      await f.wait(async () => (await waiting()).length === 1);
      expect((await waiting())[0]?.reason).toContain("different original");
      expect(store.threads({ view: "inbox" }).threads).toHaveLength(1);
      expect(f.s3.has("shared")).toBe(true);
    } finally {
      store.db.close();
      server.close();
    }
  } finally {
    await f.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("bulk SES repair leaves IMAP originals untouched and neither rerun revives deleted mail", async () => {
  const f = await fixture();
  const root = mkdtempSync(join(tmpdir(), "imap-retention-"));
  try {
    await f.set("s3_keep_days", 30);
    const original = message("imported");
    const shared = copy("base64", Buffer.from("First line\nSecond").toString("base64"));
    const ca = certificate(root).cert;
    const server = await imapServer(root, {
      INBOX: { flag: "", count: 2, message: (uid) => (uid === 1 ? Buffer.from(original) : shared) },
    });
    const store = f.project();
    const kept = "/api/instance/inbox/kept";
    const list = async () =>
      (
        await readJson<{
          data: Array<{
            ses_id: string;
            repair: { status: string; skipped: number; reasons: Array<string> } | null;
          }>;
        }>(await f.call("GET", kept))
      ).data;
    const repair = async () => {
      expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
      await f.wait(async () => (await list())[0]?.repair?.status === "complete");
      return (await list())[0]!.repair;
    };
    try {
      expect(await runImport(store, server.port, ca)).toEqual({
        imported: 2,
        duplicates: 0,
        failed: 0,
      });
      expect(await list()).toEqual([]);
      expect(
        (await readJson<{ data: { queued: number } }>(await f.call("POST", kept + "/reingest")))
          .data.queued,
      ).toBe(0);
      const threads = store.threads({ view: "inbox" }).threads;
      expect(threads).toHaveLength(2);
      const uuids = threads.map((t) => t.uuid);
      const messages = () => uuids.map((id) => store.thread(id)!.messages);
      const before = messages();
      f.s3.put("shared", copy("quoted-printable", "First=20line\r\nSecond"));
      expect(await f.notify("shared")).toBe(200);
      await f.wait(async () => (await list()).length === 1);
      expect((await list()).map((item) => item.ses_id)).toEqual(["shared"]);
      expect(await repair()).toMatchObject({
        skipped: 1,
        reasons: ["Duplicate of another original."],
      });
      expect(messages()).toEqual(before);
      const sources = await Promise.all(
        before.flat().map((m) => new Response(store.raw(m.uuid)).text()),
      );
      expect(sources.sort()).toEqual([original, shared.toString()].sort());
      const api = "/api/instance/inbox/projects/main/threads";
      expect((await f.call("PATCH", api, { uuids, folder: "trash" })).status).toBe(200);
      expect((await f.call("DELETE", api, { uuids })).status).toBe(200);
      expect(await runImport(store, server.port, ca)).toEqual({
        imported: 0,
        duplicates: 2,
        failed: 0,
      });
      expect(server.state.fetched).toEqual([1, 2]);
      expect(await repair()).toMatchObject({ skipped: 1, reasons: ["Permanently deleted copy."] });
      await f.set("s3_keep_days", 0);
      await f.wait(() => !f.s3.has("shared"));
      expect(store.mailboxes()[0]!.thread_count).toBe(0);
    } finally {
      store.db.close();
      server.close();
    }
  } finally {
    await f.close();
    rmSync(root, { recursive: true, force: true });
  }
});
