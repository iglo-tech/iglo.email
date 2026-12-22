import { expect, test } from "bun:test";
import { fixture, host, password, mail } from "@/test/inbox/imap-fixture";
import { imapServer } from "@/test/inbox/imap-server";
import { openDatabase } from "@/db/connection";
import { InboxStore } from "@/inbox/store";
import { createRealClock } from "@/clock";
import type { ImportJob, ImapImportInput } from "@/inbox/types";

const box = (id: number) => ({ flag: "", count: 1, message: () => mail(id) });
async function run(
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
test(
  "unsolicited updates, incorrect sizes, UIDVALIDITY and resume",
  () =>
    run(
      {
        INBOX: {
          flag: "",
          count: 3,
          message: (i) => mail(i + 1),
          metadata: () => " RFC822.SIZE 12",
        },
      },
      async (s, start, dir) => {
        const db = openDatabase(dir);
        try {
          db.run(
            "CREATE TRIGGER reject_delivery BEFORE INSERT ON inbox_messages BEGIN SELECT RAISE(FAIL,'disk full'); END",
          );
          expect(await start()).toMatchObject({
            status: "failed",
            failed: 0,
            error: expect.stringContaining("Local delivery"),
          });
          expect(s.fetched).toEqual([1]);
          db.run("DROP TRIGGER reject_delivery");
          s.fetched.length = 0;
        } finally {
          db.close();
        }
        s.unsolicited = true;
        expect(await start()).toMatchObject({ status: "completed", imported: 3, failed: 0 });
        await start();
        expect(s.fetched).toEqual([1, 2, 3]);
        s.validity++;
        await start();
        expect(s.fetched).toEqual([1, 2, 3, 1, 2, 3]);
      },
    ),
  60_000,
);
test(
  "repeated English roles, unread messages and trash after ordinary folders",
  () =>
    run(
      {
        "INBOX.Trash": box(2),
        "Deleted Messages": box(3),
        Work: box(2),
        "All Mail": box(10),
        Sent: box(4),
        "Sent Messages": box(5),
        "Sent Items": box(6),
        "INBOX.Junk": box(7),
        "INBOX.spam": box(8),
        INBOX: box(9),
      },
      async (s, start, dir) => {
        s.specialUse = false;
        s.delimiter = ".";
        s.unseen = true;
        const job = await start();
        expect(job.skipped_folders.toSorted()).toEqual(["INBOX.Junk", "INBOX.spam"]);
        expect(s.examined.indexOf("Work")).toBeLessThan(s.examined.indexOf("All Mail"));
        expect(s.examined.indexOf("All Mail")).toBeLessThan(s.examined.indexOf("INBOX.Trash"));
        await start(["junk"]);
        const db = openDatabase(dir);
        try {
          const store = new InboxStore(db, dir, createRealClock());
          for (const [view, subjects] of [
            ["sent", [4, 5, 6]],
            ["spam", [7, 8]],
            ["trash", [3]],
            ["archive", [2, 10]],
          ] as const) {
            const names = store.threads({ view }).threads.map((t) => t.subject);
            for (const id of subjects) {
              expect(names).toContain("Letter " + id);
            }
          }
          expect(
            store.threads({ view: "inbox" }).threads.find((t) => t.subject === "Letter 9")
              ?.unread_count,
          ).toBe(1);
        } finally {
          db.close();
        }
      },
    ),
  60_000,
);
test(
  "one folder refusal or broken UID leaves later mail reachable and retries only gaps",
  () =>
    run(
      { INBOX: { flag: "", count: 3, message: (i) => mail(i + 1) }, Broken: box(5), Later: box(6) },
      async (s, start) => {
        s.refuse = "Broken";
        s.alwaysDrop = 2;
        const job = await start();
        expect(job).toMatchObject({
          status: "failed",
          imported: 3,
          failed: 1,
          failures: [{ folder: "INBOX", uid: 2, reason: "Source download failed" }],
        });
        expect(job.folders.find((f) => f.name === "Broken")?.error).toBe("Unable to read folder");
        expect(s.examined).toContain("Later");
        s.refuse = "";
        s.alwaysDrop = 0;
        s.fetched.length = 0;
        expect(await start()).toMatchObject({ imported: 2 });
        expect(s.fetched).toEqual([2, 1]);
      },
    ),
  60_000,
);
test(
  "LIMIT stops before the next UID, resuming after the last commit",
  () =>
    run({ INBOX: { flag: "", count: 5, message: (i) => mail(i + 1) } }, async (s, start) => {
      s.limit = 2;
      expect(await start()).toMatchObject({
        status: "failed",
        failed: 0,
        imported: 1,
        error: expect.stringContaining("limiting"),
      });
      expect(s.fetched).not.toContain(3);
      s.limit = 0;
      s.fetched.length = 0;
      await start();
      expect(s.fetched).toEqual([2, 3, 4, 5]);
    }),
  60_000,
);
test(
  "expunge preserves the missing UID in the result",
  () =>
    run({ INBOX: { flag: "", count: 2, message: (i) => mail(i + 1) } }, async (s, start) => {
      s.expunge = 2;
      expect(await start()).toMatchObject({
        imported: 1,
        failed: 1,
        failures: [{ folder: "INBOX", uid: 2, reason: "Gone at source" }],
      });
    }),
  60_000,
);

test(
  "an over-limit literal cannot pass a small advertised size and only 100 reasons are retained",
  () =>
    run(
      {
        INBOX: {
          flag: "",
          count: 102,
          metadata: (i) => " RFC822.SIZE " + (i === 1 || i === 102 ? 12 : 41_943_041),
          message: (i) => (i === 1 ? Buffer.alloc(41_943_041, 65) : mail(2)),
        },
      },
      async (s, start) => {
        const job = await start();
        expect(job).toMatchObject({ status: "completed", failed: 101, imported: 1 });
        expect(job.failures).toHaveLength(100);
        expect(job.failures[0]).toEqual({
          folder: "INBOX",
          uid: 1,
          reason: "Message exceeds 40 MiB",
        });
        expect(job.failures.at(-1)?.uid).toBe(100);
        expect(s.fetched).toEqual([1, 102]);
      },
    ),
  60_000,
);
test(
  "login connection limits and repeated refusals ask for a later retry",
  () =>
    run({ INBOX: { flag: "", count: 10, message: mail } }, async (s, start) => {
      s.loginLimit = true;
      expect(await start()).toMatchObject({
        status: "failed",
        error: expect.stringContaining("limiting"),
      });
      s.loginLimit = false;
      s.generic = true;
      s.limit = 1;
      expect(await start()).toMatchObject({
        status: "failed",
        error: expect.stringContaining("limiting"),
      });
      expect(s.fetched).toEqual([1, 2, 3, 4]);
    }),
  60_000,
);
