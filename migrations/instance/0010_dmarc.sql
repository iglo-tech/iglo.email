CREATE TABLE IF NOT EXISTS dmarc_receipts (
    digest TEXT PRIMARY KEY NOT NULL,
    received_at TEXT NOT NULL,
    error TEXT NOT NULL,
    evidence TEXT NOT NULL DEFAULT 'unknown' CHECK(evidence IN ('unknown','complete'))
) STRICT;
CREATE INDEX IF NOT EXISTS dmarc_errors ON dmarc_receipts(error) WHERE error <> '';

CREATE TABLE IF NOT EXISTS dmarc_receipt_domains (
    digest TEXT NOT NULL REFERENCES dmarc_receipts(digest) ON DELETE CASCADE,
    domain TEXT NOT NULL,
    PRIMARY KEY(digest, domain)
) STRICT;
CREATE INDEX IF NOT EXISTS dmarc_receipt_domains_domain ON dmarc_receipt_domains(domain, digest);

CREATE TABLE IF NOT EXISTS dmarc_reports (
    receipt_digest TEXT NOT NULL REFERENCES dmarc_receipts(digest) ON DELETE CASCADE,
    identity TEXT NOT NULL,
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
    reject INTEGER NOT NULL,
    PRIMARY KEY(receipt_digest, identity)
) STRICT;
