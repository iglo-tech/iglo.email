-- B186 (D206): address validation, owned by src/validation. Instance-wide on purpose: an address or
-- a domain blocked once is blocked in every project (owner, 2026-12-13).
--
-- `address_rules`: the operator's block and allow rules. `kind` is `address` (one normalized
-- address) or `domain` (the domain and every subdomain of it). An address rule wins over a domain
-- rule, and the longest matching domain rule wins over a shorter one. `IF NOT EXISTS`: a test that
-- rewinds `user_version` to simulate an older build runs this file again over its own tables.
CREATE TABLE IF NOT EXISTS address_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('address', 'domain')),
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 320),
  action TEXT NOT NULL CHECK (action IN ('block', 'allow')),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 1000),
  created_at TEXT NOT NULL,
  UNIQUE (kind, value)
);

-- The disposable-domain lists named by `validation.disposable_lists`: one row per list URL, with
-- its last successful fetch and the hash of the body it stored, so an unchanged list is not
-- rewritten. A list that fails keeps its last good domains.
CREATE TABLE IF NOT EXISTS disposable_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  body_hash TEXT NOT NULL DEFAULT '',
  domains INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT,
  attempted_at TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS disposable_domains (
  domain TEXT NOT NULL,
  source INTEGER NOT NULL REFERENCES disposable_sources(id) ON DELETE CASCADE,
  PRIMARY KEY (domain, source)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS disposable_domains_source ON disposable_domains(source);
