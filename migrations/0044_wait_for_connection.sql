-- B193b (D216): durable wait-for-connection retry tracking for sends and campaigns.
-- Only a message that provably never got an SMTP connection (never started on a lane) enters these
-- tables, bounded at five total wait attempts (four requeues with 1/2/4/8 s backoff). Idempotent
-- for upgrade tests that rewind user_version.
CREATE TABLE IF NOT EXISTS send_waits (
  send_id INTEGER PRIMARY KEY REFERENCES sends(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS campaign_wait_queue (
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE ON UPDATE CASCADE,
  subscriber_id INTEGER NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE ON UPDATE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  PRIMARY KEY (campaign_id, subscriber_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_campaign_wait_queue_due
  ON campaign_wait_queue(campaign_id, next_attempt_at, subscriber_id);
