-- Created before the shared inbox DDL. Keep the first replay stable through VACUUM.
CREATE TABLE IF NOT EXISTS inbox_replays (
 replay_id INTEGER PRIMARY KEY,
 mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE,
 source_key TEXT NOT NULL, message_id INTEGER NOT NULL REFERENCES inbox_messages ON DELETE CASCADE,
 UNIQUE(mailbox_id,source_key)
);
CREATE TABLE IF NOT EXISTS inbox_origin_defaults (
 origin TEXT PRIMARY KEY NOT NULL,
 mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS inbox_message_state (
 message_id INTEGER PRIMARY KEY REFERENCES inbox_messages ON DELETE CASCADE,
 folder TEXT NOT NULL CHECK(folder IN ('inbox','archive','spam','trash')),
 trashed_at TEXT, spam_trash INTEGER NOT NULL, is_starred INTEGER NOT NULL,
 evidence TEXT NOT NULL DEFAULT 'unknown' CHECK(evidence IN ('unknown','complete','conflicting'))
);
CREATE INDEX IF NOT EXISTS inbox_message_expiry ON inbox_message_state(trashed_at) WHERE trashed_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS inbox_evidence_revision (
 id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL
);
INSERT OR IGNORE INTO inbox_evidence_revision VALUES(1,0);

CREATE TABLE IF NOT EXISTS inbox_evidence_sources (
 id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES inbox_messages ON DELETE CASCADE,
 origin TEXT NOT NULL, reason TEXT NOT NULL, source TEXT NOT NULL, digest TEXT,
 state TEXT NOT NULL CHECK(state IN ('unknown','complete','conflicting')), matches TEXT NOT NULL,
 UNIQUE(message_id,origin,source,state,matches)
);
CREATE TABLE IF NOT EXISTS inbox_matches (
 message_id INTEGER NOT NULL REFERENCES inbox_messages ON DELETE CASCADE,
 domain TEXT NOT NULL, address TEXT NOT NULL,
 PRIMARY KEY(message_id,domain,address)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS inbox_matches_domain ON inbox_matches(domain,message_id);

-- Every composition has at most one source. The original AUTOINCREMENT id
-- remains unambiguous after deletion, even if a client later reuses a UUID.
CREATE TABLE IF NOT EXISTS inbox_composition_roots (
 message_id INTEGER PRIMARY KEY REFERENCES inbox_messages ON DELETE CASCADE,
 original_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_compositions_by_original ON inbox_composition_roots(original_id);

-- Historical hold references survive project deletion and slug reuse.
CREATE TABLE IF NOT EXISTS inbox_mailbox_origins (
 mailbox_id INTEGER PRIMARY KEY REFERENCES inbox_mailboxes ON DELETE CASCADE,
 origin TEXT NOT NULL, slug TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_origin_mailboxes ON inbox_mailbox_origins(origin);

-- Only verified offline staging writes this marker. Legacy instances retain an empty table.
CREATE TABLE IF NOT EXISTS inbox_generation (
 id INTEGER PRIMARY KEY CHECK(id=1),
 generation TEXT NOT NULL CHECK(length(trim(generation))>0)
);

-- Delayed intake needs the latest change even after unassignment or project deletion.
CREATE TABLE IF NOT EXISTS domain_changes (
 domain TEXT PRIMARY KEY NOT NULL,
 changed_at TEXT NOT NULL
) WITHOUT ROWID;
INSERT OR IGNORE INTO domain_changes
 SELECT domain, strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM domain_mappings;
