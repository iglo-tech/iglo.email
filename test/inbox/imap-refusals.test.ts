import { expect, test } from "bun:test";
import { mail, box, runImport } from "@/test/inbox/imap-fixture";
import { openDatabase } from "@/db/connection";
import { InboxStore } from "@/inbox/store";
import { createRealClock } from "@/clock";
test(
  "login connection limits and repeated refusals ask for a later retry",
  () =>
    runImport({ INBOX: { flag: "", count: 10, message: mail } }, async (s, start) => {
      s.loginLimit = "[ALERT] Account exceeded bandwidth limits";
      expect(await start()).toMatchObject({
        status: "failed",
        error: expect.stringContaining("temporarily unavailable"),
      });
      s.loginLimit = "";
      s.generic = true;
      s.limit = 1;
      expect(await start()).toMatchObject({
        status: "failed",
        error: expect.stringContaining("consecutive read failures"),
      });
      expect(s.fetched).toEqual([1, 1, 2]);
    }),
  60_000,
);
test(
  "refused listing and adjacent message refusals leave later UIDs and folders reachable",
  () =>
    runImport(
      { INBOX: { flag: "", count: 9, message: (i) => mail(i + 1) }, Later: box(11) },
      async (s, start) => {
        s.brokenListing = 3;
        s.refused = [4, 5, 6, 7];
        const failed = new Set<number>();
        let imported = 0;
        for (let i = 0; i < 3; i++) {
          const job = await start();
          imported += job.imported;
          for (const failure of job.failures) {
            failed.add(failure.uid);
          }
        }
        expect(imported).toBe(5);
        expect([...failed]).toEqual([3, 4, 5, 6, 7]);
        expect(s.examined).toContain("Later");
        s.brokenListing = 0;
        s.refused = [];
        s.fetched.length = 0;
        expect(await start()).toMatchObject({ status: "completed", failed: 0, imported: 5 });
        expect(s.fetched).toEqual([5, 6, 7, 3, 4]);
      },
    ),
  60_000,
);
test(
  "All Mail recovers Inbox and Sent roles but never a starred draft or junk",
  () =>
    runImport(
      {
        INBOX: box(2),
        Sent: box(3),
        Trash: box(4),
        "All Mail": {
          flag: "",
          count: 4,
          message: (i) => mail(i + 1),
          metadata: (i) =>
            " X-GM-LABELS (" +
            [
              "",
              String.raw`\Inbox`,
              String.raw`\Sent`,
              String.raw`\Starred \Draft`,
              String.raw`\Spam`,
            ][i] +
            ")",
        },
      },
      async (s, start, dir) => {
        s.gmail = true;
        s.refused = [1];

        expect(await start()).toMatchObject({
          status: "completed",
          failed: 2,
          imported: 2,
          skipped: 2,
        });
        const job = await start();
        expect(job.failed).toBe(2);
        expect(job.imported).toBe(0);
        expect(job.skipped).toBe(2);
        const db = openDatabase(dir);
        try {
          const store = new InboxStore(db, dir, createRealClock());
          expect(store.threads({ view: "inbox" }).threads.map((t) => t.subject)).toContain(
            "Letter 2",
          );
          expect(store.threads({ view: "sent" }).threads.map((t) => t.subject)).toContain(
            "Letter 3",
          );
          expect(store.threads({ view: "trash" }).threads).toHaveLength(0);
        } finally {
          db.close();
        }
      },
    ),
  60_000,
);
for (const bye of [true, false]) {
  test(
    "bounded reconnects when every source disconnects, BYE " + bye,
    () =>
      runImport(
        { INBOX: { flag: "", count: 20, message: (i) => mail(i + 1) } },
        async (s, start) => {
          s.disconnect = 2;
          s.bye = bye;
          const job = await start();
          expect(job).toMatchObject({
            status: "failed",
            imported: 1,
            error: expect.stringContaining("consecutive read failures"),
          });
          expect(job.failures.map((f) => f.uid)).toEqual([2, 3]);
          expect(s.connections).toBeLessThanOrEqual(5);
        },
      ),
    60_000,
  );
}

test(
  "an empty listing cannot report completion",
  () =>
    runImport({}, async (_state, start) => {
      expect(await start()).toMatchObject({
        status: "failed",
        error: "No selectable IMAP folders",
      });
    }),
  60_000,
);
