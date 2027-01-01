-- #403 (section 4.4): fingerprints of messages a user reported as spam by hand. One row per
-- distinct template: the sender address and domain, the normalized subject and the hash of the
-- normalized body text. The spam-memory rule matches later deliveries against these rows and
-- counts the hit on the sample it picked. In the shared database this table is the instance's
-- one memory; in a project database it is that project's own. Idempotent for upgrade tests
-- that rewind user_version.
CREATE TABLE IF NOT EXISTS inbox_spam_samples (
 id INTEGER PRIMARY KEY,
 address TEXT NOT NULL,
 domain TEXT NOT NULL,
 subject TEXT NOT NULL,
 body_hash TEXT NOT NULL,
 hits INTEGER NOT NULL DEFAULT 0,
 last_hit_at TEXT,
 created_at TEXT NOT NULL,
 UNIQUE(address,subject,body_hash)
);
CREATE INDEX IF NOT EXISTS inbox_spam_samples_domain ON inbox_spam_samples(domain,subject,body_hash);
-- Who stands by a sample: a project's id, or '' for the owner and for a project's own database.
-- "Not spam" in one project must not lift what another one reported.
CREATE TABLE IF NOT EXISTS inbox_spam_sample_reports (
 sample_id INTEGER NOT NULL REFERENCES inbox_spam_samples(id) ON DELETE CASCADE,
 reporter TEXT NOT NULL,
 PRIMARY KEY(sample_id,reporter)
) WITHOUT ROWID;
