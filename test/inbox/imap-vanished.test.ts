import { expect, test } from "bun:test";
import { mail, runImport } from "@/test/inbox/imap-fixture";

for (const replacement of [false, true]) {
  test(
    "discarding a draft between passes never creates a duplicate, replacement " + replacement,
    async () => {
      const inbox = {
        flag: "",
        count: 1,
        message: (uid: number) => mail(uid + 1),
        metadata: (i: number) => (i === 1 ? String.raw` FLAGS (\Draft)` : ""),
      };
      await runImport({ INBOX: inbox }, async (s, start) => {
        s.uidNext = 2;
        expect((await start()).skipped).toBe(1);
        inbox.count = 2;
        s.uidNext = 3;
        s.openFailure = () => {
          if (s.fetched.includes(2)) {
            inbox.count = replacement ? 2 : 1;
            s.uidNext = replacement ? 4 : 3;
            s.offset = 1;
          }
          return "";
        };
        expect(await start()).toMatchObject({
          status: "completed",
          imported: 1,
          duplicates: 0,
          failed: 0,
          folders: [{ processed: 1, total: 1 }],
        });
        expect(s.fetched).toEqual([2]);
        expect(await start()).toMatchObject({
          imported: Number(replacement),
          duplicates: 1,
          failed: 0,
          skipped: 0,
        });
      });
    },
    60_000,
  );
}

for (const remaining of [0, 1]) {
  test(
    "SEARCH refused, deleted drafts with " + remaining + " remaining",
    async () => {
      const inbox = {
        flag: "",
        count: 3,
        message: (uid: number) => mail(uid + 1),
        metadata: () => String.raw` FLAGS (\Draft)`,
      };
      await runImport({ INBOX: inbox }, async (s, start) => {
        s.uidNext = 4;
        s.generic = true;
        expect((await start()).skipped).toBe(3);
        inbox.count = remaining;
        s.offset = 3 - remaining;
        expect(await start(["drafts"])).toMatchObject({
          status: "completed",
          imported: remaining,
          duplicates: 0,
          failed: 0,
          folders: [{ processed: remaining, total: remaining }],
        });
        expect(await start()).toMatchObject({
          status: "completed",
          duplicates: remaining,
          failed: 0,
          skipped: 0,
        });
        expect(s.fetched).toEqual(remaining ? [3] : []);
      });
    },
    60_000,
  );
}

test("a missing FETCH row with SEARCH refused stays retryable when absence cannot be verified", async () => {
  const inbox = {
    flag: "",
    count: 1,
    message: () => mail(2),
    metadata: () => String.raw` FLAGS (\Draft)`,
  };
  await runImport({ INBOX: inbox }, async (s, start) => {
    s.uidNext = 2;
    expect((await start()).skipped).toBe(1);
    s.generic = true;
    s.omitAlways = 1;
    expect(await start(["drafts"])).toMatchObject({ failed: 1, imported: 0, duplicates: 0 });
    s.omitAlways = 0;
    expect(await start(["drafts"])).toMatchObject({ failed: 0, imported: 1 });
  });
}, 60_000);

test("a draft deleted before opening leaves a previously imported message counted", async () => {
  const inbox = {
    flag: "",
    count: 2,
    message: (uid: number) => mail(uid + 1),
    metadata: (i: number) => (i === 1 ? String.raw` FLAGS (\Draft)` : ""),
  };
  await runImport({ INBOX: inbox }, async (s, start) => {
    s.uidNext = 3;
    expect(await start()).toMatchObject({ skipped: 1, imported: 1 });
    s.offset = 1;
    inbox.count = 1;
    expect(await start()).toMatchObject({
      failed: 0,
      imported: 0,
      duplicates: 1,
      folders: [{ processed: 1, total: 1 }],
    });
  });
}, 60_000);
