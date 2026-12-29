import type { Database } from "bun:sqlite";
import { must } from "@/invariant";
import { writeTransaction } from "@/db/transaction";
import type { Reports } from "@/deliverability/dmarc";
import type { Evidence } from "@/inbox/evidence";
import { localAddress } from "@/inbox/native-sender";
import { resolveDomain } from "@/projects/domains";

export interface DmarcReportRow {
  received_at: string;
  policy_domain: string;
  period_begin: number;
  period_end: number;
  messages: number;
  spf_pass: number;
  dkim_pass: number;
  dmarc_pass: number;
  none: number;
  quarantine: number;
  reject: number;
}
export interface DmarcFailureRow {
  received_at: string;
  error: string;
}
export interface DmarcStats {
  results: Array<DmarcReportRow>;
  failures: Array<DmarcFailureRow>;
  total: number;
  failed: number;
}

interface RawDmarcReportRow {
  received_at: string;
  policy_domain: string;
  period_begin: bigint | number;
  period_end: bigint | number;
  messages: bigint | number;
  spf_pass: bigint | number;
  dkim_pass: bigint | number;
  dmarc_pass: bigint | number;
  none: bigint | number;
  quarantine: bigint | number;
  reject: bigint | number;
}

function toReportRow(row: RawDmarcReportRow): DmarcReportRow {
  return {
    received_at: row.received_at,
    policy_domain: row.policy_domain,
    period_begin: Number(row.period_begin),
    period_end: Number(row.period_end),
    messages: Number(row.messages),
    spf_pass: Number(row.spf_pass),
    dkim_pass: Number(row.dkim_pass),
    dmarc_pass: Number(row.dmarc_pass),
    none: Number(row.none),
    quarantine: Number(row.quarantine),
    reject: Number(row.reject),
  };
}

function isSharedDmarc(db: Database) {
  return !!db
    .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dmarc_receipt_domains'")
    .get();
}

function provenDomains(evidence: Evidence | undefined) {
  if (
    !evidence ||
    evidence.state !== "complete" ||
    !evidence.origin ||
    !evidence.source ||
    !evidence.digest ||
    !evidence.matches.length
  ) {
    return { state: "unknown" as const, domains: [] as Array<string> };
  }
  const domains = new Set<string>();
  for (const { recipient } of evidence.matches) {
    const parsed = localAddress(recipient);
    if (!parsed) {
      return { state: "unknown" as const, domains: [] as Array<string> };
    }
    domains.add(parsed.domain);
  }
  return domains.size
    ? { state: "complete" as const, domains: [...domains] }
    : { state: "unknown" as const, domains: [] as Array<string> };
}

function mergeReceiptEvidence(db: Database, digest: string, evidence: Evidence | undefined) {
  const row = db
    .query<{ evidence: "complete" | "unknown" }, [string]>(
      "SELECT evidence FROM dmarc_receipts WHERE digest=?",
    )
    .get(digest);
  if (!row || row.evidence !== "complete") {
    return;
  }
  const proven = provenDomains(evidence);
  if (proven.state !== "complete") {
    db.run("UPDATE dmarc_receipts SET evidence='unknown' WHERE digest=?", [digest]);
    db.run("DELETE FROM dmarc_receipt_domains WHERE digest=?", [digest]);
    return;
  }
  const addDomain = db.query(
    "INSERT INTO dmarc_receipt_domains(digest, domain) VALUES(?,?) ON CONFLICT(digest, domain) DO NOTHING",
  );
  for (const domain of proven.domains) {
    addDomain.run(digest, domain);
  }
}

export function hasReceipt(db: Database, digest: string) {
  return !!db.query("SELECT 1 FROM dmarc_receipts WHERE digest=?").get(digest);
}

export function replayReceipt(
  db: Database,
  digest: string,
  evidence?: Evidence,
  beforeCommit?: () => void,
) {
  const shared = Boolean(evidence) || isSharedDmarc(db);
  writeTransaction(db, () => {
    beforeCommit?.();
    if (shared) {
      mergeReceiptEvidence(db, digest, evidence);
    }
  });
}

