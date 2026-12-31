import type { Database } from "bun:sqlite";
import { readWholeBackup } from "@/backup/snapshot";
import type { Clock } from "@/clock";
import { instanceMigrations, productionMigrations } from "@/db/migrations";
import type { Folder, MessageStatus } from "@/inbox/types";
import { intakeEvidence } from "@/intake/domain-evidence";
import type { CopyEvidence } from "@/inbox/domain-copies";
import { linkCopies } from "@/inbox/domain-copies";
import { exactDomain, addressDomain } from "@/inbox/domain-name";
import { historicalNativeSender } from "@/inbox/native-sender";
import { must } from "@/invariant";

function totals() {
  return {
    messages: 0,
    received: 0,
    draft: 0,
    sending: 0,
    sent: 0,
    unknown: 0,
    failed: 0,
    bounced: 0,
    attachments: 0,
    attachmentBytes: 0,
    unread: 0,
    threads: 0,
    starred: 0,
    inbox: 0,
    archive: 0,
    spam: 0,
    trash: 0,
  };
}

interface Message {
  uuid: string;

  thread_id: bigint;
  status: MessageStatus;
  direction: "inbound" | "outbound";
  imported: bigint;

  is_read: bigint;
  folder: Folder;
  is_starred: bigint;
  attachments: bigint;
  bytes: bigint;
  same_box: bigint;
}

function attribution(db: Database, row: Message, evidence: CopyEvidence | undefined) {
  if (row.direction === "outbound") {
    const sender = historicalNativeSender(db, row.uuid);
    if (sender) {
      return { domain: sender.domain } as const;
    }
    return { reason: row.imported ? "importedSent" : "unverifiedOutbound" } as const;
  }
  if (!evidence) {
    return { reason: "noRetainedCopy" } as const;
  }
  if (!evidence.exact) {
    return { reason: "sourceMismatch" } as const;
  }
  if (evidence.signed.size > 1) {
    return { reason: "multipleSignedDomains" } as const;
  }
  if (evidence.upgraded) {
    return { reason: "snsAfterSweep" } as const;
  }
  if (evidence.sweep) {
    return { reason: "sweep" } as const;
  }
  if (evidence.unmatched || !evidence.signed.size) {
    return { reason: "unmatchedCopy" } as const;
  }
  if (evidence.incomplete) {
    return { reason: "incompleteReceipt" } as const;
  }
  return { domain: must(evidence.signed.values().next().value, "signed match") } as const;
}

