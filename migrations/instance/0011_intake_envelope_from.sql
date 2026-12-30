-- Envelope MAIL FROM (mail.source) from signed SES notices; '' until one arrives.
-- SQLite has no ADD COLUMN IF NOT EXISTS, so this cannot rerun on an applied schema:
-- tests that rewind user_version past it DROP COLUMN first (the repository pattern for
-- ADD COLUMN migrations, e.g. template-credit-upgrade). Fresh and upgrade paths run
-- it exactly once, after 0007 created inbox_intake without the column.
ALTER TABLE inbox_intake ADD COLUMN envelope_from TEXT NOT NULL DEFAULT '';
