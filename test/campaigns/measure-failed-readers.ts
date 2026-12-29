// B193c: before/after benchmark of counting and paging failed and unknown campaign deliveries
// across 1,000,000 rows in campaign_deliveries (docs/perf/B193c-failed-readers.md).
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { productionMigrations, runMigrations } from "@/db/migrations";
import { createCampaignStore } from "@/campaigns/store";
import { createSubscriberStore, noSubscriberEffects } from "@/subscribers/store";
import { createListReferences } from "@/lists/references";

const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "iglo-b193c-1m-"));

function stats(samples: Array<number>) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    min: Number(sorted[0]!.toFixed(3)),
    median: Number(sorted[Math.floor(sorted.length / 2)]!.toFixed(3)),
    p95: Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!.toFixed(3)),
    max: Number(sorted.at(-1)!.toFixed(3)),
  };
}

function measure(fn: () => void, iterations = 25) {
  fn();
  fn();
  const times: Array<number> = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  return stats(times);
}

try {
  const clock = createRealClock();
  let db = openDatabase(dir);
  runMigrations(
    db,
    dir,
    clock,
    productionMigrations.filter((m) => m.version <= 44),
  );

  const now = "2026-12-29T12:00:00.000Z";
  db.run(
    "INSERT INTO lists (uuid, name, type, optin, created_at, updated_at) VALUES (?, 'Big List', 'public', 'single', ?, ?)",
    [crypto.randomUUID(), now, now],
  );
  db.run(
    `INSERT INTO campaigns (uuid, type, name, subject, from_email, body, content_type, messenger, status, to_send, sent, created_at, updated_at, started_at)
     VALUES (?, 'regular', 'Million Campaign', 'Big Subject', 'sender@example.test', 'Hi', 'plain', 'email', 'finished', 1000000, 995000, ?, ?, ?)`,
    [crypto.randomUUID(), now, now, now],
  );
  db.run("INSERT INTO campaign_lists (campaign_id, list_id, list_name) VALUES (1, 1, 'Big List')");
  for (let i = 2; i <= 20; i++) {
    db.run(
      `INSERT INTO campaigns (uuid, type, name, subject, from_email, body, content_type, messenger, status, to_send, sent, created_at, updated_at)
       VALUES (?, 'regular', ?, 'Subject', 'sender@example.test', 'Hi', 'plain', 'email', 'finished', 100, 100, ?, ?)`,
      [crypto.randomUUID(), `Campaign ${i}`, now, now],
    );
    db.run(
      "INSERT INTO campaign_lists (campaign_id, list_id, list_name) VALUES (?, 1, 'Big List')",
      [i],
    );
  }

  console.log("Seeding 1,000,000 subscribers and 1,000,000 campaign_deliveries...");
  const tSeed = performance.now();
  db.run("PRAGMA synchronous = OFF;");
  const insSub = db.prepare(
    "INSERT INTO subscribers (uuid, email, name, status, attribs, created_at, updated_at) VALUES (?, ?, ?, 'enabled', '{}', ?, ?)",
  );
  const insDel = db.prepare(
    "INSERT INTO campaign_deliveries (campaign_id, subscriber_id, status, at, reason) VALUES (1, ?, ?, ?, ?)",
  );
  const TOTAL = 1_000_000;
  const BATCH = 50_000;
  const insertBatch = db.transaction((start: number, end: number) => {
    for (let id = start; id <= end; id++) {
      let status = "sent";
      let reason: string | null = null;
      if (id % 500 === 0) {
        status = "failed";
        reason = id % 1000 === 0 ? "connection_wait_timeout" : "not_accepted";
      } else if (id % 667 === 1) {
        status = "unknown";
      } else if (id % 667 === 2) {
        status = "skipped";
        reason = "unsubscribed";
      }
      insSub.run(
        `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
        `u${id}@example.test`,
        `User ${id}`,
        now,
        now,
      );
      insDel.run(id, status, now, reason);
    }
  });
  for (let start = 1; start <= TOTAL; start += BATCH) {
    insertBatch(start, Math.min(TOTAL, start + BATCH - 1));
  }
  insSub.finalize();
  insDel.finalize();
  db.run("PRAGMA synchronous = NORMAL;");
  db.run("PRAGMA wal_checkpoint(TRUNCATE);");
  const sizeBefore = statSync(join(dir, "iglo-email.db")).size;
  console.log(
    `Seeded 1,000,000 rows in ${((performance.now() - tSeed) / 1000).toFixed(2)}s, DB size: ${(sizeBefore / 1024 / 1024).toFixed(1)} MiB`,
  );

  const counts = db
    .query<{ status: string; c: number }, []>(
      "SELECT status, COUNT(*) AS c FROM campaign_deliveries WHERE campaign_id = 1 GROUP BY status ORDER BY status",
    )
    .all();
  console.log("Delivery distribution:", counts);

  const refs = {
    templateExists: () => true,
    defaultTemplate: () => null,
    listName: () => "Big List",
    mediaFilename: () => null,
  };

  const runSuite = (label: string) => {
    const lists = createListReferences(db);
    const subs = createSubscriberStore(db, clock, lists, noSubscriberEffects);
    const store = createCampaignStore(db, clock, refs);
    try {
      const plan = (sql: string) =>
        db
          .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
          .all()
          .map((row) => row.detail)
          .join(" | ");
      const planCountFailed = plan(
        "SELECT COUNT(*) FROM campaign_deliveries WHERE campaign_id = 1 AND status = 'failed'",
      );
      const planPageFailed = plan(
        "SELECT subscriber_id, reason, at FROM campaign_deliveries WHERE campaign_id = 1 AND status = 'failed' ORDER BY subscriber_id LIMIT 20 OFFSET 980",
      );
      const planCountUnknown = plan(
        "SELECT COUNT(*) FROM campaign_deliveries WHERE campaign_id = 1 AND status = 'unknown'",
      );
      const planPageUnknown = plan(
        "SELECT subscriber_id, reason, at FROM campaign_deliveries WHERE campaign_id = 1 AND status = 'unknown' ORDER BY subscriber_id LIMIT 20 OFFSET 980",
      );

      const tCampaignById = measure(() => {
        store.get(1n);
      });
      const tCampaignList = measure(() => {
        store.query(
          { query: "", statuses: [], tags: [], type: "" },
          { all: true, ids: [] },
          "created_at",
          "desc",
          0,
          20,
        );
      });
      const tFailedP1 = measure(() => {
        const res = store.outcomeDeliveries(1n, "failed", 1, 20);
        subs.readable(
          res.rows.map((r) => r.subscriber_id),
          { all: true, ids: [] },
        );
      });
      const tFailedP50 = measure(() => {
        const res = store.outcomeDeliveries(1n, "failed", 50, 20);
        subs.readable(
          res.rows.map((r) => r.subscriber_id),
          { all: true, ids: [] },
        );
      });
      const tUnknownP1 = measure(() => {
        const res = store.outcomeDeliveries(1n, "unknown", 1, 20);
        subs.readable(
          res.rows.map((r) => r.subscriber_id),
          { all: true, ids: [] },
        );
      });
      const tUnknownP50 = measure(() => {
        const res = store.outcomeDeliveries(1n, "unknown", 50, 20);
        subs.readable(
          res.rows.map((r) => r.subscriber_id),
          { all: true, ids: [] },
        );
      });

      console.log(`\n=== ${label} ===`);
      console.log("EXPLAIN failed count:", planCountFailed);
      console.log("EXPLAIN failed page:", planPageFailed);
      console.log("EXPLAIN unknown count:", planCountUnknown);
      console.log("EXPLAIN unknown page:", planPageUnknown);
      console.log("campaign-by-id (ms):", JSON.stringify(tCampaignById));
      console.log("campaign-list-20 (ms):", JSON.stringify(tCampaignList));
      console.log("failed page 1 + emails (ms):", JSON.stringify(tFailedP1));
      console.log("failed page 50 + emails (ms):", JSON.stringify(tFailedP50));
      console.log("unknown page 1 + emails (ms):", JSON.stringify(tUnknownP1));
      console.log("unknown page 50 + emails (ms):", JSON.stringify(tUnknownP50));
    } finally {
      store.close();
      subs.close();
      lists.close();
    }
  };

  runSuite("BEFORE (schema 44, no failed/unknown partial indexes)");

  db.close(true);
  db = openDatabase(dir);
  const tMigrate = performance.now();
  runMigrations(db, dir, clock, productionMigrations);
  const migrateMs = performance.now() - tMigrate;
  db.run("PRAGMA wal_checkpoint(TRUNCATE);");
  const sizeAfter = statSync(join(dir, "iglo-email.db")).size;
  console.log(
    `\nMigration 45 on 1,000,000 deliveries took ${migrateMs.toFixed(1)} ms (with pre-migration snapshot). DB size after: ${(sizeAfter / 1024 / 1024).toFixed(1)} MiB (delta ${((sizeAfter - sizeBefore) / 1024).toFixed(1)} KiB)`,
  );

  db.run("DROP INDEX idx_campaign_deliveries_failed; DROP INDEX idx_campaign_deliveries_unknown;");
  const tIdx = performance.now();
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_campaign_deliveries_failed ON campaign_deliveries(campaign_id, subscriber_id, reason, at) WHERE status = 'failed';",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_campaign_deliveries_unknown ON campaign_deliveries(campaign_id, subscriber_id, reason, at) WHERE status = 'unknown';",
  );
  console.log(
    `Pure CREATE INDEX (both partial indexes) on 1,000,000 rows: ${(performance.now() - tIdx).toFixed(1)} ms`,
  );

  runSuite(
    "AFTER (schema 45, with idx_campaign_deliveries_failed & idx_campaign_deliveries_unknown)",
  );

  db.close(true);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
