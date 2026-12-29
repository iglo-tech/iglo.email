import type { Database } from "bun:sqlite";

const remember = "ON CONFLICT(domain) DO UPDATE SET changed_at=max(changed_at,excluded.changed_at)";

export function recordDomainChange(db: Database, domain: string, at: string): void {
  db.query(`INSERT INTO domain_changes VALUES (?,?) ${remember}`).run(domain, at);
}

export function recordDomainRemoval(db: Database, slug: string, at: string): void {
  db.query(`INSERT INTO domain_changes SELECT domain, ? FROM domain_mappings
    JOIN domain_projects ON project_id=id WHERE slug=? ${remember}`).run(at, slug);
}

export function changedSince(db: Database, domain: string, since: string): boolean {
  return !!db
    .query("SELECT 1 FROM domain_changes WHERE domain=? AND changed_at>=?")
    .get(domain, since);
}