function inventory(db: Database, slug: string, intake: ReturnType<typeof intakeEvidence>) {
  const { messages, intake: links } = linkCopies(db, intake.get(slug) ?? []);
  intake.delete(slug);
  const domains = new Map<string, ReturnType<typeof domainCounts>>();
  function domainCounts(domain: string) {
    return { domain, mailboxes: 0, aliases: 0, catchAll: 0, signedMatches: 0, ...totals() };
  }
  function counts(domain: string) {
    let entry = domains.get(domain);
    if (!entry) {
      entry = domainCounts(domain);
      domains.set(domain, entry);
    }
    return entry;
  }
  for (const box of db
    .query<
      { address: string; catch_all_domain: string | null; primary_count: bigint; valid: bigint },
      []
    >(`
    SELECT b.address,b.catch_all_domain,count(a.address) primary_count,max(a.address=b.address) valid
    FROM inbox_mailboxes b LEFT JOIN inbox_addresses a ON a.mailbox_id=b.id AND a.is_alias=0 GROUP BY b.id`)
    .iterate()) {
    if (box.primary_count !== 1n || !box.valid) {
      throw new Error("Incomplete mailbox");
    }
    counts(addressDomain(box.address)).mailboxes++;
    if (box.catch_all_domain !== null) {
      counts(exactDomain(box.catch_all_domain)).catchAll++;
    }
  }
  for (const alias of db
    .query<{ address: string }, []>("SELECT address FROM inbox_addresses WHERE is_alias=1")
    .iterate()) {
    counts(addressDomain(alias.address)).aliases++;
  }
  const imports = must(
    db
      .query<{ jobs: number; imported: number }, []>(
        "SELECT count(*) jobs,coalesce(sum(imported),0) imported FROM inbox_import_jobs",
      )
      .safeIntegers(false)
      .get(),
    "import jobs",
  );
  const unresolved = {
    ...totals(),
    reasons: {
      importedSent: 0,
      unverifiedOutbound: 0,
      noRetainedCopy: 0,
      multipleSignedDomains: 0,
      snsAfterSweep: 0,
      sweep: 0,
      incompleteReceipt: 0,
      unmatchedCopy: 0,
      sourceMismatch: 0,
    },
  };
  const project = totals();
  let crossDomainThreads = 0;
  let thread: bigint | undefined;
  const seen = new Set<ReturnType<typeof totals>>();
  const matched = new Set<string>();
  for (const row of db
    .query<Message, []>(`
    SELECT m.uuid,m.thread_id,m.direction,m.status,m.is_read,
      m.identity_key IS NOT NULL imported,
      t.folder,t.is_starred,t.mailbox_id=m.mailbox_id AND t.merged_into IS NULL same_box,
      (SELECT count(*) FROM inbox_attachments WHERE message_id=m.id) attachments,
      (SELECT coalesce(sum(size),0) FROM inbox_attachments WHERE message_id=m.id) bytes
    FROM inbox_messages m JOIN inbox_threads t ON t.id=m.thread_id
    ORDER BY m.thread_id,m.message_at,m.id`)
    .iterate()) {
    if (!row.same_box || (row.direction === "inbound") !== (row.status === "received")) {
      throw new Error("Inconsistent message");
    }
    if (row.thread_id !== thread) {
      seen.clear();
      matched.clear();
      thread = row.thread_id;
    }
    const evidence = messages.get(row.uuid);
    for (const domain of evidence?.signed ?? []) {
      counts(domain).signedMatches++;
    }
    const { domain, reason } = attribution(db, row, evidence);
    if (reason) {
      unresolved.reasons[reason]++;
    }
    for (const candidate of domain ? [domain] : (evidence?.signed ?? [])) {
      if (matched.size === 1 && !matched.has(candidate)) {
        crossDomainThreads++;
      }
      matched.add(candidate);
    }
    for (const bucket of [project, domain ? counts(domain) : unresolved]) {
      bucket.messages++;
      bucket[row.status]++;
      bucket.attachments += Number(row.attachments);
      bucket.attachmentBytes += Number(row.bytes);
      if (!row.is_read) {
        bucket.unread++;
      }
      if (!seen.has(bucket)) {
        seen.add(bucket);
        bucket.threads++;
        bucket[row.folder]++;
        if (row.is_starred) {
          bucket.starred++;
        }
      }
    }
  }
  return {
    slug,
    ...project,
    crossDomainThreads,
    imports,
    intake: links,
    domains: [...domains.values()].sort((a, b) => a.domain.localeCompare(b.domain)),
    unresolved,
  };
}

function legacyIntake(db: Database) {
  const version = must(
    db.query<{ user_version: bigint }, []>("PRAGMA user_version").get(),
    "instance schema",
  );
  if (
    version.user_version >= 9n &&
    db
      .query(`
    SELECT 1 FROM inbox_generation UNION ALL SELECT 1 FROM inbox_mailboxes
    UNION ALL SELECT 1 FROM inbox_messages LIMIT 1`)
      .get()
  ) {
    throw new Error("Instance inbox generation present");
  }
  if (version.user_version >= 10n && db.query("SELECT 1 FROM dmarc_receipts LIMIT 1").get()) {
    throw new Error("Instance inbox generation present");
  }
  if (version.user_version >= 12n && db.query("SELECT 1 FROM inbox_filter_hits LIMIT 1").get()) {
    throw new Error("Instance inbox generation present");
  }
  if (
    version.user_version >= 13n &&
    (db.query("SELECT 1 FROM inbox_sender_blocks LIMIT 1").get() ||
      db.query("SELECT 1 FROM inbox_sender_block_hits LIMIT 1").get())
  ) {
    throw new Error("Instance inbox generation present");
  }
  if (version.user_version >= 15n && db.query("SELECT 1 FROM inbox_contacts LIMIT 1").get()) {
    throw new Error("Instance inbox generation present");
  }
  if (version.user_version >= 16n && db.query("SELECT 1 FROM inbox_filter_volume LIMIT 1").get()) {
    throw new Error("Instance inbox generation present");
  }
  if (version.user_version >= 17n && db.query("SELECT 1 FROM inbox_spam_samples LIMIT 1").get()) {
    throw new Error("Instance inbox generation present");
  }
  return intakeEvidence(db);
}

export function domainPreflight(path: string, clock: Clock) {
  let unmatchedCopies = 0;
  const legacyVersions = Array.from({ length: instanceMigrations.length - 6 }, (_, i) => i + 7);
  const compatibleProjectVersions = Array.from(
    { length: productionMigrations.length - 42 },
    (_, i) => i + 43,
  );
  const { projects, shared: evidence } = readWholeBackup(
    path,
    clock,
    productionMigrations.length,
    legacyIntake,
    inventory,
    legacyVersions,
    compatibleProjectVersions,
  );
  for (const rows of evidence.values()) {
    unmatchedCopies += rows.length;
  }
  return { projects, unmatchedCopies };
}
