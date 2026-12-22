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
