-- #402 (section 4.4): sender rules gain an action. Existing rows are blocks (drop) as before; a
-- mute files matching copies in archive instead. The rule identity gains the action, so a block and
-- a mute for the same sender at the same scope coexist and intake precedence decides between them.
-- Both tables are rebuilt (SQLite cannot change a UNIQUE constraint, and the hits journal keeps the
-- action snapshot of the rule that fired, and the mailbox of the copy it dropped or muted). The copy lists name the pre-0014 columns and write the
-- literal 'block', which is exact on the real 13 -> 14 path (no mute rows can exist yet; ids and
-- journal linkage are preserved). It also keeps the rebuild runnable when upgrade tests rewind
-- user_version and run it again — but on such an artificial rerun every rule is copied as block:
-- a mute becomes a block (mail that would only have been muted is dropped) and, where a block and
-- a mute coexist for one sender and scope, the mute row is dropped by the wider unique key. That
-- loss is confined to the rewind path; no production upgrade runs this twice. The hits table is
-- rebuilt referencing the new blocks table first, so dropping the old parent cannot null out
-- journal rows through ON DELETE SET NULL.
CREATE TABLE IF NOT EXISTS inbox_sender_blocks_new (
 id INTEGER PRIMARY KEY,
 scope_kind TEXT NOT NULL CHECK(scope_kind IN ('instance','project','mailbox')),
 scope_id TEXT NOT NULL DEFAULT '',
 kind TEXT NOT NULL CHECK(kind IN ('address','domain')),
 value TEXT NOT NULL,
 action TEXT NOT NULL DEFAULT 'block' CHECK(action IN ('block','mute')),
 source_message TEXT NOT NULL DEFAULT '',
 expires_at TEXT,
 created_at TEXT NOT NULL,
 UNIQUE(scope_kind,scope_id,kind,value,action)
);
INSERT OR IGNORE INTO inbox_sender_blocks_new(id,scope_kind,scope_id,kind,value,action,source_message,expires_at,created_at)
SELECT id,scope_kind,scope_id,kind,value,'block',source_message,expires_at,created_at FROM inbox_sender_blocks;
CREATE TABLE IF NOT EXISTS inbox_sender_block_hits_new (
 id INTEGER PRIMARY KEY,
 block_id INTEGER REFERENCES inbox_sender_blocks_new(id) ON DELETE SET NULL,
 kind TEXT NOT NULL,
 value TEXT NOT NULL,
 action TEXT NOT NULL DEFAULT 'block' CHECK(action IN ('block','mute')),
 scope_kind TEXT NOT NULL,
 scope_id TEXT NOT NULL DEFAULT '',
 ses_id TEXT NOT NULL,
 mailbox TEXT NOT NULL DEFAULT '',
 matched_source TEXT NOT NULL CHECK(matched_source IN ('envelope','from')),
 matched_address TEXT NOT NULL,
 created_at TEXT NOT NULL
);
INSERT OR IGNORE INTO inbox_sender_block_hits_new(id,block_id,kind,value,action,scope_kind,scope_id,ses_id,matched_source,matched_address,created_at)
SELECT h.id,h.block_id,h.kind,h.value,'block',h.scope_kind,h.scope_id,h.ses_id,h.matched_source,h.matched_address,h.created_at
FROM inbox_sender_block_hits h
WHERE h.block_id IS NULL OR EXISTS(SELECT 1 FROM inbox_sender_blocks_new b WHERE b.id=h.block_id);
DROP TABLE inbox_sender_block_hits;
DROP TABLE inbox_sender_blocks;
ALTER TABLE inbox_sender_blocks_new RENAME TO inbox_sender_blocks;
ALTER TABLE inbox_sender_block_hits_new RENAME TO inbox_sender_block_hits;
CREATE INDEX IF NOT EXISTS inbox_sender_blocks_scope ON inbox_sender_blocks(scope_kind,scope_id,id);
CREATE INDEX IF NOT EXISTS inbox_sender_block_hits_block ON inbox_sender_block_hits(block_id,id);
CREATE INDEX IF NOT EXISTS inbox_sender_block_hits_created ON inbox_sender_block_hits(created_at,id);
