// Ordered migration responsibility compared with listmonk's cmd/install.go and cmd/upgrade.go.
import { Database } from "bun:sqlite";
import { linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "@/clock";
import { maskSql } from "@/db/sql";
import { writeTransaction } from "@/db/transaction";
import { placeRestoreHold } from "@/settings/hold";
import initial from "@/migrations/0001_init.sql" with { type: "text" };
import outbox from "@/migrations/0002_outbox.sql" with { type: "text" };
import sendAttempts from "@/migrations/0003_send_attempts.sql" with { type: "text" };
import sequences from "@/migrations/0004_sequences.sql" with { type: "text" };
import schedulerRetry from "@/migrations/0005_scheduler_retry.sql" with { type: "text" };
import campaignLinks from "@/migrations/0006_campaign_links.sql" with { type: "text" };
import campaignRunner from "@/migrations/0007_campaign_runner.sql" with { type: "text" };
import capLookup from "@/migrations/0008_cap_lookup.sql" with { type: "text" };
import sendAnonymization from "@/migrations/0009_send_anonymization.sql" with { type: "text" };
import webhookDeliveries from "@/migrations/0010_webhook_deliveries.sql" with { type: "text" };
import analyticsSummaries from "@/migrations/0011_analytics_summaries.sql" with { type: "text" };
import bounceReceipts from "@/migrations/0012_bounce_receipts.sql" with { type: "text" };
import enrollmentTest from "@/migrations/0013_enrollment_test.sql" with { type: "text" };
import retention from "@/migrations/0014_retention.sql" with { type: "text" };
import rescheduleIndex from "@/migrations/0015_reschedule_index.sql" with { type: "text" };
import blocklistedMemberships from "@/migrations/0016_blocklisted_memberships.sql" with { type: "text" };
import legacyEnrollmentEndings from "@/migrations/0017_legacy_enrollment_endings.sql" with { type: "text" };
import legacyBounceTotp from "@/migrations/0018_legacy_bounce_totp.sql" with { type: "text" };
import dropBounceMailgun from "@/migrations/0019_drop_bounce_mailgun.sql" with { type: "text" };
import stepAggregates from "@/migrations/0020_step_aggregates.sql" with { type: "text" };
import enrollmentWaitOrigin from "@/migrations/0021_enrollment_wait_origin.sql" with { type: "text" };
import testSends from "@/migrations/0022_test_sends.sql" with { type: "text" };
import suppressions from "@/migrations/0023_suppressions.sql" with { type: "text" };
import privateTargetsDefault from "@/migrations/0024_private_targets_default.sql" with { type: "text" };
import campaignDeliveryReason from "@/migrations/0025_campaign_delivery_reason.sql" with { type: "text" };
import webhookRotation from "@/migrations/0026_webhook_rotation.sql" with { type: "text" };
import templateCredit from "@/migrations/0027_remove_template_credit.sql" with { type: "text" };
import sendStatusOrder from "@/migrations/0028_send_status_order.sql" with { type: "text" };
import exitCondition from "@/migrations/0029_exit_condition.sql" with { type: "text" };
import sampleTemplateBrand from "@/migrations/0030_sample_template_brand.sql" with { type: "text" };
import sendNames from "@/migrations/0031_send_names.sql" with { type: "text" };
import adminCopy from "@/migrations/0032_admin_copy.sql" with { type: "text" };
import instanceSettingsOut from "@/migrations/0033_instance_settings_out.sql" with { type: "text" };
import sendsDueKind from "@/migrations/0034_sends_due_kind.sql" with { type: "text" };
import sendsStarted from "@/migrations/0035_sends_started.sql" with { type: "text" };
import sourceStream from "@/migrations/0036_source_stream.sql" with { type: "text" };
import externalSequences from "@/migrations/0037_external_sequences.sql" with { type: "text" };
import streamRetrySource from "@/migrations/0038_source_stream_retry_source.sql" with { type: "text" };
import customJsUnreviewed from "@/migrations/0039_custom_js_unreviewed.sql" with { type: "text" };
import sourceConnector from "@/migrations/0040_source_connector.sql" with { type: "text" };
import sesEvents from "@/migrations/0041_ses_events.sql" with { type: "text" };
import inbox from "@/migrations/0042_inbox.sql" with { type: "text" };
import inboxRoles from "@/migrations/inbox_roles.sql" with { type: "text" };
import instanceInbox from "@/migrations/instance/0009_inbox.sql" with { type: "text" };
import instanceDmarc from "@/migrations/instance/0010_dmarc.sql" with { type: "text" };
import intakeEnvelopeFrom from "@/migrations/instance/0011_intake_envelope_from.sql" with { type: "text" };
import inboxAccess from "@/migrations/instance/inbox_access.sql" with { type: "text" };
import inboxState from "@/migrations/instance/inbox_state.sql" with { type: "text" };
import imap from "@/migrations/0043_imap.sql" with { type: "text" };
import dmarc from "@/migrations/0044_dmarc.sql" with { type: "text" };
import waitForConnection from "@/migrations/0045_wait_for_connection.sql" with { type: "text" };
import filterHits from "@/migrations/0046_filter_hits.sql" with { type: "text" };
import contactTrust from "@/migrations/0047_contact_trust.sql" with { type: "text" };
import filterVolume from "@/migrations/0048_filter_volume.sql" with { type: "text" };
import spamSamples from "@/migrations/0049_spam_samples.sql" with { type: "text" };
import instanceFilterHits from "@/migrations/instance/0012_filter_hits.sql" with { type: "text" };
import instanceContactTrust from "@/migrations/instance/0015_contact_trust.sql" with { type: "text" };
import instanceFilterVolume from "@/migrations/instance/0016_filter_volume.sql" with { type: "text" };
import instanceSpamSamples from "@/migrations/instance/0017_spam_samples.sql" with { type: "text" };
import brandDomains from "@/migrations/instance/0018_brand_domains.sql" with { type: "text" };
import senderBlocks from "@/migrations/instance/0013_sender_blocks.sql" with { type: "text" };
import senderMutes from "@/migrations/instance/0014_sender_mutes.sql" with { type: "text" };
import intake from "@/migrations/instance/0007_inbox.sql" with { type: "text" };
import domains from "@/migrations/instance/0008_domain_mappings.sql" with { type: "text" };
import instanceRegistry from "@/migrations/instance/0001_registry.sql" with { type: "text" };
import adminAccount from "@/migrations/instance/0002_admin_account.sql" with { type: "text" };
import instanceSettings from "@/migrations/instance/0003_settings.sql" with { type: "text" };
import severalProjects from "@/migrations/instance/0004_several_projects.sql" with { type: "text" };
import sourcesEnabled from "@/migrations/instance/0005_sources_enabled.sql" with { type: "text" };
import addressValidation from "@/migrations/instance/0006_address_validation.sql" with { type: "text" };

export interface Migration {
  readonly version: number;
  readonly sql: string;
}

// Migrations are embedded in the executable; there is no runtime directory discovery.
export const productionMigrations: ReadonlyArray<Migration> = [
  { version: 1, sql: initial },
  { version: 2, sql: outbox },
  { version: 3, sql: sendAttempts },
  { version: 4, sql: sequences },
  { version: 5, sql: schedulerRetry },
  { version: 6, sql: campaignLinks },
  { version: 7, sql: campaignRunner },
  { version: 8, sql: capLookup },
  { version: 9, sql: sendAnonymization },
  { version: 10, sql: webhookDeliveries },
  { version: 11, sql: analyticsSummaries },
  { version: 12, sql: bounceReceipts },
  { version: 13, sql: enrollmentTest },
  { version: 14, sql: retention },
  { version: 15, sql: rescheduleIndex },
  { version: 16, sql: blocklistedMemberships },
  { version: 17, sql: legacyEnrollmentEndings },
  { version: 18, sql: legacyBounceTotp },
  { version: 19, sql: dropBounceMailgun },
  { version: 20, sql: stepAggregates },
  { version: 21, sql: enrollmentWaitOrigin },
  { version: 22, sql: testSends },
  { version: 23, sql: suppressions },
  { version: 24, sql: privateTargetsDefault },
  { version: 25, sql: campaignDeliveryReason },
  { version: 26, sql: webhookRotation },
  { version: 27, sql: templateCredit },
  { version: 28, sql: sendStatusOrder },
  { version: 29, sql: exitCondition },
  { version: 30, sql: sampleTemplateBrand },
  { version: 31, sql: sendNames },
  { version: 32, sql: adminCopy },
  { version: 33, sql: instanceSettingsOut },
  { version: 34, sql: sendsDueKind },
  { version: 35, sql: sendsStarted },
  { version: 36, sql: sourceStream },
  { version: 37, sql: externalSequences },
  { version: 38, sql: streamRetrySource },
  { version: 39, sql: customJsUnreviewed },
  { version: 40, sql: sourceConnector },
  { version: 41, sql: sesEvents },
  { version: 42, sql: inboxRoles + "\n" + inbox },
  { version: 43, sql: imap },
  { version: 44, sql: dmarc },
  { version: 45, sql: waitForConnection },
  { version: 46, sql: filterHits },
  { version: 47, sql: contactTrust },
  { version: 48, sql: filterVolume },
  { version: 49, sql: spamSamples },
];

/** The instance database's own manifest (D142, 14-projects section 1), applied by the same runner. */
export const instanceMigrations: ReadonlyArray<Migration> = [
  { version: 1, sql: instanceRegistry },
  { version: 2, sql: adminAccount },
  { version: 3, sql: instanceSettings },
  { version: 4, sql: severalProjects },
  { version: 5, sql: sourcesEnabled },
  { version: 6, sql: addressValidation },
  { version: 7, sql: intake },
  { version: 8, sql: domains },
  { version: 9, sql: [instanceInbox, inbox, imap, inboxState, inboxAccess].join("\n") },
  { version: 10, sql: instanceDmarc },
  { version: 11, sql: intakeEnvelopeFrom },
  { version: 12, sql: instanceFilterHits },
  { version: 13, sql: senderBlocks },
  { version: 14, sql: senderMutes },
  { version: 15, sql: instanceContactTrust },
  { version: 16, sql: instanceFilterVolume },
  { version: 17, sql: instanceSpamSamples },
  { version: 18, sql: brandDomains },
];

/** Where a pre-migration snapshot goes and what its file is called. */
export interface SnapshotPlace {
  /** The folder the snapshot is published in. */
  readonly directory: string;
  /** The file name's prefix, before the time and a random suffix. */
  readonly name: string;
}

function validateCatalog(catalog: ReadonlyArray<Migration>): void {
  for (const [index, migration] of catalog.entries()) {
    if (
      !Number.isSafeInteger(migration.version) ||
      migration.version !== index + 1 ||
      migration.version > 2_147_483_647
    ) {
      throw new Error("Migration versions must be unique, positive, ordered and contiguous from 1");
    }
    const masked = maskSql(migration.sql);
    if (!masked.replaceAll(";", "").trim()) {
      throw new Error(`Empty migration ${migration.version}`);
    }
  }
}

function executeMigration(db: Database, migration: Migration): void {
  let remaining = migration.sql;
  while (true) {
    const masked = maskSql(remaining);
    if (!masked.replaceAll(";", "").trim()) {
      return;
    }
    const command = /^[\s;]*([A-Za-z_]+)/.exec(masked)?.[1]?.toUpperCase();
    if (!command) {
      throw new Error(`Invalid SQL in migration ${migration.version}`);
    }
    if (
      [
        "BEGIN",
        "COMMIT",
        "END",
        "ROLLBACK",
        "SAVEPOINT",
        "RELEASE",
        "VACUUM",
        "ATTACH",
        "DETACH",
        "EXPLAIN",
      ].includes(command)
    ) {
      throw new Error(
        `Migration ${migration.version} may not control transactions or database connections, or use EXPLAIN`,
      );
    }
    // Some PRAGMAs take effect at preparation time, so reject before prepare.
    if (command === "PRAGMA") {
      throw new Error(
        `Migration ${migration.version} may not change connection settings or user_version`,
      );
    }
    const statement = db.prepare(remaining);
    try {
      // SQLite finds the complete statement, including trigger bodies and identifiers.
      // With no parameters, Bun's expanded SQL must be an exact source prefix.
      const parsed = statement.toString();
      if (statement.paramsCount || !parsed.length || !remaining.startsWith(parsed)) {
        throw new Error(
          `Migration ${migration.version} requires static SQL without bound parameters`,
        );
      }
      statement.run();
      remaining = remaining.slice(parsed.length);
    } finally {
      statement.finalize();
    }
  }
}

function userVersion(db: Database): number {
  const value = db.query<{ user_version: bigint }, []>("PRAGMA user_version").get()?.user_version;
  if (value === undefined || value < 0n || value > 2_147_483_647n) {
    throw new Error("Invalid SQLite user_version");
  }
  return Number(value);
}

/** A snapshot is a recovery artifact, so it starts held (D67). The live database gets no row. */
function holdSnapshot(path: string, clock: Clock, version: number): void {
  const snapshot = new Database(path, { strict: true, safeIntegers: true });
  try {
    snapshot.run("PRAGMA journal_mode = DELETE");
    // Version 0 is not this application's schema, whatever its tables are called.
    if (
      version > 0 &&
      snapshot.query("SELECT 1 FROM sqlite_schema WHERE name = 'settings'").get()
    ) {
      placeRestoreHold(snapshot, clock.now().toISOString());
    }
  } finally {
    snapshot.close(true);
  }
}

function createSnapshot(db: Database, place: SnapshotPlace, clock: Clock, version: number): string {
  const backups = place.directory;
  mkdirSync(backups, { recursive: true });
  const timestamp = clock.now().toISOString().replaceAll(":", "-");
  const attempt = mkdtempSync(join(backups, ".partial-"));
  const temporary = join(attempt, "snapshot.db");
  const destination = join(backups, `${place.name}-${timestamp}-${crypto.randomUUID()}.db`);
  try {
    db.run("VACUUM INTO ?", [temporary]);
    holdSnapshot(temporary, clock, version);
    const snapshot = new Database(temporary, {
      readonly: true,
      safeIntegers: true,
    });
    try {
      const integrity = snapshot
        .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
        .get()?.integrity_check;
      if (integrity !== "ok" || userVersion(snapshot) !== version) {
        throw new Error("Migration snapshot verification failed");
      }
    } finally {
      snapshot.close(true);
    }
    // Hard linking publishes without replacing any existing file; the partial directory stays distinguishable on a crash.
    linkSync(temporary, destination);
    return destination;
  } finally {
    rmSync(attempt, { recursive: true, force: true });
  }
}

/**
 * Applies the catalog's pending migrations. Before a batch on a nonempty database it publishes one
 * verified snapshot: by default in `<dataDir>/backups/` as `iglo-email-…`, or where `snapshot` says
 * (the instance puts its own and each project's in `backups/pre-migration/`).
 */
export function runMigrations(
  db: Database,
  dataDir: string,
  clock: Clock,
  catalog: ReadonlyArray<Migration>,
  snapshot: SnapshotPlace = { directory: join(dataDir, "backups"), name: "iglo-email" },
): void {
  validateCatalog(catalog);
  const version = userVersion(db);
  if (version > catalog.length) {
    throw new Error(`Database version ${version} is ahead of this executable`);
  }
  if (version === catalog.length) {
    return;
  }
  const objects = db
    .query<{ count: bigint }, []>(
      "SELECT count(*) AS count FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'",
    )
    .get()?.count;
  if (version > 0 || (objects ?? 0n) > 0n) {
    createSnapshot(db, snapshot, clock, version);
  }
  for (const migration of catalog.slice(version)) {
    writeTransaction(db, () => {
      executeMigration(db, migration);
      db.run(`PRAGMA user_version = ${migration.version}`);
    });
  }
}
