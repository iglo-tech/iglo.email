import { expect, test } from "bun:test";
import { mail, box, runImport } from "@/test/inbox/imap-fixture";
import { openDatabase } from "@/db/connection";
import { InboxStore } from "@/inbox/store";
import { createRealClock } from "@/clock";

test(
  "Gmail uses message labels for direction, even under Quotes/Sent",
  () =>
    runImport(
      {
        "[Gmail]/Sent Mail": {
          ...box(3),
          flag: String.raw`\Sent`,
          metadata: () => " X-GM-LABELS ()",
        },
        Custom: { ...box(4), metadata: () => String.raw` X-GM-LABELS (\Sent)` },
        "Quotes/Sent": {
          ...box(2),
          message: () =>
            Buffer.from(mail(2).toString().replace("a@example.com", "customer@example.org")),
          metadata: () => ' X-GM-LABELS ("Quotes/Sent")',
        },
        "All Mail": {
          ...box(2),
          message: () =>
            Buffer.from(mail(2).toString().replace("a@example.com", "customer@example.org")),
          flag: String.raw`\All`,
          metadata: () => ' X-GM-LABELS ("Quotes/Sent")',
        },
      },
      async (s, start, dir) => {
        s.gmail = true;
        expect(await start()).toMatchObject({ status: "completed", failed: 0 });
        const db = openDatabase(dir);
        try {
          const store = new InboxStore(db, dir, createRealClock());
          expect(
            store
              .threads({ view: "sent" })
              .threads.map((t) => t.subject)
              .sort(),
          ).toEqual(["Letter 3", "Letter 4"]);
          expect(store.threads({ view: "archive" }).threads.map((t) => t.subject)).toContain(
            "Letter 2",
          );
        } finally {
          db.close();
        }
      },
    ),
  60_000,
);

test(
  "explicit roles override root names and ordinary folders keep deleted and junk messages",
  () =>
    runImport(
      {
        Work: {
          flag: "",
          count: 3,
          message: (i) => mail(i + 1),
          metadata: (i) =>
            " FLAGS (" + ["", "$Junk", String.raw`\Deleted`, String.raw`\Draft`][i] + ")",
        },
        "Trash/Old project": box(5),
        Trash: { ...box(6), flag: String.raw`\Trash` },
        "Projects/Kosz": box(7),
        "Clients/Bin": box(8),
        Aika: box(9),
        "Quotes/Sent": box(10),
        Sent: box(11),
        Out: { ...box(12), flag: String.raw`\Sent` },
        Robocze: box(13),
        Bin: box(14),
      },
      async (s, start, dir) => {
        s.refuse = "Trash";
        const job = await start();
        expect(job).toMatchObject({ status: "completed", skipped: 1, imported: 10 });
        expect(job.folders.find((f) => f.name === "Work")).toMatchObject({
          processed: 3,
          skipped: 1,
        });
        expect(job.folders.find((f) => f.name === "Trash")).toMatchObject({
          total: null,
          processed: 0,
        });
        expect(job.skipped_folders.toSorted()).toEqual(["Robocze", "Trash"]);
        const db = openDatabase(dir);
        try {
          const store = new InboxStore(db, dir, createRealClock());
          expect(store.threads({ view: "sent" }).threads.map((t) => t.subject)).toEqual([
            "Letter 12",
          ]);
        } finally {
          db.close();
        }
        expect(await start(["drafts"])).toMatchObject({ imported: 2, skipped: 0 });
      },
    ),
  60_000,
);

test(
  "trash and junk take priority in either flag order",
  () =>
    runImport(
      {
        One: { ...box(2), flag: String.raw`\Flagged \Trash` },
        Two: { ...box(3), flag: String.raw`\Important \Junk` },
        Three: { ...box(4), flag: String.raw`\Trash \Flagged` },
        Four: { ...box(5), flag: String.raw`\Junk \Important` },
        Trash: box(6),
        Junk: box(7),
      },
      async (s, start) => {
        const job = await start();
        expect(job.skipped_folders.toSorted()).toEqual(["Four", "One", "Three", "Two"]);
        expect(s.fetched).toHaveLength(2);
        expect(job.imported).toBe(2);
      },
    ),
  60_000,
);

test(
  "All Mail filters trash and spam in either flag order",
  () =>
    runImport(
      Object.fromEntries(
        [String.raw`\Flagged \All`, String.raw`\All \Flagged`].map((flag, i) => [
          "Mail" + i,
          {
            flag,
            count: 2,
            message: mail,
            metadata: (uid: number) =>
              uid === 1 ? String.raw` X-GM-LABELS (\Trash)` : String.raw` X-GM-LABELS (\Spam)`,
          },
        ]),
      ),
      async (s, start) => {
        s.gmail = true;
        expect(await start()).toMatchObject({ status: "completed", skipped: 4, imported: 0 });
        expect(s.fetched).toEqual([]);
      },
    ),
  60_000,
);
