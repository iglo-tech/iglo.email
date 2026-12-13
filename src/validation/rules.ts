// Native (B186, D206): the operator's block and allow rules, instance-wide in instance.db. An
// address rule names one normalized address; a domain rule names a domain and its subdomains.
import type { Database } from "bun:sqlite";
import type { Clock } from "@/clock";
import { writeTransaction } from "@/db/transaction";
import { sanitizeEmail } from "@/subscribers/email";
import { asciiAddress, normalizeDomain } from "@/validation/settings";

export type RuleKind = "address" | "domain";
export type RuleAction = "block" | "allow";

export interface AddressRule {
  id: number;
  kind: RuleKind;
  value: string;
  action: RuleAction;
  note: string;
  created_at: string;
}

interface RuleRow {
  id: bigint;
  kind: RuleKind;
  value: string;
  action: RuleAction;
  note: string;
  created_at: string;
}

const project = (row: RuleRow): AddressRule => ({ ...row, id: Number(row.id) });

export class RuleInputError extends Error {}

export interface RuleFilter {
  action?: RuleAction;
  search?: string;
  offset: number;
  limit: number;
}

/** `value` as a rule: an address when it has an `@` with text before it, else a domain. */
export interface RuleTarget {
  kind: RuleKind;
  value: string;
}

export function ruleTarget(value: string): RuleTarget {
  const text = value.trim();
  const at = text.lastIndexOf("@");
  if (at > 0) {
    const sanitized = sanitizeEmail(text);
    const address = sanitized === undefined ? undefined : asciiAddress(sanitized);
    if (address === undefined || Buffer.byteLength(address) > 320) {
      throw new RuleInputError("value is not a valid e-mail address");
    }
    return { kind: "address", value: address };
  }
  const domain = normalizeDomain(text);
  if (!domain) {
    throw new RuleInputError("value is not a valid e-mail address or domain");
  }
  return { kind: "domain", value: domain };
}

/** The domain and its parents with two labels or more, most specific first. */
export function domainAndParents(domain: string): Array<string> {
  const labels = domain.split(".");
  const out: Array<string> = [];
  for (let i = 0; i < labels.length - 1; i++) {
    out.push(labels.slice(i).join("."));
  }
  return out;
}

export function createAddressRules(db: Database, clock: Clock) {
  const byAddress = db.query<RuleRow, [string]>(
    "SELECT * FROM address_rules WHERE kind = 'address' AND value = ?",
  );
  const byDomain = db.query<RuleRow, [string]>(
    "SELECT * FROM address_rules WHERE kind = 'domain' AND value = ?",
  );
  /** The domain rule that decides a domain (ASCII form) and its subdomains, ignoring address rules. */
  function matchDomain(domain: string): AddressRule | null {
    // A domain has at most 127 labels; the lookups stop at the first match. One indexed lookup
    // per candidate measured faster than one query over all of them (docs/perf/B186-validation.md).
    for (const candidate of domainAndParents(domain)) {
      const row = byDomain.get(candidate);
      if (row) {
        return project(row);
      }
    }
    return null;
  }
  return {
    /** The rule that decides an address (normalized, domain in ASCII form, `asciiAddress`). */
    match(address: string): AddressRule | null {
      const own = byAddress.get(address);
      if (own) {
        return project(own);
      }
      return matchDomain(address.slice(address.lastIndexOf("@") + 1));
    },
    matchDomain,
    /** One page, newest first, optionally filtered by action and by text in the value or note. */
    query(filter: RuleFilter) {
      const where: Array<string> = [];
      const args: Array<string | number> = [];
      if (filter.action) {
        where.push("action = ?");
        args.push(filter.action);
      }
      if (filter.search) {
        where.push("(instr(value, ?) > 0 OR instr(lower(note), ?) > 0)");
        const needle = filter.search.toLowerCase();
        args.push(needle, needle);
      }
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = db
        .query<{ total: number }, Array<string | number>>(
          `SELECT count(*) AS total FROM address_rules ${clause}`,
        )
        .get(...args);
      const rows = db
        .query<RuleRow, Array<string | number>>(
          `SELECT * FROM address_rules ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
        )
        .all(...args, filter.limit, filter.offset);
      return { results: rows.map(project), total: Number(total?.total ?? 0) };
    },
    get(id: number): AddressRule | null {
      const row = db.query<RuleRow, [number]>("SELECT * FROM address_rules WHERE id = ?").get(id);
      return row ? project(row) : null;
    },
    /**
     * Adds a rule, or changes the action and note of the rule for the same address or domain: one
     * call blocks an address whatever was set for it before. Answers the rule and whether it is new.
     */
    put(input: { value: string; action: RuleAction; note: string }) {
      const target = ruleTarget(input.value);
      return writeTransaction(db, () => {
        const existing = (target.kind === "address" ? byAddress : byDomain).get(target.value);
        if (existing) {
          db.run("UPDATE address_rules SET action = ?, note = ? WHERE id = ?", [
            input.action,
            input.note,
            existing.id,
          ]);
          return {
            rule: project({
              ...existing,
              action: input.action,
              note: input.note,
            }),
            created: false,
          };
        }
        const row = db
          .query<RuleRow, [string, string, string, string, string]>(
            "INSERT INTO address_rules (kind, value, action, note, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *",
          )
          .get(target.kind, target.value, input.action, input.note, clock.now().toISOString());
        if (!row) {
          throw new Error("address rule not stored");
        }
        return { rule: project(row), created: true };
      });
    },
    /** Removes a rule; false when there was none. */
    remove(id: number): boolean {
      return db.run("DELETE FROM address_rules WHERE id = ?", [id]).changes > 0;
    },
  };
}
export type AddressRules = ReturnType<typeof createAddressRules>;
