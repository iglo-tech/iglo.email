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
      let copies = projects.get(copy.project);
      if (!copies) {
        copies = [];
        projects.set(copy.project, copies);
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
      copies.push({
        receipt: row.id,
        mailbox: copy.mailbox,
        message: copy.message,
        digest: route.hash,
        matches,
        source,
        unmatched,
        incomplete,
      });
    }
  }
  return projects;
}
