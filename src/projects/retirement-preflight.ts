// Fixed offline snapshot contracts. Never migrate, seed, or replay a WAL while inspecting them.
import { constants, Database } from "bun:sqlite";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { productionMigrations } from "@/db/migrations";
import { PROJECT_DATABASE, PROJECTS, projectDirectory, usesOldLayout } from "@/projects/layout";
import { holdRecord, sendingHeld } from "@/settings/hold";
import type { StoredSetting } from "@/settings/migrated";
import { SLUG_PATTERN } from "@/projects/registry";

function inspect<T>(path: string, read: (db: Database, version: number) => T): T {
  const db = new Database(
    pathToFileURL(path).href + "?immutable=1",
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  );
  try {
    const version = db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()?.user_version;
    if (
      !version ||
      db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check !==
        "ok" ||
      db.query("PRAGMA foreign_key_check").get()
    ) {
      throw new Error("Unverified retirement database");
    }
    return read(db, version);
  } finally {
    db.close(true);
  }
}

function hasInboxData(db: Database) {
  return !!db
    .query(
      "SELECT 1 FROM inbox_mailboxes UNION ALL SELECT 1 FROM inbox_address_changes UNION ALL SELECT 1 FROM inbox_state WHERE sends_mail<>0 LIMIT 1",
    )
    .get();
}

export function instanceInventory(path: string) {
  return inspect(path, (db, version) => {
    if (![7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18].includes(version)) {
      throw new Error("Unsupported instance schema");
    }
    if (
      version >= 8 &&
      db
        .query(
          "SELECT 1 FROM domain_projects p JOIN domain_mappings m ON m.project_id=p.id WHERE p.slug='main'",
        )
        .get()
    ) {
      throw new Error("Primary still participates in domain routing");
    }
    if (version >= 9) {
      db.query(
        "SELECT 1 FROM inbox_messages m JOIN inbox_message_state s ON m.id=s.message_id LIMIT 1",
      ).get();
    }
    if (version >= 10) {
      db.query(
        "SELECT 1 FROM dmarc_reports r JOIN dmarc_receipts c ON c.digest=r.receipt_digest LIMIT 1",
      ).get();
    }
    if (version >= 12) {
      db.query("SELECT 1 FROM inbox_filter_hits LIMIT 1").get();
    }
    if (version >= 13) {
      db.query("SELECT 1 FROM inbox_sender_blocks LIMIT 1").get();
      db.query("SELECT 1 FROM inbox_sender_block_hits LIMIT 1").get();
    }
    if (version >= 15) {
      db.query("SELECT trusted_manual,trusted_derived FROM inbox_contacts LIMIT 1").get();
    }
    if (version >= 16) {
      db.query("SELECT 1 FROM inbox_filter_volume LIMIT 1").get();
    }
    if (version >= 17) {
      db.query("SELECT 1 FROM inbox_spam_samples LIMIT 1").get();
    }
    const admin = db.query("SELECT * FROM admin_account WHERE id=1 AND password<>''").get();
    if (!admin) {
      throw new Error("Missing instance administrator");
    }
    const projects = db
      .query<{ slug: string; is_primary: number }, []>("SELECT * FROM projects ORDER BY slug")
      .all();
    const hosts = db
      .query<{ hostname: string; project: string; kind: string }, []>(
        "SELECT * FROM hostnames ORDER BY hostname",
      )
      .all();
    if (
      projects.some(
        (p) =>
          !SLUG_PATTERN.test(p.slug) ||
          p.is_primary !== Number(p.slug === "main") ||
          hosts.filter((h) => h.project === p.slug && h.kind === "main").length !== 1,
      )
    ) {
      throw new Error("Unexpected primary or host registry");
    }
    const settings = db
      .query<StoredSetting, []>("SELECT * FROM settings WHERE key!='restore.hold' ORDER BY key")
      .all();
    const pending =
      !!db.query("SELECT 1 FROM push_outbox WHERE project='main'").get() ||
      !!db
        .query(
          "SELECT 1 FROM inbox_intake WHERE state NOT IN ('done','kept') OR repair='queued' OR lease_until IS NOT NULL",
        )
        .get();
    return {
      admin,
      projects,
      hosts,
      settings,
      hold: holdRecord(db),
      sharedInbox: version >= 9 && hasInboxData(db),
      pending,
      version,
      several: !!db.query("SELECT 1 FROM several_projects").get(),
    };
  });
}

const dependencies = {
  users: "users WHERE status='enabled' AND (admin_copy=0 OR type='api')",
  sessions: "sessions",
  webhooks: "webhooks WHERE enabled=1",
  deliveries: "webhook_deliveries WHERE status='queued'",
  sources:
    "settings WHERE key IN ('source.connector','source.url','source.password','source.identity') AND json_extract(value,'$') IS NOT ''",
  retries: "source_stream_retries WHERE terminal=0",
  sends: "sends WHERE status IN ('queued','sending','unknown')",
  campaigns: "campaigns WHERE status IN ('scheduled','running','paused')",
  sequences: "sequences WHERE status IN ('active','paused')",
  enrollments: "enrollments WHERE status='active'",
  sending: "inbox_messages WHERE status='sending'",
  imports: "inbox_import_jobs WHERE status='running'",
  imap: "inbox_imap_retry WHERE skipped=0",
};

export function projectBlockers(
  root: string,
  inventory: ReturnType<typeof instanceInventory>,
  main: string,
) {
  const slugs = inventory.projects.map((p) => p.slug);
  const names = readdirSync(join(root, PROJECTS)).sort();
  if (
    usesOldLayout(root) ||
    !slugs.includes("main") ||
    JSON.stringify(names) !==
      JSON.stringify(
        slugs.filter((slug) => slug !== "main" || main === projectDirectory(root, "main")),
      )
  ) {
    throw new Error("Incomplete or unexpected generation layout");
  }
  let requiresSharedInbox = false;
  const blockers: Array<string> = inventory.pending ? ["instance work"] : [];
  for (const slug of slugs) {
    const path = join(slug === "main" ? main : projectDirectory(root, slug), PROJECT_DATABASE);
    inspect(path, (db, version) => {
      if (version < 43 || version > productionMigrations.length) {
        throw new Error("Unsupported project schema");
      }
      if (version >= 44) {
        db.query("SELECT 1 FROM dmarc_reports LIMIT 1").get();
      }
      if (version >= 45) {
        db.query("SELECT 1 FROM send_waits LIMIT 1").get();
        db.query("SELECT 1 FROM campaign_wait_queue LIMIT 1").get();
      }
      if (version >= 46) {
        db.query("SELECT 1 FROM inbox_filter_hits LIMIT 1").get();
      }
      if (version >= 47) {
        db.query("SELECT trusted_manual,trusted_derived FROM inbox_contacts LIMIT 1").get();
      }
      if (version >= 48) {
        db.query("SELECT 1 FROM inbox_filter_volume LIMIT 1").get();
      }
      if (version >= 49) {
        db.query("SELECT 1 FROM inbox_spam_samples LIMIT 1").get();
      }
      if (slug === "main") {
        if (sendingHeld(db)) {
          blockers.push("project hold");
        }
        requiresSharedInbox = hasInboxData(db);
        for (const [name, condition] of Object.entries(dependencies)) {
          if (db.query("SELECT 1 FROM " + condition + " LIMIT 1").get()) {
            blockers.push(name);
          }
        }
      }
    });
  }
  return { blockers, requiresSharedInbox };
}
