-- #412 (section 4.4): per-mailbox sender volume counters for the volume rules. One row per
-- sender address or domain with an open 24-hour window: delivery counts judged mail here, and
-- the window restarts on the first judged message after it expires. Idempotent for upgrade
-- tests that rewind user_version.
CREATE TABLE IF NOT EXISTS inbox_filter_volume (
 mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN ('address','domain')),
 key TEXT NOT NULL,
 window_start TEXT NOT NULL,
 count INTEGER NOT NULL,
 PRIMARY KEY(mailbox_id,kind,key)
);
