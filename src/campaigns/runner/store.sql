-- Adapted from listmonk queries/campaigns.sql (next-campaigns, get-running-campaign,
-- update-campaign-counts, update-campaign-status) at 6fcd95f, with a lease and a
-- per-subscriber delivery claim (docs/design/04-sending.md#campaigns).

-- name: due-campaigns
-- Running campaigns, and scheduled ones whose send_at has passed, that no runner holds.
SELECT id FROM campaigns
WHERE (status = 'running' OR (status = 'scheduled' AND send_at IS NOT NULL AND send_at <= ?1))
  AND (runner_lease IS NULL OR runner_lease_until IS NULL OR runner_lease_until <= ?1)
ORDER BY id;

-- name: acquire-campaign
UPDATE campaigns SET runner_lease = ?2, runner_lease_until = ?3
WHERE id = ?1
  AND (status = 'running' OR (status = 'scheduled' AND send_at IS NOT NULL AND send_at <= ?4))
  AND (runner_lease IS NULL OR runner_lease_until IS NULL OR runner_lease_until <= ?4)
RETURNING id, uuid, type, name, subject, from_email, body, altbody, content_type, headers,
  attribs, messenger, template_id, status, last_subscriber_id, max_subscriber_id,
  runner_generation;

-- name: campaign-list-ids
SELECT list_id FROM campaign_lists WHERE campaign_id = ? AND list_id IS NOT NULL ORDER BY id;

-- name: campaign-media-ids
-- attachMedia: media deleted since has a NULL ID and is no longer attached (next-campaigns).
SELECT media_id FROM campaign_media WHERE campaign_id = ? AND media_id IS NOT NULL ORDER BY rowid;

-- name: start-campaign
-- next-campaigns: to_send and max_subscriber_id for every pickup; a scheduled campaign runs.
UPDATE campaigns SET to_send = ?2, max_subscriber_id = ?3,
  status = (CASE WHEN status != 'running' THEN 'running' ELSE status END),
  started_at = COALESCE(started_at, ?4)
WHERE id = ?1 AND runner_lease = ?5
RETURNING last_subscriber_id, max_subscriber_id;

-- name: renew-lease
UPDATE campaigns SET runner_lease_until = ?3 WHERE id = ?1 AND runner_lease = ?2;

-- name: release-lease
UPDATE campaigns SET runner_lease = NULL, runner_lease_until = NULL
WHERE id = ?1 AND runner_lease = ?2;

-- name: campaign-run-state
SELECT status, runner_lease, runner_generation, last_subscriber_id, max_subscriber_id
FROM campaigns WHERE id = ?;

-- name: advance-cursor
UPDATE campaigns SET last_subscriber_id = MAX(last_subscriber_id, ?2), updated_at = ?3
WHERE id = ?1 AND runner_lease = ?4;

-- name: rewind-cursor
UPDATE campaigns SET last_subscriber_id = ?3, updated_at = ?4
WHERE id = ?1 AND runner_lease = ?2 AND last_subscriber_id > ?3;

-- name: add-sent
UPDATE campaigns SET sent = sent + ?2, updated_at = ?3 WHERE id = ?1 AND runner_lease = ?4;

-- name: claim-delivery
INSERT INTO campaign_deliveries (campaign_id, subscriber_id, status, at)
VALUES (?1, ?2, 'claimed', ?3) ON CONFLICT DO NOTHING;

-- name: set-delivery
-- Stores the skip reason (B116, D131) or failure reason (B193b, D216), NULL otherwise.
UPDATE campaign_deliveries SET status = ?3, at = ?4, reason = ?5
WHERE campaign_id = ?1 AND subscriber_id = ?2 AND status = 'claimed'
  AND EXISTS (SELECT 1 FROM campaigns WHERE id = ?1 AND runner_lease = ?6);

-- name: unclaim-delivery
DELETE FROM campaign_deliveries
WHERE campaign_id = ?1 AND subscriber_id = ?2 AND status = 'claimed'
  AND EXISTS (SELECT 1 FROM campaigns WHERE id = ?1 AND runner_lease = ?3);

-- name: abandoned-deliveries
-- Claims a stopped runner left without an outcome: a crash after the cursor commit.
SELECT COUNT(*) AS count, MIN(subscriber_id) AS first, MAX(subscriber_id) AS last
FROM campaign_deliveries WHERE campaign_id = ? AND status = 'claimed';

-- name: claimed-campaigns
-- Campaigns with claims still waiting for an outcome, whatever their status.
SELECT DISTINCT d.campaign_id AS id, c.name AS name
FROM campaign_deliveries d JOIN campaigns c ON c.id = d.campaign_id
WHERE d.status = 'claimed' ORDER BY d.campaign_id;

-- name: mark-abandoned
-- The message may have gone out at any time up to now: the cap counts it from now.
UPDATE campaign_deliveries SET status = 'unknown', at = ?2 WHERE campaign_id = ?1 AND status = 'claimed';

-- name: finish-campaign
UPDATE campaigns SET status = 'finished', updated_at = ?2
WHERE id = ?1 AND status IN ('running', 'scheduled');

-- name: pause-campaign
-- The runner's own pause (error threshold, missing attachments): only the run it holds.
UPDATE campaigns SET status = 'paused', updated_at = ?2
WHERE id = ?1 AND status = 'running' AND runner_lease = ?3 AND runner_generation = ?4;

-- name: cancel-campaign
UPDATE campaigns SET status = 'cancelled', updated_at = ?2
WHERE id = ?1 AND status IN ('running', 'scheduled');

-- name: last-delivery
-- The latest campaign delivery that counts toward the marketing frequency cap, and whether
-- a claim is still outstanding (a reservation whatever its age).
-- One idx_campaign_deliveries_subscriber seek per status, not a scan of the history.
SELECT (SELECT MAX(at) FROM (
    SELECT (SELECT MAX(at) FROM campaign_deliveries WHERE subscriber_id = ?1 AND status = 'claimed') AS at
    UNION ALL SELECT (SELECT MAX(at) FROM campaign_deliveries WHERE subscriber_id = ?1 AND status = 'sent')
    UNION ALL SELECT (SELECT MAX(at) FROM campaign_deliveries WHERE subscriber_id = ?1 AND status = 'unknown')
  )) AS at,
  EXISTS (SELECT 1 FROM campaign_deliveries WHERE subscriber_id = ?1 AND status = 'claimed') AS outstanding;

-- name: campaign-counts
SELECT id, name, status, sent, to_send, runner_generation FROM campaigns WHERE id = ?;

-- name: due-wait-queue
SELECT subscriber_id, attempts FROM campaign_wait_queue
WHERE campaign_id = ?1 AND next_attempt_at <= ?2
ORDER BY next_attempt_at, subscriber_id
LIMIT ?3;

-- name: dequeue-wait
DELETE FROM campaign_wait_queue WHERE campaign_id = ?1 AND subscriber_id = ?2;

-- name: enqueue-wait
INSERT INTO campaign_wait_queue (campaign_id, subscriber_id, attempts, next_attempt_at)
VALUES (?1, ?2, ?3, ?4)
ON CONFLICT (campaign_id, subscriber_id) DO UPDATE SET
  attempts = excluded.attempts,
  next_attempt_at = excluded.next_attempt_at;

-- name: next-wait-at
SELECT MIN(next_attempt_at) AS at FROM campaign_wait_queue WHERE campaign_id = ?1;

-- name: is-waiting
SELECT 1 AS waiting FROM campaign_wait_queue WHERE campaign_id = ?1 AND subscriber_id = ?2;

-- name: clear-wait-queue
DELETE FROM campaign_wait_queue WHERE campaign_id = ?1;
