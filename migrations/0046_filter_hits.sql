-- #401 (section 4.4): antispam rule hits recorded on a received message, shadow and enforce alike.
-- One row per rule that fired at delivery; the mode says whether it moved the mail or only noted
-- that it would have. Idempotent for upgrade tests that rewind user_version.
CREATE TABLE IF NOT EXISTS inbox_filter_hits (
 id INTEGER PRIMARY KEY,
 message_id INTEGER NOT NULL REFERENCES inbox_messages ON DELETE CASCADE,
 rule TEXT NOT NULL,
 mode TEXT NOT NULL CHECK(mode IN ('shadow','enforce')),
 action TEXT NOT NULL CHECK(action IN ('spam','archive-no-push')),
 reason TEXT NOT NULL,
 created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_filter_hits_message ON inbox_filter_hits(message_id,id);
CREATE INDEX IF NOT EXISTS inbox_filter_hits_rule ON inbox_filter_hits(rule,id);
