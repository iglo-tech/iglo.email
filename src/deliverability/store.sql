-- Native (B191, D207): the SES message log. Timestamps are ISO 8601 UTC text, so ranges compare as text.
-- name: message-insert
INSERT INTO ses_messages (ses_id, message_id, kind, send_uuid, campaign_uuid, subscriber_uuid,
  recipient, recipient_domain, sender_domain, subject, sent_at, send_seen, updated_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
ON CONFLICT (ses_id) DO NOTHING;
-- name: message-send-seen
UPDATE ses_messages SET send_seen = 1, updated_at = ?2 WHERE id = ?1 AND send_seen = 0;
-- name: message-by-ses-id
SELECT id, status, bounce_type FROM ses_messages WHERE ses_id = ?;
-- name: event-insert
INSERT INTO ses_events (message_id, type, occurred_at, received_at, detail) VALUES (?, ?, ?, ?, ?);
-- name: message-outcome
-- ?2 the new status when it outranks the stored one (the caller decides), else the stored one.
UPDATE ses_messages SET status = ?2, bounce_type = coalesce(?3, bounce_type),
  delivered_at = coalesce(delivered_at, ?4), delayed_at = coalesce(?5, delayed_at),
  bounced_at = coalesce(bounced_at, ?6), complained_at = coalesce(complained_at, ?7),
  rejected_at = coalesce(rejected_at, ?8), failed_at = coalesce(failed_at, ?9), updated_at = ?10
WHERE id = ?1;
-- name: send-engagement
-- Own tracking's open (?2 = 1) or click (?3 = 1) of a send's message.
UPDATE ses_messages SET
  opens = opens + ?2, opened_at = CASE WHEN ?2 > 0 THEN coalesce(opened_at, ?4) ELSE opened_at END,
  clicks = clicks + ?3, clicked_at = CASE WHEN ?3 > 0 THEN coalesce(clicked_at, ?4) ELSE clicked_at END,
  updated_at = ?4
WHERE send_uuid = ?1;
-- name: delivery-engagement
UPDATE ses_messages SET
  opens = opens + ?3, opened_at = CASE WHEN ?3 > 0 THEN coalesce(opened_at, ?5) ELSE opened_at END,
  clicks = clicks + ?4, clicked_at = CASE WHEN ?4 > 0 THEN coalesce(clicked_at, ?5) ELSE clicked_at END,
  updated_at = ?5
WHERE campaign_uuid = ?1 AND subscriber_uuid = ?2;
-- name: totals
SELECT coalesce(sum(send_seen), 0) AS sent,
  coalesce(sum(send_seen AND delivered_at IS NOT NULL), 0) AS delivered,
  coalesce(sum(send_seen AND opened_at IS NOT NULL), 0) AS opened,
  coalesce(sum(send_seen AND clicked_at IS NOT NULL), 0) AS clicked,
  coalesce(sum(send_seen AND bounce_type = 'hard'), 0) AS hard_bounced,
  coalesce(sum(send_seen AND bounce_type = 'soft'), 0) AS soft_bounced,
  coalesce(sum(send_seen AND complained_at IS NOT NULL), 0) AS complained,
  count(rejected_at) AS rejected,
  coalesce(sum(send_seen AND delayed_at IS NOT NULL), 0) AS delayed,
  count(failed_at) AS failed
FROM ses_messages WHERE sent_at >= ?1 AND sent_at < ?2 AND (?3 = '' OR kind = ?3);
-- name: series
SELECT substr(sent_at, 1, ?4) AS bucket, coalesce(sum(send_seen), 0) AS sent,
  coalesce(sum(send_seen AND delivered_at IS NOT NULL), 0) AS delivered,
  coalesce(sum(send_seen AND opened_at IS NOT NULL), 0) AS opened,
  coalesce(sum(send_seen AND clicked_at IS NOT NULL), 0) AS clicked,
  coalesce(sum(send_seen AND bounce_type IS NOT NULL), 0) AS bounced,
  coalesce(sum(send_seen AND complained_at IS NOT NULL), 0) AS complained
FROM ses_messages WHERE sent_at >= ?1 AND sent_at < ?2 AND (?3 = '' OR kind = ?3)
GROUP BY bucket ORDER BY bucket;
-- name: by-recipient-domain
SELECT recipient_domain AS domain, coalesce(sum(send_seen), 0) AS sent,
  coalesce(sum(send_seen AND delivered_at IS NOT NULL), 0) AS delivered,
  coalesce(sum(send_seen AND opened_at IS NOT NULL), 0) AS opened,
  coalesce(sum(send_seen AND bounce_type = 'hard'), 0) AS hard_bounced,
  coalesce(sum(send_seen AND bounce_type = 'soft'), 0) AS soft_bounced,
  coalesce(sum(send_seen AND complained_at IS NOT NULL), 0) AS complained,
  coalesce(sum(send_seen AND delayed_at IS NOT NULL), 0) AS delayed
FROM ses_messages WHERE sent_at >= ?1 AND sent_at < ?2 AND (?3 = '' OR kind = ?3)
GROUP BY recipient_domain ORDER BY sent DESC, domain LIMIT ?4;
-- name: by-sender-domain
SELECT sender_domain AS domain, coalesce(sum(send_seen), 0) AS sent,
  coalesce(sum(send_seen AND delivered_at IS NOT NULL), 0) AS delivered,
  coalesce(sum(send_seen AND opened_at IS NOT NULL), 0) AS opened,
  coalesce(sum(send_seen AND bounce_type = 'hard'), 0) AS hard_bounced,
  coalesce(sum(send_seen AND bounce_type = 'soft'), 0) AS soft_bounced,
  coalesce(sum(send_seen AND complained_at IS NOT NULL), 0) AS complained,
  coalesce(sum(send_seen AND delayed_at IS NOT NULL), 0) AS delayed
FROM ses_messages WHERE sent_at >= ?1 AND sent_at < ?2 AND (?3 = '' OR kind = ?3)
GROUP BY sender_domain ORDER BY sent DESC, domain LIMIT ?4;
-- name: messages-count
SELECT count(*) AS total FROM ses_messages
WHERE sent_at >= ?1 AND sent_at < ?2 AND (?3 = '' OR kind = ?3) AND (?4 = '' OR status = ?4)
  AND (?5 = '' OR instr(recipient, ?5) > 0 OR instr(lower(subject), ?5) > 0);
-- name: messages-page
SELECT id, ses_id, message_id, kind, send_uuid, campaign_uuid, recipient, sender_domain, subject,
  sent_at, status, bounce_type, delivered_at, opened_at, clicked_at, bounced_at, complained_at,
  rejected_at, delayed_at, failed_at, opens, clicks
FROM ses_messages
WHERE sent_at >= ?1 AND sent_at < ?2 AND (?3 = '' OR kind = ?3) AND (?4 = '' OR status = ?4)
  AND (?5 = '' OR instr(recipient, ?5) > 0 OR instr(lower(subject), ?5) > 0)
ORDER BY sent_at DESC, id DESC LIMIT ?6 OFFSET ?7;
-- name: messages-after
-- The export's keyset walk: the rows after (?6, ?7) in the page order.
SELECT id, ses_id, message_id, kind, send_uuid, campaign_uuid, recipient, sender_domain, subject,
  sent_at, status, bounce_type, delivered_at, opened_at, clicked_at, bounced_at, complained_at,
  rejected_at, delayed_at, failed_at, opens, clicks
FROM ses_messages
WHERE sent_at >= ?1 AND sent_at < ?2 AND (?3 = '' OR kind = ?3) AND (?4 = '' OR status = ?4)
  AND (?5 = '' OR instr(recipient, ?5) > 0 OR instr(lower(subject), ?5) > 0)
  AND (sent_at < ?6 OR (sent_at = ?6 AND id < ?7))
ORDER BY sent_at DESC, id DESC LIMIT ?8;
-- name: message-get
SELECT id, ses_id, message_id, kind, send_uuid, campaign_uuid, recipient, sender_domain, subject,
  sent_at, status, bounce_type, delivered_at, opened_at, clicked_at, bounced_at, complained_at,
  rejected_at, delayed_at, failed_at, opens, clicks
FROM ses_messages WHERE id = ?;
-- name: message-events
SELECT type, occurred_at, received_at, detail FROM ses_events WHERE message_id = ?
ORDER BY occurred_at, id LIMIT 500;
-- name: recipient-messages
SELECT id, ses_id, message_id, kind, send_uuid, campaign_uuid, recipient, sender_domain, subject,
  sent_at, status, bounce_type, delivered_at, opened_at, clicked_at, bounced_at, complained_at,
  rejected_at, delayed_at, failed_at, opens, clicks
FROM ses_messages WHERE recipient = ? ORDER BY sent_at DESC, id DESC LIMIT ?;
-- name: recipient-totals
SELECT coalesce(sum(send_seen), 0) AS sent,
  coalesce(sum(send_seen AND delivered_at IS NOT NULL), 0) AS delivered,
  coalesce(sum(send_seen AND opened_at IS NOT NULL), 0) AS opened,
  coalesce(sum(send_seen AND clicked_at IS NOT NULL), 0) AS clicked,
  coalesce(sum(send_seen AND bounce_type = 'hard'), 0) AS hard_bounced,
  coalesce(sum(send_seen AND bounce_type = 'soft'), 0) AS soft_bounced,
  coalesce(sum(send_seen AND complained_at IS NOT NULL), 0) AS complained,
  count(rejected_at) AS rejected,
  coalesce(sum(send_seen AND delayed_at IS NOT NULL), 0) AS delayed,
  count(failed_at) AS failed
FROM ses_messages WHERE recipient = ?;
-- name: problem-recipients
-- A recipient with a hard bounce or a complaint, or two soft bounces, in the range.
SELECT recipient, coalesce(sum(send_seen), 0) AS sent, coalesce(sum(bounce_type = 'hard'), 0) AS hard_bounced,
  coalesce(sum(bounce_type = 'soft'), 0) AS soft_bounced, count(complained_at) AS complained,
  max(coalesce(complained_at, bounced_at, sent_at)) AS last_problem_at
FROM ses_messages WHERE sent_at >= ?1 AND sent_at < ?2 AND recipient <> ''
GROUP BY recipient
HAVING sum(bounce_type = 'hard') > 0 OR count(complained_at) > 0 OR sum(bounce_type = 'soft') >= 2
ORDER BY last_problem_at DESC, recipient LIMIT ?3;
-- name: last-event
SELECT max(received_at) AS at FROM ses_events;
-- name: window
SELECT count(*) AS sent, coalesce(sum(bounce_type = 'hard'), 0) AS hard_bounced,
  count(complained_at) AS complained
FROM ses_messages WHERE sent_at >= ?1 AND sent_at < ?2 AND send_seen = 1;
-- name: alerts
SELECT metric, raised_at FROM ses_alerts;
-- name: alert-raise
INSERT INTO ses_alerts (metric, raised_at) VALUES (?, ?) ON CONFLICT (metric) DO NOTHING;
-- name: alert-clear
DELETE FROM ses_alerts WHERE metric = ?;
-- name: forget-events
DELETE FROM ses_events WHERE message_id IN
  (SELECT id FROM ses_messages WHERE recipient IN (SELECT value FROM json_each(?)));
-- name: forget
DELETE FROM ses_messages WHERE recipient IN (SELECT value FROM json_each(?));
-- name: purge-page
SELECT id FROM ses_messages WHERE sent_at < ?1 ORDER BY sent_at, id LIMIT ?2;
-- name: purge-events
DELETE FROM ses_events WHERE message_id IN (SELECT value FROM json_each(?));
-- name: purge-messages
DELETE FROM ses_messages WHERE id IN (SELECT value FROM json_each(?));
