import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { productionMigrations, runMigrations } from "@/db/migrations";
import { InboxStore } from "@/inbox/store";
import type { Progress } from "@/inbox/imap-import";
import { importImap, ImportDownloads } from "@/inbox/imap-import";
import { TestClock } from "@/test/server/fixture";
import { certificate, imapServer } from "@/test/inbox/imap-server";

test("repeated runs cover every recovered message and name permanent failures", async () => {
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
  const server = await imapServer(
    root,
    Object.fromEntries(
      folders.map((name) => [
        name,
        { flag: "", count, message: (uid: number) => Buffer.from(name + uid) },
      ]),
    ),
  );
  const downloads = new ImportDownloads();
  try {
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
        let latest: Progress | undefined;
        await importImap(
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
              return { duplicate: false, message: id, thread: id, push: null };
            },
          },
        );
        if (!latest) {
          throw new Error("Missing progress");
        }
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
}, 60_000);