export function saveReports(
  db: Database,
  digest: string,
  data: Reports,
  received: string,
  evidence?: Evidence,
  beforeCommit?: () => void,
) {
  const shared = Boolean(evidence) || isSharedDmarc(db);
  return writeTransaction(db, () => {
    beforeCommit?.();
    if (!shared) {
      const added = db
        .query(
          "INSERT INTO dmarc_receipts(digest, received_at, error) VALUES(?,?,?) ON CONFLICT(digest) DO NOTHING",
        )
        .run(digest, received, data.error);
      if (!added.changes) {
        return false;
      }
      const insert = db.query(
        `INSERT INTO dmarc_reports(identity,received_at,policy_domain,period_begin,period_end,messages,spf_pass,dkim_pass,dmarc_pass,none,quarantine,reject)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(identity) DO NOTHING`,
      );
      for (const r of data.reports) {
        insert.run(
          r.key,
          received,
          r.policy_domain,
          r.begin,
          r.end,
          r.messages,
          r.spf_pass,
          r.dkim_pass,
          r.dmarc_pass,
          r.none,
          r.quarantine,
          r.reject,
        );
      }
      return true;
    }
    const proven = provenDomains(evidence);
    const added = db
      .query(
        "INSERT INTO dmarc_receipts(digest, received_at, error, evidence) VALUES(?,?,?,?) ON CONFLICT(digest) DO NOTHING",
      )
      .run(digest, received, data.error, proven.state);
    if (!added.changes) {
      mergeReceiptEvidence(db, digest, evidence);
      return false;
    }
    if (proven.state === "complete") {
      const addDomain = db.query(
        "INSERT INTO dmarc_receipt_domains(digest, domain) VALUES(?,?) ON CONFLICT(digest, domain) DO NOTHING",
      );
      for (const domain of proven.domains) {
        addDomain.run(digest, domain);
      }
    }
    const insert = db.query(
      `INSERT INTO dmarc_reports(receipt_digest,identity,received_at,policy_domain,period_begin,period_end,messages,spf_pass,dkim_pass,dmarc_pass,none,quarantine,reject)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(receipt_digest, identity) DO NOTHING`,
    );
    for (const r of data.reports) {
      insert.run(
        digest,
        r.key,
        received,
        r.policy_domain,
        r.begin,
        r.end,
        r.messages,
        r.spf_pass,
        r.dkim_pass,
        r.dmarc_pass,
        r.none,
        r.quarantine,
        r.reject,
      );
    }
    return true;
  });
}

export function reportStats(db: Database, limit: number, offset: number): DmarcStats {
  const results = db
    .query<RawDmarcReportRow, [number, number]>(
      `SELECT received_at,policy_domain,period_begin,period_end,messages,spf_pass,dkim_pass,dmarc_pass,none,quarantine,reject
       FROM dmarc_reports ORDER BY rowid DESC LIMIT ? OFFSET ?`,
    )
    .all(limit, offset)
    .map(toReportRow);
  const failures = db
    .query<DmarcFailureRow, []>(
      `SELECT received_at,error FROM dmarc_receipts WHERE error<>'' ORDER BY rowid DESC LIMIT 10`,
    )
    .all();
  const counts = must(
    db
      .query<{ total: bigint; failed: bigint }, []>(
        `SELECT (SELECT count(*) FROM dmarc_reports) total, (SELECT count(*) FROM dmarc_receipts WHERE error<>'') failed`,
      )
      .get(),
    "DMARC counts",
  );
  return { results, failures, total: Number(counts.total), failed: Number(counts.failed) };
}

