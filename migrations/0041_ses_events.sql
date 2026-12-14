-- B191 (D207): the SES message log. One row per message SES reported (its `mail.messageId`), with
-- the outcome SES reported and the opens and clicks iglo.email's own tracking recorded for it, and
-- each SES event under it. Idempotent, like 39 and 40. Owned by src/deliverability.
CREATE TABLE IF NOT EXISTS ses_messages (
  id INTEGER PRIMARY KEY,
  ses_id TEXT NOT NULL UNIQUE,
  message_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('campaign', 'tx', 'sequence', 'test')),
  send_uuid TEXT,
  campaign_uuid TEXT,
  subscriber_uuid TEXT,
  recipient TEXT NOT NULL DEFAULT '',
  recipient_domain TEXT NOT NULL DEFAULT '',
  sender_domain TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  sent_at TEXT NOT NULL,
  send_seen INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'sent'
    CHECK (status IN ('sent', 'delayed', 'delivered', 'failed', 'rejected', 'bounced', 'complained')),
  bounce_type TEXT CHECK (bounce_type IN ('hard', 'soft')),
  delivered_at TEXT,
  delayed_at TEXT,
  bounced_at TEXT,
  complained_at TEXT,
  rejected_at TEXT,
  failed_at TEXT,
  opened_at TEXT,
  clicked_at TEXT,
  opens INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ses_messages_sent ON ses_messages (sent_at, id);
CREATE INDEX IF NOT EXISTS idx_ses_messages_recipient ON ses_messages (recipient, sent_at);
-- Own tracking finds the message of a send, or of a campaign delivery.
CREATE INDEX IF NOT EXISTS idx_ses_messages_send ON ses_messages (send_uuid) WHERE send_uuid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ses_messages_delivery ON ses_messages (campaign_uuid, subscriber_uuid)
  WHERE campaign_uuid IS NOT NULL;
CREATE TABLE IF NOT EXISTS ses_events (
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES ses_messages (id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_ses_events_message ON ses_events (message_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_ses_events_received ON ses_events (received_at);
-- Whether a reputation warning is raised, so `reputation.warning` is queued once per crossing.
CREATE TABLE IF NOT EXISTS ses_alerts (
  metric TEXT PRIMARY KEY CHECK (metric IN ('bounce', 'complaint')),
  raised_at TEXT NOT NULL
);
