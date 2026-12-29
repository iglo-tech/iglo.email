import type { Database } from "bun:sqlite";
import { routing } from "@/intake/store";
import type { Row } from "@/intake/store";
import { SLUG_PATTERN } from "@/projects/registry";
import { addressDomain } from "@/inbox/domain-name";

export interface IntakeCopy {
  receipt: bigint;
  mailbox: string;
  message: string;
  digest: string | undefined;
  matches: Map<string, number>;
  source: "sns" | "sweep" | "upgraded";
  unmatched: boolean;
  incomplete: boolean;
}

export function intakeEvidence(db: Database) {
  const projects = new Map<string, Array<IntakeCopy>>();
  for (const row of db
    .query<Row, []>("SELECT * FROM inbox_intake WHERE recipients_json!='[]'")
    .iterate()) {
    for (const { project, link } of classify(row)) {
      let copies = projects.get(project);
      if (!copies) {
        copies = [];
        projects.set(project, copies);
      }
      copies.push(link);
    }
  }
  return projects;
}

function* classify(row: Row) {
  const route = routing(row);
  const envelope = new Set(route.envelope);
  const source = row.source === "sweep" ? "sweep" : route.sweptAt === null ? "sns" : "upgraded";
  const served = new Set(route.copies.flatMap((copy) => copy.served));
  const incomplete =
    route.envelope.some((address) => !served.has(address)) ||
    (row.state !== "delivered" && row.state !== "kept") ||
    !!row.discarded ||
    route.unknownReceipt ||
    !!route.remaining.length ||
    !!route.review.length ||
    route.scanPending;
  for (const copy of route.copies) {
    if (!copy.project || !SLUG_PATTERN.test(copy.project)) {
      throw new Error("Missing legacy intake project");
    }
    const matches = new Map<string, number>();
    let unmatched = !copy.served.length || !!copy.repairFailed;
    if (source !== "sweep") {
      for (const address of new Set(copy.served)) {
        if (!envelope.has(address)) {
          unmatched = true;
        } else {
          const domain = addressDomain(address);
          matches.set(domain, (matches.get(domain) ?? 0) + 1);
        }
      }
    }
    const link: IntakeCopy = {
      receipt: row.id,
      mailbox: copy.mailbox,
      message: copy.message,
      digest: route.hash,
      matches,
      source,
      unmatched,
      incomplete,
    };
    yield { project: copy.project, served: copy.served, link };
  }
}

// The diagnostic can aggregate a sealed backup in memory. Migration may have many
// retained receipts, so index references on disk and materialize one route at a time.
export function legacyReceipts(db: Database) {
  db.run(`PRAGMA temp_store=FILE;
  CREATE TEMP TABLE legacy_receipts(message TEXT, receipt INTEGER, PRIMARY KEY(message,receipt)) WITHOUT ROWID;
  INSERT INTO legacy_receipts SELECT DISTINCT json_extract(c.value,'$.message'), i.id
  FROM inbox_intake i, json_each(i.recipients_json,'$.copies') c WHERE i.recipients_json!='[]'`);
  const rows = db.query<Row & { known: bigint }, [string]>(`SELECT i.*,
    (json_type(recipients_json,'$.unknownReceipt')='false'
      AND json_type(recipients_json,'$.scanPending')='false'
      AND json_type(recipients_json,'$.review')='array'
      AND json_array_length(recipients_json,'$.review')=0) known
    FROM legacy_receipts r JOIN inbox_intake i ON i.id=r.receipt WHERE r.message=? ORDER BY r.receipt`);
  return function* receipts(uuid: string) {
    for (const row of rows.iterate(uuid)) {
      const copies = [...classify(row)];
      const intact =
        !!row.known &&
        !!row.ses_id &&
        Number.isFinite(Date.parse(row.received_at)) &&
        copies.every(({ link }) => !link.unmatched && !link.incomplete);
      for (const copy of copies) {
        if (copy.link.message === uuid) {
          yield { ...copy, intact, reference: row.ses_id };
        }
      }
    }
  };
}
