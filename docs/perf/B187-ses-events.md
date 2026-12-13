# B187: SES event log storage and query cost

Measured with [`test/deliverability/measure.ts`](../../test/deliverability/measure.ts) against a real SQLite file on disk with production pragmas (`journal_mode = WAL`, `synchronous = NORMAL`) and all production migrations (including `0041_ses_events.sql`).

## Workload

- 20,000 messages over ~14 days of simulated sending (1 minute apart on `TestClock`).
- 3 events per message (`Send`, `Delivery`, `Open`) plus a hard `Bounce` on 2 % of messages: **60,400 events** total.
- Each event committed in its own `writeTransaction` (matching the SNS webhook route, one HTTP request per SES event).
- Before: iglo.email recorded only `Bounce` and `Complaint` rows in `bounces` (0 rows in `ses_messages`/`ses_events`).
- After: every SES event type is stored in `ses_messages` + `ses_events` inside the SNS receipt transaction (`SAVEPOINT ses_log`).

## On-disk results (20,000 messages / 60,400 events)

| Measurement | Result |
| --- | --- |
| Ingest 20,000 messages (60,400 transactions, on disk) | 477,866.0 ms (**7.9 ms/event**, ~126 events/s single-writer) |
| Database size after `PRAGMA wal_checkpoint(TRUNCATE)` | **17.0 MiB** (**892 B/message**) |
| `totals` (whole range) | 5.7 ms |
| `series` (daily, whole range) | 9.1 ms |
| `domains` (recipient, top 50, whole range) | 7.8 ms |
| `messages` page 1 (with total count) | 1.4 ms |
| `messages` search (`'r99'`) | 8.5 ms |
| `problems` (top 100 problem recipients) | 11.9 ms |
| `window` (7-day reputation scan) | 1.6 ms |
| `recipient` history (indexed by `(recipient, sent_at)`) | 0.1 ms |
| `exportMessages` (20,000 rows streamed in pages) | 42.6 ms |
| `purge` retention pass (100 messages + cascading events) | 17.3 ms |

## Operational notes

- **Storage growth:** At ~892 B/message (with `Send` + `Delivery` + `Open`, fewer when SES engagement tracking is off as recommended), 100,000 messages over the default 90-day retention window take ~85 MiB per project, bounded by the hourly retention loop (`ses.events_retention_days`, default 90).
- **SNS receipt table:** Every SES event now records a 24-hour `sns:<MessageId>` receipt for at-least-once dedupe (~2–4 receipt rows per message instead of only bounces/complaints). Receipts expire after 24 hours and are pruned on each incoming SNS notification.
- **Bounce-storm write-lock protection:** A 7-day reputation scan (`window`) takes ~1.6 ms at 20k messages and scales linearly (~115 ms at 1M messages in-memory). Without throttling, a burst of 20k hard bounces would run 20k scans inside the SNS write transaction. `createDeliverability` therefore throttles reputation evaluation to at most once every **60 seconds** on harmful events (`Bounce` hard / `Complaint`) and once every **5 minutes** on other events (`EVALUATE_HARMFUL_MS = 60_000`, `EVALUATE_EVERY_MS = 300_000`), capping evaluation overhead during a storm to a negligible fraction of a percent.
