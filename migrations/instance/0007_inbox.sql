CREATE TABLE IF NOT EXISTS inbox_intake (
 id INTEGER PRIMARY KEY, ses_id TEXT UNIQUE NOT NULL, bucket TEXT NOT NULL, object_key TEXT NOT NULL,
 recipients_json TEXT NOT NULL DEFAULT '[]', verdicts_json TEXT NOT NULL DEFAULT '{}',
 from_address TEXT NOT NULL DEFAULT '', from_name TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '',
 source TEXT NOT NULL CHECK(source IN ('sns','sweep')),
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','unrouted','delivered','kept','done','failed')),
 discarded INTEGER NOT NULL DEFAULT 0, repair TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, lease_until TEXT, error TEXT NOT NULL DEFAULT '',
 received_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(bucket,object_key)
);
CREATE INDEX IF NOT EXISTS inbox_due ON inbox_intake(state,next_attempt_at,id);
CREATE INDEX IF NOT EXISTS inbox_waiting ON inbox_intake(state,received_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS inbox_done ON inbox_intake(updated_at) WHERE state='done';
CREATE INDEX IF NOT EXISTS inbox_repair_due ON inbox_intake(next_attempt_at,id) WHERE state='kept' AND repair='queued';
CREATE INDEX IF NOT EXISTS inbox_expire_kept ON inbox_intake(updated_at,id) WHERE state='kept';
CREATE INDEX IF NOT EXISTS inbox_repair_waiting ON inbox_intake(state,error) WHERE state='kept' AND error='repair';
CREATE INDEX IF NOT EXISTS inbox_kept ON inbox_intake(id) WHERE state='kept';
CREATE TABLE IF NOT EXISTS inbox_retired_addresses (
 digest TEXT PRIMARY KEY, changed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_retired_at ON inbox_retired_addresses(changed_at);
CREATE TABLE IF NOT EXISTS inbox_sweep_failure (
 id INTEGER PRIMARY KEY CHECK(id=1), since TEXT NOT NULL, remind_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_vapid_key (
 id INTEGER PRIMARY KEY CHECK(id=1), public_key TEXT NOT NULL, private_key_jwk TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
 id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL, endpoint TEXT UNIQUE NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
 label TEXT NOT NULL, created_at TEXT NOT NULL, last_success_at TEXT, last_error TEXT, failures INTEGER NOT NULL DEFAULT 0,
 vapid_key TEXT NOT NULL DEFAULT '', expired INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS push_outbox (
 id INTEGER PRIMARY KEY AUTOINCREMENT, subscription_id INTEGER NOT NULL REFERENCES push_subscriptions ON DELETE CASCADE,
 project TEXT NOT NULL, dedupe TEXT NOT NULL, payload_json TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL,
 lease_until TEXT, expires_at TEXT NOT NULL, UNIQUE(subscription_id,dedupe)
);
CREATE INDEX IF NOT EXISTS push_due ON push_outbox(subscription_id,next_attempt_at,id);
CREATE INDEX IF NOT EXISTS push_expiry ON push_outbox(expires_at);
