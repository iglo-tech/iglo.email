CREATE TABLE IF NOT EXISTS dmarc_receipts (
    digest TEXT PRIMARY KEY NOT NULL,
    received_at TEXT NOT NULL,
    error TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS dmarc_errors ON dmarc_receipts(error) WHERE error <> '';

CREATE TABLE IF NOT EXISTS dmarc_reports (
    identity TEXT PRIMARY KEY NOT NULL,
    received_at TEXT NOT NULL,
    policy_domain TEXT NOT NULL,
    period_begin INTEGER NOT NULL,
    period_end INTEGER NOT NULL,
    messages INTEGER NOT NULL,
    spf_pass INTEGER NOT NULL,
    dkim_pass INTEGER NOT NULL,
    dmarc_pass INTEGER NOT NULL,
    none INTEGER NOT NULL,
    quarantine INTEGER NOT NULL,
    reject INTEGER NOT NULL
) STRICT;
