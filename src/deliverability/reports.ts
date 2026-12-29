import type { Database } from "bun:sqlite";
import { must } from "@/invariant";
import { writeTransaction } from "@/db/transaction";
import type { Reports } from "@/deliverability/dmarc";

export function hasReceipt(db: Database, digest: string) {
  return !!db.query("SELECT 1 FROM dmarc_receipts WHERE digest=?").get(digest);
}

export function saveReports(db: Database, digest: string, data: Reports, received: string) {
  return writeTransaction(db, () => {
    const added = db
      .query(
        "INSERT INTO dmarc_receipts(digest, received_at, error) VALUES(?,?,?) ON CONFLICT(digest) DO NOTHING",
      )
      .run(digest, received, data.error);
    if (!added.changes) {
      return false;
    }
    const insert =
      db.query(`INSERT INTO dmarc_reports(identity,received_at,policy_domain,period_begin,period_end,messages,spf_pass,dkim_pass,dmarc_pass,none,quarantine,reject)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(identity) DO NOTHING`);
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
  });
}

export function reportStats(db: Database, limit: number, offset: number) {
  const results = db
    .query(`SELECT received_at,policy_domain,period_begin,period_end,messages,spf_pass,dkim_pass,dmarc_pass,none,quarantine,reject
 FROM dmarc_reports ORDER BY rowid DESC LIMIT ? OFFSET ?`)
    .all(limit, offset);
  const failures = db
    .query(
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
