import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDelivery } from "@/inbox/deliver";
import { importImap, ImportDownloads } from "@/inbox/imap-import";
import { certificate, imapServer } from "@/test/inbox/imap-server";
import { fixture, message } from "@/test/intake/fixture";

const copy = (encoding: string, body: string) =>
  Buffer.from(
    message(
      "shared",
      "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: " + encoding + "\r\n",
    ).replace(/Body$/, body),
  );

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
      let duplicates = 0;
      const error = await importImap(
        {
          mailbox: store.mailboxes()[0]!.uuid,
          host: "127.0.0.1",
          port: server.port,
          username: "test",
          password: "fixture-secret",
        },
        {
          db: store.db,
          ca,
          clock: f.clock,
          signal: new AbortController().signal,
          downloads: new ImportDownloads(),
          blockPrivate: () => false,
          deliver: createDelivery(store),
          save(progress) {
            duplicates = progress.duplicates;
          },
        },
      );
      expect(error).toBe("");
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
}, 30_000);
