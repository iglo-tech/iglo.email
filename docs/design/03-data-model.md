# Data model

The starting point is listmonk v7's `schema.sql` and `queries/*.sql`. Tables keep their names and meaning so the port can be checked side by side. Postgres-only features are mapped to SQLite as below.

There are two kinds of database ([Projects](14-projects.md) section 1, [D142](09-decisions.md#d142-one-instance-serves-several-projects-owner-2026-11-23)). Each **project database** (`projects/<slug>/iglo-email.db`) holds the whole schema described in this document, for one audience; nothing in it names a project, so a project's queries are those of a single install. The **instance database** (`instance.db`) holds only what exists once ([Instance database](#instance-database)). No query reads two files and no transaction spans them.

## Postgres to SQLite

| Postgres in listmonk | SQLite in iglo.email |
|---|---|
| `SERIAL` / `BIGSERIAL` | `INTEGER PRIMARY KEY AUTOINCREMENT` (non-reused automatic identities) |
| `uuid` columns, `pgcrypto` | `TEXT`, generated in app code (`crypto.randomUUID()`) |
| `ENUM` types (14 of them) | `TEXT` with a `CHECK (col IN (...))` constraint |
| `JSONB` | `TEXT` holding JSON, with `CHECK (json_valid(col))`. Read with `->`, `->>` and `json_extract` |
| `TEXT[]` (role permissions), `VARCHAR(100)[]` (tags) | JSON arrays in `TEXT`. Queried with `json_each` |
| `TIMESTAMP WITH TIME ZONE` | `TEXT` in ISO 8601 UTC (`2026-10-27T13:45:00.000Z`). Sortable and readable |
| `LOWER(email)` unique index | `email TEXT NOT NULL COLLATE NOCASE UNIQUE` |
| `ILIKE` (8 queries) | `LIKE` (case-insensitive for ASCII) or `COLLATE NOCASE` |
| `to_tsvector` full-text search (1 query) | FTS5 virtual table on subscriber name and email, kept in sync by triggers |
| `UNNEST`, `ARRAY_AGG` | `json_each`, `json_group_array` |
| `DISTINCT ON` (2 queries) | window functions (`ROW_NUMBER() OVER (PARTITION BY ...)`) |
| `ON CONFLICT`, `RETURNING` | supported natively |
| Materialized views (`mat_dashboard_counts`, `mat_dashboard_charts`, `mat_list_subscriber_stats`) | one `analytics_summaries` table (migration 11, M3.3) read only with `app.cache_slow_queries`, refreshed by a maintenance loop on its cron interval. `mat_list_charts` feeds only upstream's list page, so M4 decides what that screen reads ([measurements](../perf/M3.3-analytics.md)) |
| `settings.value JSONB` | same layout, JSON in `TEXT` |
| Postgres session store | `sessions` table, same columns |

M0.7 measured a reduced synthetic event store and subscriber FTS5 triggers;
[the spike report](../perf/M0.7-sqlite-write-load.md) records churn and rollback
costs. These fixtures are not the production migration or a subscriber-search
API implementation, and do not establish end-to-end feature acceptance.

Query files stay as named SQL files (`-- name: get-subscriber`), the format listmonk uses. Each owning module supplies only its own embedded text to the loader, prepares it once, binds values, and closes its statements. Duplicate names, empty blocks and invalid SQL fail at preparation. Each block contains one statement; multiple statements, including trigger bodies with statement separators, are unsupported in named query files. Semicolons and marker-like text inside strings and comments remain SQL text. Migration files can contain multiple statements.

Persistent integer identities use SQLite `AUTOINCREMENT` so automatically allocated committed IDs are not reused after deletion. This preserves upstream SERIAL/BIGSERIAL identity assumptions, including retained session user IDs and references stored outside foreign keys. Application owners allocate IDs automatically and never insert a previously used or lower explicit ID; SQLite permits explicit IDs. The subscriber campaign high-water cursor depends on the same rule. SQLite `NOCASE` folds ASCII characters only, not arbitrary Unicode. Application code supplies UUIDs and sortable UTC timestamps; SQL defaults for translated upstream timestamps use UTC ISO-8601 with milliseconds. SQLite does not validate timestamp strings. Detailed foreign-key and retention choices are recorded in [M1.1 schema evidence](../perf/M1.1-schema.md).

The user owner stores opaque session IDs and JSON containing the user identity
and session-bound CSRF value. The injected clock and session policy determine
expiry; the user is reloaded on each access. User and session writes use this
schema without an additional migration. The role owner supplies role projections
and permission checks, and the list owner supplies read-only labels.

## Segment queries

listmonk lets admins write raw SQL `WHERE` fragments over `subscribers`, for example `subscribers.attribs->>'city' = 'Bengaluru'`. SQLite 3.38+ supports `->` and `->>` with the same meaning, so many existing queries work unchanged. Postgres-specific functions do not, and that breaking change is accepted (documented in the admin UI help text).

Safety (M1.7, [measurements](../perf/M1.7-query.md)):

- Built-in filters (lists, statuses, search) run in-process on a **separate read-only connection** (`readonly: true`, `PRAGMA query_only`). A raw fragment runs in a **child process** of the same executable with its own read-only connection, because bun:sqlite exposes neither `sqlite3_progress_handler` nor `sqlite3_interrupt`, and terminating a Worker does not stop a running SQLite step.
- The fragment is checked lexically (no `;`, comments, unterminated quotes or parentheses that leave its own) and wrapped as `... WHERE ... AND (<fragment>)` in upstream's `query-subscribers` shape, including the `LEFT JOIN subscriber_lists`. Before it runs, the compiled program must be a read-only `SELECT` with exactly the bound parameters, and, as in listmonk's `validateQueryTables`, may open only `subscribers`, `lists`, `subscriber_lists`, `campaigns`, `campaign_lists`, `campaign_views`, `links`, `link_clicks` and `bounces` (checked from `EXPLAIN` root pages). The only virtual tables it may open are the subscriber FTS5 index and `json_each`/`json_tree` (checked from `EXPLAIN` `VOpen` objects); `pragma_*` functions, `dbstat`, FTS5 shadow tables and other virtual or eponymous tables are refused, as are users, sessions, settings and the schema table.
- Time limit: the parent drains the child's output as it arrives, and the child is killed with SIGKILL 10 s after it starts, whether or not the HTTP reader is consuming; a streaming export then ends with an error. A memory watchdog (resident and swapped out) kills it above 256 MiB (bun:sqlite ignores `hard_heap_limit`). At most two children run at once; a request waits at most 1 s for a slot, then gets 429. A slot is released when its child exits.
- Large selections (`per_page=all` and pages above 1,000 rows, exports and raw-query bulk actions) hold the selected IDs in the parent (about 40 bytes each); at most two run at once and excess requests get 429.
- Query-selected bulk actions take the fragment's IDs from that snapshot, then recheck built-in filters and current list permissions in one write transaction, in batches of 500.
- The permission is the same as listmonk's (`subscribers:sql_query`).

## Kept tables

`subscribers`, `lists`, `subscriber_lists`, `templates`, `campaigns`, `campaign_lists`, `campaign_views`, `media`, `campaign_media`, `links`, `link_clicks`, `settings`, `bounces`, `roles`, `users`, `sessions`.

Changes to kept tables:

| Table | Change | Why |
|---|---|---|
| `subscribers` | add `external_id TEXT NULL UNIQUE` | Apps address subscribers by their own user ID instead of email |
| `campaign_views`, `link_clicks` | add `send_id INTEGER NULL REFERENCES sends(id)`, make `campaign_id` nullable, `CHECK` that exactly one is set | Track opens and clicks of transactional and sequence messages |
| `bounces` | add nullable `send_id`; permit a nullable `subscriber_id` | A transactional send can target an address without a subscriber, and its bounce must still be recordable |
| `bounce_receipts` (M3.4, new) | `key`, `expires_at`: provider tokens and event IDs already handled | A repeated delivery must not count twice or be accepted after a restart ([D63](09-decisions.md#d63-bounce-receipts-and-retained-provider-text)) |
| `test_sends` (B108, migration 22) | `message_id` (lowercase, no brackets), `kind` (`campaign` or `sequence_step`), `campaign_id`, `sequence_id`, `step_id`, `created_at`; no address | The Message-ID of each step and campaign test, so a bounce or complaint of a test is named in the log. Never a send, and no personal data; kept seven days by the retention loop ([D114](09-decisions.md#d114-test-sends-leave-a-trace-lead-2026-11-19)) |
| `templates` | `body` holds Liquid instead of Go template syntax | [Templates](06-templates.md) |
| `users` (B140, migration 32) | add `admin_copy`, with a unique index on the marked row | Marks the project's copy of the instance's admin account, which a project's API and UI cannot delete, disable, rename or re-role ([D153](09-decisions.md#d153-one-admin-b140-lead-2026-11-24)) |
| `settings` (B139, migration 33) | the instance keys are deleted; only project keys (and `restore.hold`) stay | Instance settings live once in `instance.db` ([D154](09-decisions.md#d154-settings-split-b139-lead-2026-11-25)) |

## New tables

### `campaign_links`

`campaign_id` → campaigns, `link_id` → links (both cascade), primary key on the pair (migration 6, M3.1). A row records that the campaign's own rendered content produced the link; the public campaign redirect requires it ([Tracking](04-sending.md#tracking)).

### `campaign_deliveries`

`campaign_id` → campaigns, `subscriber_id` → subscribers (both cascade), `status` (`claimed`, `sent`, `failed`, `unknown`, `skipped` when the subscriber lost eligibility or changed its UUID or email before the push), `at`, `reason` (B116, D131: set on a `skipped` row to `unsubscribed`, `subscriber_blocklisted`, `subscriber_unavailable`, `membership_changed`, or `address_rejected:<reason>`; B193b, D216: set on a `failed` row to `connection_wait_timeout`, `not_accepted`, `temporary_rejection`, `not_permitted`, or `render_failed`; NULL otherwise and for rows recorded before those migrations); primary key on the pair, index on (`subscriber_id`, `at`), partial index on (`campaign_id`, `subscriber_id`) for `skipped` rows (`idx_campaign_deliveries_skipped`), and covering partial indexes on (`campaign_id`, `subscriber_id`, `reason`, `at`) for `failed` and `unknown` rows (`idx_campaign_deliveries_failed`, `idx_campaign_deliveries_unknown`: migration 7, M3.2; migration 25, B116; migration 46, B193c). The runner inserts a `claimed` row for every subscriber of a batch in the transaction that advances the cursor, before sending, and settles it per batch. The key makes a second campaign message to the same subscriber impossible. `claimed` rows found when a runner takes over a campaign are from a crash and become `unknown`, with `at` set to the takeover time. An outstanding `claimed` row holds the marketing frequency cap whatever its age; `sent` and `unknown` rows count from `at`.

### `campaign_wait_queue` (B193b, D216)

`campaign_id` → campaigns, `subscriber_id` → subscribers (both cascade), `attempts` (connection-wait timeouts so far, up to 4 requeues / 5 total wait attempts), `next_attempt_at` (1/2/4/8 s backoff); primary key on (`campaign_id`, `subscriber_id`), index `idx_campaign_wait_queue_due` on (`campaign_id`, `next_attempt_at`, `subscriber_id`) (migration 45). Holds only campaign recipients whose previous push ended `wait-timeout` (provably never started on an SMTP connection), unclaimed from `campaign_deliveries` while waiting so they neither hold the frequency cap nor become `unknown` on a restart. Drained ahead of the cursor with fresh eligibility checks right before push; cleared when the campaign is cancelled.

Migration 7 also adds `campaigns.runner_lease` and `runner_lease_until`: the runner holding the campaign and its lease expiry, and `runner_generation`, which the `campaigns_runner_generation` trigger increments on every status change. A pipe opened at one generation stops once it differs, even when a pause was undone before the pipe looked.

### `events`

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `subscriber_id` | INTEGER NOT NULL → subscribers, ON DELETE CASCADE | |
| `name` | TEXT NOT NULL | `order_paid`, `subscription_canceled`, ... |
| `data` | TEXT JSON NOT NULL DEFAULT '{}' | Event properties |
| `occurred_at` | TEXT NOT NULL | Sent by the app, defaults to receive time |
| `created_at` | TEXT NOT NULL | |
| `idempotency_key` | TEXT NULL | Unique per subscriber when set |
| `enrollments` | TEXT NULL | JSON `{started, ended, grants, skipped}` of an event that changed a sequence or was refused a start (B116, D131: `skipped` is written even without a key), and of the first request with a key that changed one (M5.3; `grants` from D99, absent in older rows; `skipped` absent in rows before migration 25, which kept no refusals), replayed for a repeated key |

Indexes: `(subscriber_id, name, occurred_at)`, unique `(subscriber_id, idempotency_key)`. Retention: configurable, default 400 days, purged by maintenance.

### `sequences`, `sequence_steps`

`sequences`: `id`, `uuid`, `name`, `status` (`draft`, `active`, `paused`, `archived`), `trigger` (JSON), `exit_on` (JSON array of event names), `reentry` (`never`, `after_exit`, `always`), `list_id` (the list that grants marketing permission for this sequence's marketing steps, nullable), timestamps.

`sequence_steps`: `id`, `uuid`, `sequence_id`, `position`, `wait` (ISO 8601 duration, `P3D`), `kind` (`marketing`, `transactional`), `template_id`, `subject` (optional override), `condition` (JSON, nullable), `aggregates` (JSON object, nullable; migration 20, D100), `on_false` (`skip`, `exit`), `cap_policy` (`defer`, `skip`), `max_late` (ISO 8601 duration, nullable), `status` (`active`, `deleted`), timestamps.

Steps are never hard-deleted while enrollments point at them; deleting sets `status = 'deleted'` and the scheduler moves past it. See [Sequences](05-sequences.md).

### `enrollments`

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `sequence_id` | INTEGER NOT NULL → sequences | |
| `subscriber_id` | INTEGER NOT NULL → subscribers, ON DELETE CASCADE | |
| `trigger_event_id` | INTEGER NULL → events | The event that started it, for template data and "since trigger" conditions |
| `step_id` | INTEGER NULL → sequence_steps | Next step to run. NULL when finished |
| `due_at` | TEXT NULL | When `step_id` should run |
| `status` | TEXT CHECK IN (`active`, `completed`, `exited`, `canceled`) | |
| `exit_reason` | TEXT NULL | `condition`, `event:<name>`, `unsubscribed`, `blocklisted`, `manual`, `sequence_archived`, `subscriber_deleted` (M5.4) |
| `exit_condition` | TEXT NULL | The step condition's JSON text that a `condition` exit ended the enrollment with: a snapshot, NULL for every other exit (migration 0029, B127) |
| `claimed_until` | TEXT NULL | Scheduler lease |
| `retry_at` | TEXT NULL | When a released enrollment may be claimed again after a failed attempt; `due_at` is kept for `max_late` (M5.4) |
| `created_at`, `updated_at`, `finished_at` | TEXT | |
| `test` | INTEGER NOT NULL DEFAULT 0 | 1 for a [test mode](05-sequences.md#test-mode) enrollment (M5.5) |
| `wait_from_event` | INTEGER NOT NULL DEFAULT 1 | 1 when an event started the enrollment, so its first wait counts from the event's `occurred_at`; 0 for a manual or test enrollment, which counts from its creation even when `trigger_event_id` names an earlier event (D101, migration 21) |

Indexes: `(status, coalesce(retry_at, due_at))` for the scheduler claim, `(subscriber_id, sequence_id)`, `(sequence_id, status, test)`, and unique `(subscriber_id, sequence_id) WHERE status = 'active' AND test = 0`, with the same index for `test = 1`: at most one active enrollment per subscriber and sequence. `idx_enrollments_step_active` (`step_id`, `id`, partial on `status = 'active'`, migration 15) lets a reschedule batch read one step's waiting enrollments by ID. Active sequences are indexed by `trigger.event`.

### `sends`

One row per individual message that is not part of a campaign: transactional API calls and sequence steps.

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `uuid` | TEXT UNIQUE | Used in tracking and unsubscribe URLs |
| `source` | TEXT CHECK IN (`tx`, `sequence`) | |
| `kind` | TEXT CHECK IN (`marketing`, `transactional`) | |
| `subscriber_id` | INTEGER NULL → subscribers | NULL for transactional sends to addresses that are not subscribers, and after the subscriber is deleted |
| `to_email` | TEXT NOT NULL | Recipient at send time |
| `template_id` | INTEGER NULL → templates | |
| `enrollment_id`, `step_id` | INTEGER NULL | For sequence sends. Unique `(enrollment_id, step_id)` |
| `list_id` | INTEGER NULL → lists | Unsubscribe scope for marketing sends |
| `idempotency_key` | TEXT NULL UNIQUE | For tx API calls |
| `status` | TEXT CHECK IN (`queued`, `sending`, `sent`, `failed`, `skipped`, `unknown`) | `unknown`: the process died while sending; never retried automatically |
| `skip_reason` | TEXT NULL | Every `skipped` row names one (B116, D131): `subscriber_blocklisted`, `subscriber_unavailable` (the subscriber changed, was anonymized or is gone), `unsubscribed`, `frequency_cap`; M2.4 tx marketing also uses `not_subscribed`, `unconfirmed`, `list_unavailable`, `policy_unavailable`; M5.4 sequence steps also use `late`, `template_unavailable`, `render_failed`; B85 sequence steps also use `aggregate_limit`. A `sent` row may carry `copies_blocklisted:<n>` (M2.3) |
| `smtp_message_id` | TEXT NULL | Stable `Message-ID` assigned before enqueue commit |
| `error` | TEXT NULL | |
| `payload` | TEXT JSON | Private bounded versioned prepared message, including encoded bytes. NULL once retention or a deletion has dropped it |
| `tracked_links` | TEXT NULL | The tracked link paths of a compacted message, one per line (migration 14, D70) |
| `attempts` | INTEGER NOT NULL DEFAULT 0 | |
| `claimed_until` | TEXT NULL | Outbox lease; expiry does not authorize replay |
| `next_attempt_at` | TEXT NULL | Proven transient transactional retry deadline |
| `retry_of` | INTEGER NULL → sends | Unique manual resend parent, cleared if parent is deleted |
| `attempted_at` | TEXT NULL | Latest outbox claim, committed with `sending` before SMTP and kept through `unknown` recovery (migration 3, M2.4) |
| `created_at`, `sent_at` | TEXT | |

Indexes: `(status, created_at)`, `(status, next_attempt_at, id)` for due work, `idx_sends_due_kind` (`status, kind, next_attempt_at, id`, migration 34, B141) so the transactional and marketing outbox loops each claim their own kind without scanning the other's backlog, `idx_sends_started` (`status, coalesce(attempted_at, sent_at)`, migration 35, B143b) for the capacity forecast's count of started sends, unique non-null `retry_of`, and `(subscriber_id, kind, sent_at)` for the frequency cap (M2.4). `idx_sends_unlinked_to` (`to_email COLLATE NOCASE`, partial on `subscriber_id IS NULL`, migration 9) finds a deleted subscriber's unlinked rows. `idx_sends_compactable` (`created_at`, partial on finished rows that still hold a `payload`, migration 14) finds what retention takes next.

Rows are kept. Thirty days after creation a finished row (`sent`, `failed`, `skipped`, `unknown`) loses its `payload`, and `tracked_links` keeps what the link redirect checks, so an old email's links, unsubscribe, pixel and bounce match, the frequency cap, at-most-once and analytics all work as before. Afterwards a `failed` or `unknown` row can no longer be resent ([D70](09-decisions.md#d70-send-history-is-kept-and-its-bodies-are-dropped-retention-shares-one-paced-loop)).

### `send_waits` (B193b, D216)

`send_id` → sends (cascade, primary key), `attempts` (connection-wait timeouts so far, up to 4 requeues / 5 total wait attempts) (migration 45). Tracks wait-for-connection requeues durably across restarts, separate from `sends.attempts` (actual SMTP attempts); deleted once the send settles to any terminal state (`sent`, `failed`, `unknown`, `skipped`).

Deleting a subscriber anonymizes their sends in the same transaction (D25), whichever route deletes them: `to_email` becomes `''` and `payload` NULL on every row linked to the subscriber and on unlinked rows to the same address, and `tracked_links` is cleared with them. Counts, statuses, timings and the send UUID stay. A `queued` row becomes `skipped` with `subscriber_unavailable`. A `sending` row settles by its SMTP outcome, and a retry of it fails with `payload_unavailable` without SMTP. `failed` and `unknown` rows can no longer be resent. A tracked link in a wiped message stops redirecting, because the redirect is checked against the prepared body. `idempotency_key` stays so a replayed producer request can't send again; it holds only digests.

### `suppressions`, `suppression_keys` (B124, D125)

`suppression_keys`: one row (`id` 1), `secret`, 32 random bytes made when migration 23 runs. Only the subscribers module reads it; no route returns it.

`suppressions`: `id`, `email_hash`, `external_hash` (NULL when the subscriber had no external ID), `lists` (JSON array of list IDs the person had), `wiped_at`. The hashes are HMAC-SHA-256 with `secret`, over the normalised address and over the external ID under separate prefixes, so no address or ID is stored in plain. A row is written by a self-wipe, or by the public "Unsubscribe from all mailing lists" option (B130, D128), and removed by the person's own double opt-in confirmation or by `DELETE /api/suppressions`. `wiped_at` holds the time the row was written, whichever wrote it. It is not purged by retention.

### `webhooks`, `webhook_deliveries`

`webhooks`: `id`, `url`, `secret`, `events` (JSON array), `enabled`, timestamps, and `previous_secret` and `previous_secret_until` (migration 26, D130): the rotated-out secret while its window is open, both NULL otherwise.

`webhook_deliveries`: `id`, `uuid` (the delivery ID in webhook bodies), `webhook_id`, `event`, `payload` (the exact body, fixed at queueing and changed only by a deletion clearing it, and by the end of a `subscriber.deleted` delivery clearing its external ID and list IDs), `subscriber_id` (no foreign key, so the row outlives the subscriber; it finds the rows to clear on deletion), `status` (`queued`, `delivered`, `failed`), `attempts`, `next_attempt_at`, `last_error` (a safe code, never a response body), `claimed_until`, timestamps. Retried with backoff for up to 24 hours, then marked `failed`. At most 20 webhooks can be configured. `delivered` and `failed` rows are deleted 30 days after their last change, found through the partial `idx_webhook_deliveries_finished` (migration 14, D70). `queued` rows are never deleted.

### `ses_messages`, `ses_events`, `ses_alerts` (B191, D207)

The SES message log (migration 41, [D207](09-decisions.md#d207-ses-events-make-the-deliverability-statistics-b191-2026-12-13)), owned by `src/deliverability`. `ses_messages`: one row per SES message (`ses_id`, SES's `mail.messageId`, unique), with its Message-ID header, `kind` (`campaign`, `tx`, `sequence`, `test`), the `send_uuid` or `campaign_uuid` and `subscriber_uuid` it was matched to, `recipient` (the first destination, normalised) and its domain, the sending domain, `subject` (at most 200 characters), `status` (`sent`, `delayed`, `delivered`, `failed`, `rejected`, `bounced`, `complained`; it only moves forward), `bounce_type` (`hard`, `soft`; never softened), the time of each outcome, and `opens`, `clicks`, `opened_at`, `clicked_at` from iglo.email's own tracking. `ses_events`: each event (`type`, `occurred_at`, `received_at`, `detail` JSON with addresses replaced and no IP address), deleted with its message. `ses_alerts`: the metrics whose warning is raised (`bounce`, `complaint`). Messages are deleted `ses.events_retention_days` after `sent_at`, and with the subscriber whose address they were sent to.

### `source_stream_markers`, `source_stream_seen`, `source_stream_retries` (B150b, D171)

The realtime stream's own state (migration 36, [15-external-sources](15-external-sources.md) section 4), owned by `src/sources/stream-store.ts`; no source data beyond record IDs and their stamps. `source_stream_markers`: `topic` (one per subscribed event name, or the users filter, keyed by a digest of the source's URL, collection and field or filter), `marker` (PocketBase date text). `source_stream_seen`: the dedupe entries `(kind, record_id, stamp)`, `kind` `event` or `user`, pruned relative to the markers through `idx_source_stream_seen_stamp`. `source_stream_retries`: the per-record retry queue: `kind`, `record_id`, `stamp` (unique together), `attempts`, `first_failed_at`, `next_attempt_at` (also the claim lease), `last_error` (at most 500 characters), `terminal`; due rows found through `idx_source_stream_retries_due`, terminal rows deleted 30 days after they became terminal.

### Inbox (migration 42, B192a)

The project owns `inbox_mailboxes` and the unique receiving names in `inbox_addresses`. Conversations live in `inbox_threads`, with redirects for merges. `inbox_messages` holds received mail, drafts and outbound states. `inbox_replays` maps each uncompressed source digest to the message that accepted it in that mailbox, with separate keys for verdict-rejected mail. The project keeps attachment metadata in `inbox_attachments` and immutable files under `inbox/`; `inbox_removed_attachments` keeps the ids removed from a draft, so a late upload cannot bring a file back. `inbox_refs`, `inbox_contacts` and `inbox_messages_fts` support threading, address completion and search. `inbox_import_jobs` records progress without credentials. One `inbox_state` row holds the version for polling, the draft revision counter and the permanent sending flag. See [Inbox section 3](16-inbox.md#3-data-model).

### Incoming DMARC aggregates (migration 44; instance migration 10)

Deliverability owns `dmarc_receipts` (one raw SHA-256, receipt time and diagnostic code) and `dmarc_reports` (one summary per report identity). In legacy project Inbox mode, one project transaction inserts both into `project.db`. In shared instance-owned Inbox mode (`instance.db`, migration 10), `dmarc_receipts` also carries an evidence state (`unknown` or `complete`), `dmarc_receipt_domains` stores the normalized proven local recipient domains for complete receipts, and `dmarc_reports` is keyed by `(receipt_digest, identity)` so independent receipts for different domains remain isolated while per-project and owner views deduplicate by `identity`. A receipt also satisfies intake's durable-copy check after a crash. A new wrapper can have a different receipt but the same summary. Both tables persist independently of mailbox and S3 retention.

## Instance database

`instance.db`, with its own migration manifest in `migrations/instance/`. Each table belongs to one module ([Projects](14-projects.md) section 3):

| Table | Owner | Content |
|---|---|---|
| `projects` (instance migration 1, B138b) | `src/projects/registry.ts` | `slug` (`[a-z0-9][a-z0-9-]{0,39}`, the directory name, never changed), `name`, `created_at`, `is_primary` (at most one, by a partial unique index) |
| `hostnames` (instance migration 1) | `src/projects/registry.ts` | `hostname` (lowercase, no port, unique), `project` → projects (cascade), `kind` (`main`, one per project, or `extra`) |
| `admin_account`, `admin_sessions` (instance migration 2, B140) | `src/users/account.ts` | The one admin account (row `id = 1`: username, password hash, TOTP, email) and its `instance_session` rows with their CSRF value and expiry |
| `settings` (instance migration 3, B139) | `src/settings/instance.ts` | The instance settings, in the project `settings` table's shape; `restore.hold` here holds every project ([D158](09-decisions.md#d158-backup-and-restore-per-database-b144a-lead-2026-11-25)) |
| `inbox_intake` (instance migration 7, B192a) | `src/intake/` | Unique SES id and bucket/key, pending recipients, verdicts, state, retry and lease times |
| `push_vapid_key`, `push_subscriptions`, `push_outbox` (instance migration 7, B192a) | `src/push/` | One signing key, subscriptions by endpoint, one queued notification per subscription and deduplication key |
| `dmarc_receipts`, `dmarc_receipt_domains`, `dmarc_reports` (instance migration 10) | `src/deliverability/reports.ts` | Shared-inbox DMARC aggregate receipts with evidence state, normalized proven local recipient domains and parsed report summaries keyed by `(receipt_digest, identity)` |

The SES account snapshot, the dispatcher's grants and the handoff tokens are held in memory only.

## Migrations

- Numbered SQL files in `migrations/` (a project database) and `migrations/instance/` (`instance.db`), embedded in the executable, each manifest applied in order at startup to its own databases inside one transaction each, with its own pre-migration snapshot. The applied version is stored in `PRAGMA user_version`.
- **The first migration is the full v1 schema**, not a translation of listmonk's migration history.
- Forward-only. The runner validates a contiguous manifest and rejects databases ahead of the executable. It takes one SQLite-consistent `VACUUM INTO` snapshot before a pending batch on a database with a previous version or user schema; an error prevents migration. It keeps each successful earlier migration if a later one fails. The public `backup` command is in the [operations guide](../operations.md#backups).
- The production manifest embeds `0001_init.sql` at version 1. The migrated baseline has no seeded application rows; future owners supply settings, roles, users and templates. Migration bodies omit transaction commands and PRAGMAs, which the runner and connection own.
- Within each file transaction, SQLite parses one complete statement at a time, including trigger bodies and keyword identifiers. Top-level transaction/connection commands, PRAGMAs and EXPLAIN are rejected before preparation; EXPLAIN can otherwise cause PRAGMA preparation side effects. Migration SQL is static with no bound parameters. Each parsed SQL text must match the remaining source prefix before execution; all statements and the version update share the file's transaction.
- `VACUUM INTO` makes a consistent live snapshot including committed WAL content; it is synchronous, requires free disk space, and cannot run inside a transaction. It rebuilds the database and can change implicit rowids in tables without an explicit `INTEGER PRIMARY KEY`. The runner verifies integrity and version, publishes a unique completed file, and leaves a recognizable partial directory if interrupted. SQLite documents that an interrupted snapshot can be incomplete; it is never published as a completed snapshot. Migrations run at startup under the single-process model: writes by a separate process after the snapshot are not captured. See [SQLite VACUUM](https://www.sqlite.org/lang_vacuum.html) and [backup techniques](https://www.sqlite.org/backup.html).

## Importing from listmonk

There is no import feature ([D142](09-decisions.md#d142-one-instance-serves-several-projects-owner-2026-11-23), [Projects](14-projects.md) section 11): listmonk data is moved once, outside the app, through the public API, the CSV subscriber import and MCP. No command or endpoint writes chosen IDs or UUIDs.

There is also no upgrade from a data directory of a release before projects: start refuses one with `iglo-email.db` at its root, and nothing converts it.
