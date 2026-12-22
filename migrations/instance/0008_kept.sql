CREATE TABLE IF NOT EXISTS inbox_intake_next (
 id INTEGER PRIMARY KEY, ses_id TEXT UNIQUE NOT NULL, bucket TEXT NOT NULL, object_key TEXT NOT NULL,
 recipients_json TEXT NOT NULL DEFAULT '[]', verdicts_json TEXT NOT NULL DEFAULT '{}',
 from_address TEXT NOT NULL DEFAULT '', from_name TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '',
 source TEXT NOT NULL CHECK(source IN ('sns','sweep')),
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','unrouted','delivered','kept','done','failed')),
 attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, lease_until TEXT, error TEXT NOT NULL DEFAULT '',
 received_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(bucket,object_key)
);
INSERT INTO inbox_intake_next SELECT * FROM inbox_intake;
DROP TABLE inbox_intake;
ALTER TABLE inbox_intake_next RENAME TO inbox_intake;
CREATE INDEX IF NOT EXISTS inbox_due ON inbox_intake(state,next_attempt_at,id);
CREATE INDEX IF NOT EXISTS inbox_waiting ON inbox_intake(state,received_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS inbox_done ON inbox_intake(updated_at) WHERE state='done';
CREATE INDEX IF NOT EXISTS inbox_expire_kept ON inbox_intake(updated_at,id) WHERE state='kept';
CREATE INDEX IF NOT EXISTS inbox_kept ON inbox_intake(id) WHERE state='kept';
CREATE TABLE IF NOT EXISTS inbox_sweep_failure (
 id INTEGER PRIMARY KEY CHECK(id=1), since TEXT NOT NULL, remind_at TEXT NOT NULL
);
