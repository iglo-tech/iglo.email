import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { productionMigrations, runMigrations } from "@/db/migrations";
import { InboxStore } from "@/inbox/store";
import type { Progress } from "@/inbox/imap-import";
import { importImap, ImportDownloads } from "@/inbox/imap-import";
import { LAST_RESORT_MS, whileProgress } from "@/test/progress";
import { TestClock } from "@/test/server/fixture";
import { certificate, imapServer } from "@/test/inbox/imap-server";

/** Import runs begun and messages delivered: what moves while the test works. */
let steps = 0;

async function everyRecoveredMessage() {
  const root = mkdtempSync(join(tmpdir(), "imap-order-"));
  const ca = certificate(root).cert;
  const db = openDatabase(root);
  const time = new TestClock();
  const clock = {
    now: () => time.now(),
    sleep: (ms: number, signal?: AbortSignal) =>
      ms === 30_000 ? time.sleep(ms, signal) : Promise.resolve(),
  };
  runMigrations(db, root, clock, productionMigrations);
  const store = new InboxStore(db, root, clock);
  const folders = ["INBOX", "Broken", "Later", "Temporary", "Listing", "Work"];
  const count = 4;
  const boxes = Object.fromEntries(
    folders.map((name) => [
      name,
      { flag: "", count, message: (uid: number) => Buffer.from(name + uid) },
    ]),
  );
  const server = await imapServer(root, boxes);
  const downloads = new ImportDownloads();
  async function attempt(mailbox: string, delivered: Set<string>) {
    let latest: Progress | undefined;
    steps++;
    const error = await importImap(
      {
        mailbox,
        host: "127.0.0.1",
        username: "test",
        password: "fixture-secret",
        port: server.port,
      },
      {
        db,
        ca,
        clock,
        downloads,
        signal: new AbortController().signal,
        blockPrivate: () => false,
        save(state) {
          latest = state;
        },
        async deliver(raw) {
          const id = "text" in raw ? await raw.text() : Buffer.from(raw).toString();
          expect(delivered.has(id)).toBe(false);
          delivered.add(id);
          steps++;
          return { duplicate: false, message: id, thread: id, push: null };
        },
      },
    );
    if (!latest) {
      throw new Error("Missing progress");
    }
    return { latest, error };
  }
  try {
    const sparse = store.saveMailbox({ address: "sparse@example.com" }).uuid;
    const copiesBefore = new Set<string>();
    boxes.INBOX!.count = 1100;
    server.state.searchLimit = 1000;
    expect((await attempt(sparse, copiesBefore)).error).toBe("");
    expect(copiesBefore.has("INBOX1100")).toBe(true);
    server.state.searchLimit = 0;
    server.state.openFailure = (name) => {
      server.state.offset = name === "INBOX" ? 5000 : 0;
      server.state.uidNext = name === "INBOX" ? 6101 : 0;
      return "";
    };
    server.state.closeCommand = (n) => n > 7;
    const sparseRun = await attempt(sparse, copiesBefore);
    expect(sparseRun.latest.imported).toBe(1100);
    expect(copiesBefore.has("INBOX6100")).toBe(true);
    server.state.closeCommand = () => false;
    server.state.openFailure = () => "";
    boxes.INBOX!.count = count;
    for (const limit of [6, 7, 8, 9, 21, 0]) {
      const mailbox = store.saveMailbox({ address: "limit" + limit + "@example.com" }).uuid;
      const delivered = new Set<string>();
      boxes.INBOX!.count = 1100;
      const baseline = await attempt(mailbox, delivered);
      expect(baseline.error).toBe("");
      const initial = delivered.size;
      boxes.INBOX!.count += 48;
      let seed = 158;
      server.state.closeCommand = (n) => {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
        return limit ? n > limit : seed % 20 === 0;
      };
      for (let run = 0; run < 5 && delivered.size < initial + 48; run++) {
        const before = delivered.size;
        const result = await attempt(mailbox, delivered);
        expect(
          delivered.size - before,
          JSON.stringify({ limit, run, error: result.error, folders: result.latest.folders }),
        ).toBeGreaterThan(0);
      }
      expect(delivered.size).toBe(initial + 48);
      server.state.closeCommand = () => false;
      boxes.INBOX!.count = count;
    }
    for (const rolling of [true, false]) {
      for (const reportNext of [true, false]) {
        const mailbox = store.saveMailbox({
          address: "arrivals" + Number(rolling) + Number(reportNext) + "@example.com",
        }).uuid;
        const delivered = new Set<string>();
        const box = boxes.INBOX!;
        box.count = 2;
        let newest = 2;
        server.state.openFailure = (name) => {
          server.state.offset = name === "INBOX" ? newest - box.count : 0;
          server.state.uidNext = name === "INBOX" && reportNext ? newest + 1 : 0;
          return "";
        };
        server.state.failure = (folder, uid, listing) => {
          if (folder === "INBOX" && !listing && uid === newest && newest < 8) {
            newest++;
            if (!rolling) {
              box.count++;
            }
            return "drop";
          }
          return "";
        };
        server.state.fetched.length = 0;
        const first = await attempt(mailbox, delivered);
        expect(first.error).toBe("");
        expect(first.latest.notice).toContain("next import");
        expect(newest).toBe(3);
        expect(first.latest.folders[0]).toMatchObject({ total: 2, processed: 2 });
        expect(delivered.has("Work4")).toBe(true);
        expect(delivered.has("INBOX3")).toBe(false);
        expect(server.state.fetched.slice(0, 3)).toEqual([1, 2, 2]);
        server.state.failure = () => "";
        const second = await attempt(mailbox, delivered);
        expect(second.error).toBe("");
        expect(second.latest.notice).toBeUndefined();
        expect(second.latest.imported).toBe(1);
        expect(delivered.has("INBOX3")).toBe(true);
        server.state.openFailure = () => "";
        box.count = count;
      }
    }
    for (const [mode, initial] of [
      ["NO ranges refused", count],
      ["drop", 1200],
    ] as const) {
      const mailbox = store.saveMailbox({ address: "ranges" + initial + "@example.com" }).uuid;
      const delivered = new Set<string>();
      boxes.INBOX!.count = initial;
      expect((await attempt(mailbox, delivered)).error).toBe("");
      server.state.fetched.length = 0;
      server.state.rangeFailure = mode;
      boxes.Work!.count++;
      if (initial > count) {
        boxes.INBOX!.count = 1300;
      }
      expect((await attempt(mailbox, delivered)).error).toBe("");
      expect(delivered.has("Work5")).toBe(true);
      expect(server.state.fetched).toHaveLength(initial === count ? 1 : 101);
      if (initial > count) {
        expect(delivered.has("INBOX1300")).toBe(true);
      }
      boxes.INBOX!.count = count;
      boxes.Work!.count = count;
      server.state.rangeFailure = "";
    }
    const interrupted = store.saveMailbox({ address: "interrupted@example.com" }).uuid;
    const copies = new Set<string>();
    server.state.failure = (_folder, uid, listing) => {
      if (!listing && uid === 2) {
        server.state.loginLimit = "[LIMIT] unavailable";
        return "drop";
      }
      return "";
    };
    const stopped = await attempt(interrupted, copies);
    expect(stopped.latest.folders[0]).toMatchObject({
      name: "INBOX",
      error: expect.stringContaining("reconnect"),
    });
    server.state.loginLimit = "";
    server.state.failure = () => "";
    server.state.examined.length = 0;
    expect((await attempt(interrupted, copies)).error).toBe("");
    expect(server.state.examined[0]).not.toBe("INBOX");
    expect(copies.size).toBe(folders.length * count);
    for (const seed of [17, 103, 278]) {
      let random = seed;
      const pick = (n: number) => {
        random = (Math.imul(random, 1_664_525) + 1_013_904_223) >>> 0;
        return random % n;
      };
      const mailbox = store.saveMailbox({ address: "team" + seed + "@example.com" }).uuid;
      const delivered = new Set<string>();
      const named = new Set<string>();
      const asked = new Set<string>();
      const all = folders
        .filter((name) => name !== "Broken" && name !== "Listing")
        .flatMap((name) => Array.from({ length: count }, (_, i) => name + (i + 1)));
      const faults = new Map(
        all.map((id) => [
          id,
          { kind: ["NO refused", "drop", "stall"][pick(3)]!, lifetime: pick(3) },
        ]),
      );
      let recovered = false;
      function fail(kind: string) {
        if (kind === "stall") {
          time.advance(30_000);
          // EXAMINE can follow a LIST response in the same sampling interval.
          queueMicrotask(() => time.advance(30_000));
        }
        return kind;
      }
      server.state.dropListing = "Listing";
      server.state.openFailure = (name) =>
        name === "Broken" ? "drop" : name === "Temporary" && !recovered ? fail("stall") : "";
      server.state.failure = (folder, uid, listing) => {
        if (listing) {
          return "";
        }
        const id = folder + uid;
        asked.add(id);
        const fault = faults.get(id)!;
        return fault.lifetime === 2 || (!recovered && fault.lifetime === 1) ? fail(fault.kind) : "";
      };
      async function run() {
        const { latest } = await attempt(mailbox, delivered);
        for (const f of latest.failures) {
          named.add(f.folder + f.uid);
        }
        for (const f of latest.folders) {
          if (f.error) {
            named.add(f.name);
          }
        }
      }
      for (let i = 0; i < 5; i++) {
        await run();
      }
      recovered = true;
      asked.clear();
      named.clear();
      const pending = all.filter((id) => !delivered.has(id));
      const permanent = all.filter((id) => faults.get(id)?.lifetime === 2);
      for (let i = 0; i <= pending.length + folders.length; i++) {
        await run();
        if (
          asked.size === pending.length &&
          named.has("Broken") &&
          named.has("Listing") &&
          permanent.every((id) => named.has(id))
        ) {
          break;
        }
      }
      expect([...asked].sort()).toEqual(pending.sort());
      expect([...delivered].sort()).toEqual(all.filter((id) => !permanent.includes(id)).sort());
      expect([...named].sort()).toEqual([...permanent, "Broken", "Listing"].sort());
    }
  } finally {
    server.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test(
  "repeated runs cover every recovered message and name permanent failures",
  () => whileProgress(everyRecoveredMessage(), { label: "the imports", progress: () => steps }),
  LAST_RESORT_MS,
);
