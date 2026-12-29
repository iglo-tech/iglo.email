import type { Database } from "bun:sqlite";
import { routing } from "@/intake/store";
import type { Row } from "@/intake/store";
import { normalizeDomain } from "@/validation/settings";

export interface IntakeCopy {
  receipt: bigint;
  mailbox: string;
  message: string;
  digest: string | undefined;
  matches: Map<string, number>;
  source: "sns" | "sweep" | "upgraded";
  unmatched: boolean;
}

export function intakeEvidence(db: Database) {
  const projects = new Map<string, Array<IntakeCopy>>();
  for (const row of db
    .query<Row, []>("SELECT * FROM inbox_intake WHERE recipients_json!='[]'")
    .iterate()) {
    const route = routing(row);
    const envelope = new Set(route.envelope);
    const source = row.source === "sweep" ? "sweep" : route.sweptAt === null ? "sns" : "upgraded";
    for (const copy of route.copies) {
      let copies = projects.get(copy.project);
      if (!copies) {
        copies = [];
        projects.set(copy.project, copies);
      }
      const matches = new Map<string, number>();
      let unmatched = !copy.served.length || !!copy.repairFailed;
      if (source !== "sweep") {
        for (const address of new Set(copy.served)) {
          const at = address.lastIndexOf("@");
          const domain = at > 0 && normalizeDomain(address.slice(at + 1));
          if (!domain || !envelope.has(address)) {
            unmatched = true;
          } else {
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
      });
    }
  }
  return projects;
}
