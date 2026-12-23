import { expect, test } from "bun:test";
import { mail, runImport } from "@/test/inbox/imap-fixture";
for (const [failure, broken, listing] of [
  ["NO [UNAVAILABLE] Message temporarily unavailable", [3], false],
  ["drop", [3, 4], false],
  ["drop", [5, 15], false],
  ["BAD malformed", [3], true],
  ["drop", [3], true],
] as const) {
  test(
    (listing ? "listing " : "source ") +
      failure +
      " at " +
      broken.join(",") +
      " leaves new mail reachable",
    () => {
      const later = { flag: "", count: 2, message: (i: number) => mail(30 + i) };
      const count = broken[0] === 5 ? 20 : 7;
      return runImport(
        { INBOX: { flag: "", count, message: (i) => mail(i + 1) }, Later: later },
        async (s, start) => {
          s.failure = (folder, uid, meta) =>
            folder === "INBOX" && listing === meta && broken.some((n) => uid === n) ? failure : "";
          let imported = 0;
          for (let i = 0; i < 2; i++) {
            const job = await start();
            imported += job.imported;
            if (job.status === "completed") {
              expect(job.failures.map((f) => f.uid)).toEqual([...broken]);
              break;
            }
          }
          expect(imported).toBe(count + 2 - broken.length);
          later.count++;
          s.fetched.length = 0;
          expect((await start()).imported).toBe(1);
          expect(s.fetched[0]).toBe(3);
        },
      );
    },
    60_000,
  );
}

test(
  "failed UIDs rotate across folders and jobs after a throttle stop",
  () =>
    runImport(
      {
        INBOX: { flag: "", count: 2, message: (i) => mail(i + 1) },
        Later: { flag: "", count: 3, message: (i) => mail(i + 3) },
      },
      async (s, start) => {
        const attempts: Array<string> = [];
        s.failure = (folder, uid, listing) => {
          if (listing) {
            return "";
          }
          attempts.push(folder + uid);
          return folder === "INBOX" || uid < 3 ? "NO refused" : "";
        };
        const first = await start();
        expect(first.failures.map((f) => f.folder + f.uid)).toEqual(["INBOX1", "INBOX2", "Later1"]);
        expect(first.folders[0]?.error).toBeUndefined();
        expect(first.error).toContain("across folders");
        attempts.length = 0;
        s.failure = (folder, uid, listing) => {
          if (listing) {
            return "";
          }
          attempts.push(folder + uid);
          return folder === "INBOX" ? "NO refused" : "";
        };
        const third = await start();
        expect(third.imported).toBe(3);
        expect(third.failures.map((f) => f.reason)).toEqual([
          "Source download failed",
          "Source download failed",
        ]);
        expect(attempts).toEqual(["Later2", "Later3", "INBOX1", "INBOX1", "INBOX2", "Later1"]);
        attempts.length = 0;
        expect((await start()).imported).toBe(0);
        expect(attempts).toEqual(["INBOX1", "INBOX1", "INBOX2"]);
      },
    ),
  60_000,
);

test("job history reports mail left for the next run after a reconnect", async () => {
  const inbox = { flag: "", count: 1, message: (i: number) => mail(i + 1) };
  await runImport({ INBOX: inbox }, async (s, start) => {
    s.failure = (_folder, _uid, listing) => {
      if (!listing && inbox.count === 1) {
        inbox.count++;
        return "drop";
      }
      return "";
    };
    expect(await start()).toMatchObject({
      status: "completed",
      imported: 1,
      notice: expect.stringContaining("next import"),
      folders: [{ name: "INBOX", processed: 1, total: 1 }],
    });
    const next = await start();
    expect(next.notice).toBeUndefined();
    expect(next.imported).toBe(1);
    expect(next.duplicates).toBe(1);
  });
}, 60_000);
