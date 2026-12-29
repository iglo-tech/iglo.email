-- B193c: covering partial indexes for counting and paging a campaign's failed and unknown
-- deliveries without scanning sent deliveries. Idempotent for upgrade tests that rewind user_version.
CREATE INDEX IF NOT EXISTS idx_campaign_deliveries_failed
  ON campaign_deliveries(campaign_id, subscriber_id, reason, at)
  WHERE status = 'failed';

CREATE INDEX IF NOT EXISTS idx_campaign_deliveries_unknown
  ON campaign_deliveries(campaign_id, subscriber_id, reason, at)
  WHERE status = 'unknown';