export function ownerReportStats(db: Database, limit: number, offset: number): DmarcStats {
  return db.transaction(() => {
    const results = db
      .query<RawDmarcReportRow, [number, number]>(
        `WITH deduped AS (
           SELECT rowid AS seq, received_at, policy_domain, period_begin, period_end,
                  messages, spf_pass, dkim_pass, dmarc_pass, none, quarantine, reject
           FROM dmarc_reports
           WHERE rowid IN (SELECT min(rowid) FROM dmarc_reports GROUP BY identity)
         )
         SELECT received_at, policy_domain, period_begin, period_end,
                messages, spf_pass, dkim_pass, dmarc_pass, none, quarantine, reject
         FROM deduped
         ORDER BY seq DESC
         LIMIT ? OFFSET ?`,
      )
      .all(limit, offset)
      .map(toReportRow);
    const failures = db
      .query<DmarcFailureRow, []>(
        `SELECT received_at, error FROM dmarc_receipts WHERE error<>'' ORDER BY rowid DESC LIMIT 10`,
      )
      .all();
    const counts = must(
      db
        .query<{ total: bigint; failed: bigint }, []>(
          `SELECT (SELECT count(DISTINCT identity) FROM dmarc_reports) total,
                  (SELECT count(*) FROM dmarc_receipts WHERE error<>'') failed`,
        )
        .get(),
      "DMARC counts",
    );
    return { results, failures, total: Number(counts.total), failed: Number(counts.failed) };
  })();
}

