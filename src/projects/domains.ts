import type { Database } from "bun:sqlite";
import { domainToASCII } from "node:url";
import { writeTransaction } from "@/db/transaction";
import { must } from "@/invariant";
import { RegistryError } from "@/projects/registry";
import { normalizeDomain } from "@/validation/settings";

interface DomainProject {
  slug: string;
  id: string;
}

interface Assignment {
  domain: string;
  project_id: string;
}

// IDNA conversion can parse URL delimiters. Never let a path, address or wildcard become a key.
export function normalizeLocalDomain(value: string): string | undefined {
  const name = value.trim();
  if (/[^a-zA-Z0-9.\-\u0080-\u{10ffff}]/u.test(name)) {
    return;
  }
  const ascii = domainToASCII(name);
  if (!ascii || ascii.startsWith("@") || ascii.startsWith("*.")) {
    return;
  }
  return normalizeDomain(ascii);
}

export function domainRevision(db: Database): number {
  return Number(
    must(
      db.query<{ revision: bigint }, []>("SELECT revision FROM domain_revision WHERE id=1").get(),
      "domain revision",
    ).revision,
  );
}

export function resolveDomain(db: Database, value: string): DomainProject | null {
  const domain = normalizeLocalDomain(value);
  if (!domain) {
    return null;
  }
  return db
    .query<DomainProject, [string]>(
      "SELECT slug, id FROM domain_mappings JOIN domain_projects ON project_id=id WHERE domain=?",
    )
    .get(domain);
}

export function domainSnapshot(db: Database) {
  return {
    staged: true,
    revision: domainRevision(db),
    projects: db
      .query<DomainProject, []>("SELECT slug, id FROM domain_projects ORDER BY slug")
      .all(),
    mappings: db
      .query<Assignment, []>("SELECT domain, project_id FROM domain_mappings ORDER BY domain")
      .all(),
  };
}

/** Offline only until the inbox cutover. A null project clears the exact domain. */
export function updateDomains(
  db: Database,
  revision: number,
  mappings: ReadonlyArray<{ domain: string; project_id: string | null }>,
) {
  if (!Number.isSafeInteger(revision) || revision < 0 || !mappings.length) {
    throw new RegistryError(400, "Expected revision and mappings");
  }
  const changes = new Map<string, string | null>();
  for (const item of mappings) {
    const domain = normalizeLocalDomain(item.domain);
    if (!domain || changes.has(domain)) {
      throw new RegistryError(400, "Invalid or duplicate domain");
    }
    changes.set(domain, item.project_id);
  }
  return writeTransaction(db, () => {
    if (revision !== domainRevision(db)) {
      throw new RegistryError(409, "Domain mappings changed. Reload before saving");
    }
    const find = db.query<{ slug: string }, [string]>(
      "SELECT slug FROM domain_projects WHERE id=?",
    );
    const assign = db.query<null, [string, string]>(
      "INSERT INTO domain_mappings VALUES (?,?) ON CONFLICT(domain) DO UPDATE SET project_id=excluded.project_id WHERE project_id<>excluded.project_id",
    );
    const clear = db.query<null, [string]>("DELETE FROM domain_mappings WHERE domain=?");
    let changed = 0;
    for (const [domain, id] of changes) {
      if (id === null) {
        changed += clear.run(domain).changes;
      } else {
        const project = find.get(id);
        if (!project) {
          throw new RegistryError(409, "Project is unavailable. Reload before saving");
        }
        changed += assign.run(domain, id).changes;
      }
    }
    if (changed) {
      db.run("UPDATE domain_revision SET revision=revision+1");
    }
    return domainSnapshot(db);
  });
}
