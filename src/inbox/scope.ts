import type { Database } from "bun:sqlite";
import { domainRevision, resolveDomain } from "@/projects/domains";

export type InboxScope = { kind: "owner" } | { kind: "project"; id: string };

// Both the cache and its revision participate in the caller's transaction, including rollback.
function prepareDomains(db: Database) {
  if (!db.inTransaction) {
    throw new Error("Inbox scope requires a snapshot");
  }
  const revision = domainRevision(db);
  db.run(`CREATE TEMP TABLE IF NOT EXISTS inbox_domain_cache (
    domain TEXT PRIMARY KEY, project_id TEXT, project_slug TEXT
  ) WITHOUT ROWID;
  CREATE TEMP TABLE IF NOT EXISTS inbox_cache_revision (
    id INTEGER PRIMARY KEY, mapping INTEGER, evidence INTEGER
  )`);
  const previous = db
    .query<{ mapping: bigint | null; evidence: bigint | null; current: bigint }, []>(
      `SELECT mapping,evidence,revision AS current FROM inbox_evidence_revision
     LEFT JOIN temp.inbox_cache_revision USING(id)`,
    )
    .get();
  const rebuild = Number(previous?.mapping) !== revision || previous?.mapping === null;
  if (rebuild) {
    db.run("DELETE FROM temp.inbox_domain_cache");
  } else if (previous?.current === previous?.evidence) {
    return;
  }
  const insert = db.query<null, [string, string | null, string | null]>(
    "INSERT INTO temp.inbox_domain_cache VALUES(?,?,?)",
  );
  for (const { domain } of db
    .query<{ domain: string }, []>(
      `SELECT DISTINCT domain FROM inbox_matches
     WHERE NOT EXISTS (SELECT 1 FROM temp.inbox_domain_cache c WHERE c.domain=inbox_matches.domain)`,
    )
    .all()) {
    const project = resolveDomain(db, domain);
    insert.run(domain, project?.id ?? null, project?.slug ?? null);
  }
  db.run(
    "INSERT OR REPLACE INTO temp.inbox_cache_revision SELECT id,?,revision FROM inbox_evidence_revision",
    [revision],
  );
}

/** Use as a CTE before applying any search, grouping or pagination. */
export function visibleMessages(db: Database, scope: InboxScope) {
  prepareDomains(db);
  const owner = scope.kind === "owner";
  return {
    sql: `SELECT m.*,s.folder,s.trashed_at,s.spam_trash,s.is_starred,s.evidence,c.project_id,c.project_slug
      FROM inbox_messages m JOIN inbox_message_state s ON s.message_id=m.id
      ${owner ? "LEFT JOIN" : "JOIN"} temp.inbox_domain_cache c ON s.evidence='complete'
        AND c.domain=(SELECT domain FROM inbox_matches WHERE message_id=m.id LIMIT 1)
        AND c.project_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM inbox_matches x LEFT JOIN temp.inbox_domain_cache d ON d.domain=x.domain
          WHERE x.message_id=m.id AND d.project_id IS NOT c.project_id)
      ${owner ? "" : "WHERE c.project_id=?"}`,
    params: owner ? [] : [scope.id],
  };
}

function lookup(db: Database, scope: InboxScope, uuid: string) {
  const read = () => {
    const { sql, params } = visibleMessages(db, scope);
    return db
      .query<{ project_id: string | null }, Array<string>>(
        `SELECT project_id FROM (${sql}) WHERE uuid=?`,
      )
      .get(...params, uuid);
  };
  return db.inTransaction ? read() : db.transaction(read)();
}
export function messageProjectId(db: Database, uuid: string) {
  return lookup(db, { kind: "owner" }, uuid)?.project_id ?? null;
}
export function visibleMessage(db: Database, scope: InboxScope, uuid: string) {
  return !!lookup(db, scope, uuid);
}