export function sharedProjectReportStats(
  projectDb: Database,
  instanceDb: Database,
  projectId: string,
  limit: number,
  offset: number,
): DmarcStats {
  const legacy = must(
    projectDb
      .query<{ total: bigint; failed: bigint }, []>(
        `SELECT (SELECT count(*) FROM dmarc_reports) total,
                (SELECT count(*) FROM dmarc_receipts WHERE error<>'') failed`,
      )
      .get(),
    "legacy DMARC counts",
  );
  const legacyTotal = Number(legacy.total);
  const legacyFailed = Number(legacy.failed);
  const legacyIdentities = legacyTotal
    ? projectDb.query<{ identity: string }, []>("SELECT identity FROM dmarc_reports").all()
    : [];
  const legacyFailureDigests = legacyFailed
    ? projectDb
        .query<{ digest: string }, []>("SELECT digest FROM dmarc_receipts WHERE error<>''")
        .all()
    : [];

  const shared = instanceDb.transaction(() => {
    instanceDb.run(
      `CREATE TEMP TABLE IF NOT EXISTS dmarc_domain_cache (
         domain TEXT PRIMARY KEY,
         project_id TEXT
       ) WITHOUT ROWID;
       CREATE TEMP TABLE IF NOT EXISTS dmarc_legacy_ids (
         identity TEXT PRIMARY KEY
       ) WITHOUT ROWID;
       CREATE TEMP TABLE IF NOT EXISTS dmarc_legacy_failures (
         digest TEXT PRIMARY KEY
       ) WITHOUT ROWID`,
    );
    instanceDb.run(
      "DELETE FROM temp.dmarc_domain_cache; DELETE FROM temp.dmarc_legacy_ids; DELETE FROM temp.dmarc_legacy_failures",
    );
    const addDomain = instanceDb.query<null, [string, string | null]>(
      "INSERT INTO temp.dmarc_domain_cache VALUES(?,?)",
    );
    for (const { domain } of instanceDb
      .query<{ domain: string }, []>("SELECT DISTINCT domain FROM dmarc_receipt_domains")
      .all()) {
      addDomain.run(domain, resolveDomain(instanceDb, domain)?.id ?? null);
    }
    if (legacyIdentities.length) {
      const addId = instanceDb.query<null, [string]>("INSERT INTO temp.dmarc_legacy_ids VALUES(?)");
      for (const { identity } of legacyIdentities) {
        addId.run(identity);
      }
    }
    if (legacyFailureDigests.length) {
      const addDigest = instanceDb.query<null, [string]>(
        "INSERT INTO temp.dmarc_legacy_failures VALUES(?)",
      );
      for (const { digest } of legacyFailureDigests) {
        addDigest.run(digest);
      }
    }

    const visibleCte = `
      visible_receipts AS (
        SELECT r.rowid AS seq, r.digest, r.received_at, r.error
        FROM dmarc_receipts r
        WHERE r.evidence = 'complete'
          AND EXISTS (
            SELECT 1 FROM dmarc_receipt_domains d
            JOIN temp.dmarc_domain_cache c ON c.domain = d.domain
            WHERE d.digest = r.digest AND c.project_id = ?1
          )
          AND NOT EXISTS (
            SELECT 1 FROM dmarc_receipt_domains d
            LEFT JOIN temp.dmarc_domain_cache c ON c.domain = d.domain
            WHERE d.digest = r.digest AND c.project_id IS NOT ?1
          )
      ),
      visible_reports AS (
        SELECT p.rowid AS seq, p.identity, p.received_at, p.policy_domain, p.period_begin,
               p.period_end, p.messages, p.spf_pass, p.dkim_pass, p.dmarc_pass,
               p.none, p.quarantine, p.reject
        FROM dmarc_reports p
        JOIN visible_receipts v ON v.digest = p.receipt_digest
        WHERE NOT EXISTS (SELECT 1 FROM temp.dmarc_legacy_ids l WHERE l.identity = p.identity)
      ),
      deduped AS (
        SELECT * FROM visible_reports
        WHERE seq IN (SELECT min(seq) FROM visible_reports GROUP BY identity)
      )`;

    const counts = must(
      instanceDb
        .query<{ total: bigint; failed: bigint }, [string]>(
          `WITH ${visibleCte}
           SELECT
             (SELECT count(*) FROM deduped) total,
             (SELECT count(*) FROM visible_receipts
              WHERE error<>''
                AND NOT EXISTS (SELECT 1 FROM temp.dmarc_legacy_failures f WHERE f.digest = visible_receipts.digest)) failed`,
        )
        .get(projectId),
      "shared DMARC counts",
    );
    const sharedTotal = Number(counts.total);
    const sharedFailed = Number(counts.failed);
    const results =
      offset < sharedTotal
        ? instanceDb
            .query<RawDmarcReportRow, [string, number, number]>(
              `WITH ${visibleCte}
               SELECT received_at, policy_domain, period_begin, period_end,
                      messages, spf_pass, dkim_pass, dmarc_pass, none, quarantine, reject
               FROM deduped
               ORDER BY seq DESC
               LIMIT ?2 OFFSET ?3`,
            )
            .all(projectId, limit, offset)
            .map(toReportRow)
        : [];
    const failures = instanceDb
      .query<DmarcFailureRow, [string]>(
        `WITH ${visibleCte}
         SELECT received_at, error FROM visible_receipts
         WHERE error<>''
           AND NOT EXISTS (SELECT 1 FROM temp.dmarc_legacy_failures f WHERE f.digest = visible_receipts.digest)
         ORDER BY seq DESC
         LIMIT 10`,
      )
      .all(projectId);
    instanceDb.run(
      "DELETE FROM temp.dmarc_domain_cache; DELETE FROM temp.dmarc_legacy_ids; DELETE FROM temp.dmarc_legacy_failures",
    );
    return { results, failures, total: sharedTotal, failed: sharedFailed };
  })();

  const results = shared.results;
  if (legacyTotal > 0 && results.length < limit) {
    const remaining = limit - results.length;
    const legacyOffset = Math.max(0, offset - shared.total);
    const tail = projectDb
      .query<RawDmarcReportRow, [number, number]>(
        `SELECT received_at, policy_domain, period_begin, period_end,
                messages, spf_pass, dkim_pass, dmarc_pass, none, quarantine, reject
         FROM dmarc_reports
         ORDER BY rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(remaining, legacyOffset)
      .map(toReportRow);
    results.push(...tail);
  }
  const failures = shared.failures;
  if (legacyFailed > 0 && failures.length < 10) {
    const tail = projectDb
      .query<DmarcFailureRow, [number]>(
        `SELECT received_at, error FROM dmarc_receipts WHERE error<>'' ORDER BY rowid DESC LIMIT ?`,
      )
      .all(10 - failures.length);
    failures.push(...tail);
  }
  return {
    results,
    failures,
    total: shared.total + legacyTotal,
    failed: shared.failed + legacyFailed,
  };
}
