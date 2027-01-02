-- #399 (section 4.4): sender blocks decided in intake before any mailbox copy exists. One row per
-- blocked address or domain at instance, project (slug) or mailbox (uuid) scope. The hits journal
-- keeps a snapshot of the rule that fired, so deleting a block does not rewrite the journal.
-- Idempotent for upgrade tests that rewind user_version.
CREATE TABLE IF NOT EXISTS inbox_sender_blocks (
 id INTEGER PRIMARY KEY,
 scope_kind TEXT NOT NULL CHECK(scope_kind IN ('instance','project','mailbox')),
 scope_id TEXT NOT NULL DEFAULT '',
 kind TEXT NOT NULL CHECK(kind IN ('address','domain')),
 value TEXT NOT NULL,
 source_message TEXT NOT NULL DEFAULT '',
 expires_at TEXT,
 created_at TEXT NOT NULL,
 UNIQUE(scope_kind,scope_id,kind,value)
);
CREATE INDEX IF NOT EXISTS inbox_sender_blocks_scope ON inbox_sender_blocks(scope_kind,scope_id,id);
CREATE TABLE IF NOT EXISTS inbox_sender_block_hits (
 id INTEGER PRIMARY KEY,
 block_id INTEGER REFERENCES inbox_sender_blocks(id) ON DELETE SET NULL,
 kind TEXT NOT NULL,
 value TEXT NOT NULL,
 scope_kind TEXT NOT NULL,
 scope_id TEXT NOT NULL DEFAULT '',
 ses_id TEXT NOT NULL,
 matched_source TEXT NOT NULL CHECK(matched_source IN ('envelope','from')),
 matched_address TEXT NOT NULL,
 created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_sender_block_hits_block ON inbox_sender_block_hits(block_id,id);
CREATE INDEX IF NOT EXISTS inbox_sender_block_hits_created ON inbox_sender_block_hits(created_at,id);
