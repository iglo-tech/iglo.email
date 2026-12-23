import { expect, test } from "bun:test";
import { mail, box, runImport } from "@/test/inbox/imap-fixture";
import { openDatabase } from "@/db/connection";
import { InboxStore } from "@/inbox/store";
import { createRealClock } from "@/clock";
test(
  "unsolicited updates, incorrect sizes, UIDVALIDITY and resume",
  () =>
    runImport(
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
        s.uidNext = 3;
        await start();
        expect(s.fetched).toEqual([1, 2, 3, 1, 2, 3]);
        s.fetched.length = 0;
        s.uidNext = 4;
        s.validity++;
        await start();
        expect(s.fetched).toEqual([1, 2, 3]);
      },
    ),
  60_000,
);
test(
  "repeated English roles, unread messages and trash after ordinary folders",
  () =>
    runImport(
      {
        "INBOX.Trash": box(2),
        "Deleted Messages": box(3),
        Work: box(2),
        "All Mail": box(10),
        Enviados: box(11),
        Gesendet: box(12),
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
        expect(job.skipped_folders.toSorted()).toEqual([
          "Deleted Messages",
          "INBOX.Junk",
          "INBOX.Trash",
          "INBOX.spam",
        ]);
        expect(s.examined.indexOf("Work")).toBeLessThan(s.examined.indexOf("All Mail"));
        expect(s.examined.indexOf("All Mail")).toBeLessThan(s.examined.indexOf("INBOX.Trash"));
        for (const name of job.skipped_folders) {
          expect(job.folders.find((f) => f.name === name)).toMatchObject({
            total: 1,
            processed: 0,
            skip_reason: expect.stringContaining("Move messages"),
          });
        }
        const db = openDatabase(dir);
        try {
          const store = new InboxStore(db, dir, createRealClock());
          expect(store.threads({ view: "trash" }).threads).toHaveLength(0);
          expect(store.threads({ view: "spam" }).threads).toHaveLength(0);
          for (const [view, subjects] of [
            ["sent", [4, 5, 6, 11, 12]],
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
    runImport(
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
  "LIMIT is checked on a fresh connection, then new UIDs precede retries",
  () =>
    runImport({ INBOX: { flag: "", count: 5, message: (i) => mail(i + 1) } }, async (s, start) => {
      s.limit = 2;
      expect(await start()).toMatchObject({
        status: "failed",
        failed: 2,
        imported: 1,
        error: expect.stringContaining("consecutive read failures"),
      });
      expect(s.fetched).toEqual([1, 2, 2, 3]);
      s.limit = 0;
      s.fetched.length = 0;
      await start();
      expect(s.fetched).toEqual([4, 5, 2, 3]);
    }),
  60_000,
);
test(
  "expunge retires the missing UID without a failure",
  () =>
    runImport({ INBOX: { flag: "", count: 2, message: (i) => mail(i + 1) } }, async (s, start) => {
      s.expunge = 2;
      expect(await start()).toMatchObject({
        imported: 1,
        failed: 0,
        duplicates: 0,
        failures: [],
      });
    }),
  60_000,
);

test(
  "an over-limit literal cannot pass a small advertised size and only 100 reasons are retained",
  () =>
    runImport(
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
  "incomplete listings are checked before committing the folder checkpoint",
  () =>
    runImport({ INBOX: { flag: "", count: 4, message: (i) => mail(i + 1) } }, async (s, start) => {
      s.uidNext = 5;
      s.generic = true;
      s.omitOnce = 2;
      expect(await start()).toMatchObject({ imported: 4, duplicates: 0, failed: 0 });
      expect(s.fetched).toEqual([1, 2, 3, 4]);
      s.validity++;
      s.generic = false;
      s.missingSearch = 2;
      s.omitAlways = 2;
      for (let run = 0; run < 2; run++) {
        expect(await start()).toMatchObject({
          status: "failed",
          duplicates: 0,
          folders: [{ name: "INBOX", error: expect.stringContaining("1 message") }],
        });
      }
      s.missingSearch = 0;
      s.omitAlways = 0;
      expect(await start()).toMatchObject({ status: "completed", duplicates: 4 });
    }),
  60_000,
);

test("deleted drafts leave the retry list and remaining eligible drafts import", async () => {
  const inbox = {
    flag: "",
    count: 3,
    message: (uid: number) => mail(uid + 1),
    metadata: () => String.raw` FLAGS (\Draft)`,
  };
  await runImport({ INBOX: inbox }, async (s, start) => {
    s.uidNext = 4;
    expect((await start()).skipped).toBe(3);
    inbox.count = 1;
    s.offset = 2;
    expect(await start(["drafts"])).toMatchObject({
      imported: 1,
      failed: 0,
      duplicates: 0,
      folders: [{ total: 1, processed: 1 }],
    });
    expect(s.fetched).toEqual([3]);
    expect(await start()).toMatchObject({ duplicates: 1, failed: 0, skipped: 0 });
  });
}, 60_000);

test("a restored label gets a turn even with two permanently failing messages", async () => {
  let hidden = true;
  const inbox = {
    flag: "",
    count: 3,
    message: (uid: number) => mail(uid + 1),
    metadata: (i: number) => (hidden && i === 1 ? String.raw` X-GM-LABELS (\Trash)` : ""),
  };
  await runImport({ Everything: { ...inbox, flag: String.raw`\All` } }, async (s, start) => {
    s.gmail = true;
    s.refused = [2, 3];
    expect((await start()).skipped).toBe(1);
    hidden = false;
    s.fetched.length = 0;
    expect(await start()).toMatchObject({ imported: 1, failed: 2, skipped: 0 });
    expect(s.fetched.at(-1)).toBe(1);
  });
}, 60_000);

test("an expunge before SEARCH updates the count on reopen", async () => {
  const inbox = { flag: "", count: 3, message: (uid: number) => mail(uid + 1) };
  await runImport({ INBOX: inbox }, async (s, start) => {
    s.uidNext = 4;
    s.expungeBeforeSearch = true;
    expect(await start()).toMatchObject({
      status: "completed",
      imported: 2,
      duplicates: 0,
      folders: [{ processed: 2, total: 2 }],
    });
    expect(s.fetched).toEqual([2, 3]);
    inbox.count++;
    s.uidNext = 5;
    s.expungeBeforeSearch = true;
    expect(await start()).toMatchObject({
      status: "completed",
      imported: 1,
      duplicates: 1,
      folders: [{ processed: 2, total: 2 }],
    });
    expect(s.fetched).toEqual([2, 3, 4]);
  });
}, 60_000);
