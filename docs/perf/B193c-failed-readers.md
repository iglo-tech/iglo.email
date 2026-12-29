# B193c. Show a campaign's failed and unknown messages

[Brief](../briefs/B193.md) · [Data model](../design/03-data-model.md#campaign_deliveries)

## Controls

Measured on 2026-12-29 on Linux x86-64, Bun `1.5.0`, using a disk-backed SQLite project database under `$TMPDIR` (`/var/tmp/agents`) via:

```sh
bun test/campaigns/measure-failed-readers.ts
```

Dataset: **1,000,000** rows in `subscribers` and **1,000,000** rows in `campaign_deliveries` for campaign 1 (`status = 'finished'`), plus 19 smaller finished campaigns (20 campaigns total in the list query). Database size before migration 45: **470.5 MiB**.

| Delivery status | Rows | Share |
|---|---:|---:|
| `sent` | 995,006 | 99.50% |
| `failed` (`connection_wait_timeout`, `not_accepted`) | 2,000 | 0.20% |
| `unknown` | 1,497 | 0.15% |
| `skipped` (`unsubscribed`) | 1,497 | 0.15% |
| **Total** | **1,000,000** | **100.00%** |

All measurements run 2 warm-up iterations followed by 25 timed iterations on the same database without `ANALYZE`, matching production startup/upgrade conditions.

## Query plans and why covering partial indexes are required

Migration `0045_campaign_delivery_outcomes.sql` adds two covering partial indexes on `campaign_deliveries`:

- `idx_campaign_deliveries_failed ON campaign_deliveries(campaign_id, subscriber_id, reason, at) WHERE status = 'failed'`
- `idx_campaign_deliveries_unknown ON campaign_deliveries(campaign_id, subscriber_id, reason, at) WHERE status = 'unknown'`

An initial non-covering partial index `(campaign_id, subscriber_id)` accelerated `COUNT(*)` (`0.06 ms`), but without `ANALYZE` SQLite still preferred the clustered `WITHOUT ROWID` primary key `(campaign_id, subscriber_id)` for paged `SELECT subscriber_id, reason, at ... LIMIT 20 OFFSET 980`, scanning ~500,000 `sent` rows (`24.5 ms` failed / `32.1 ms` unknown). Including `(reason, at)` makes both partial indexes **covering** for both counting and paging queries without `ANALYZE`, while still indexing zero `claimed` or `sent` rows:

| Query | Before (schema 44) | After (schema 45) |
|---|---|---|
| `failed` count | `SEARCH campaign_deliveries USING PRIMARY KEY (campaign_id=?)` | `SEARCH campaign_deliveries USING COVERING INDEX idx_campaign_deliveries_failed (campaign_id=?)` |
| `failed` page (`LIMIT 20 OFFSET 980`) | `SEARCH campaign_deliveries USING PRIMARY KEY (campaign_id=?)` | `SEARCH campaign_deliveries USING COVERING INDEX idx_campaign_deliveries_failed (campaign_id=?)` |
| `unknown` count | `SEARCH campaign_deliveries USING PRIMARY KEY (campaign_id=?)` | `SEARCH campaign_deliveries USING COVERING INDEX idx_campaign_deliveries_unknown (campaign_id=?)` |
| `unknown` page (`LIMIT 20 OFFSET 980`) | `SEARCH campaign_deliveries USING PRIMARY KEY (campaign_id=?)` | `SEARCH campaign_deliveries USING COVERING INDEX idx_campaign_deliveries_unknown (campaign_id=?)` |

## Latency before and after (1,000,000 deliveries)

| Operation | Before median (ms) | Before p95 (ms) | After median (ms) | After p95 (ms) | Speedup (median) |
|---|---:|---:|---:|---:|---:|
| `campaign-by-id` (counts `failed` & `unknown`) | 96.103 | 100.145 | 0.066 | 0.100 | 1,456× |
| `campaign-list-20` (20 campaigns, 1 with 1M rows) | 95.762 | 100.644 | 0.240 | 0.419 | 399× |
| `failed` page 1 (`per_page=20`) + `readableSubscribers` | 47.352 | 47.653 | 0.071 | 0.108 | 667× |
| `failed` page 50 (`offset=980`) + `readableSubscribers` | 70.389 | 71.153 | 0.076 | 0.093 | 926× |
| `unknown` page 1 (`per_page=20`) + `readableSubscribers` | 47.310 | 48.180 | 0.050 | 0.060 | 946× |
| `unknown` page 50 (`offset=980`) + `readableSubscribers` | 78.623 | 79.415 | 0.065 | 0.084 | 1,210× |

Index build and storage overhead on the 1,000,000-row database:

- Pure `CREATE INDEX` for both covering partial indexes: **99.8 ms** (full migration 45 including the pre-migration `VACUUM INTO` snapshot of the 470.5 MiB DB: **4,340.2 ms**).
- Database size delta: **+140.0 KiB** on 470.5 MiB (**0.03%**); `claimed` and `sent` rows add zero index entries.

## Mutations

Each required B193c mutation (plus both permission-check boundaries) was applied temporarily and run against `test/campaigns/failed-readers.test.ts` with `bun test --bail`; all 4 failed their expected assertions and were reverted cleanly.

| Mutation | Target | Observed failure |
|---|---|---|
| 1. `unknown` counted as `failed` | `src/campaigns/store.sql` (`campaign-by-id`) | `counts sent, failed, unknown, and skipped accurately when finished...` failed (`expected failed: 3, received 5`). |
| 2. `skipped` readers counted as `failed` | `src/campaigns/store.sql` (`campaign-by-id`) | `counts sent, failed, unknown, and skipped accurately when finished...` failed (`expected failed: 3, received 4`). |
| 3a. Campaign list-scope permission check (`checkCampaign`) left out | `src/campaigns/routes.ts` (`deliveries`) | `enforces campaign permissions and subscriber read scope on addresses` failed (`expected 403, received 200` on List-B-only campaign). |
| 3b. Subscriber read permission check (`readableSubscribers`) left out | `src/campaigns/routes.ts` (`deliveries`) | `enforces campaign permissions and subscriber read scope on addresses` failed (`expected not to have property subscriber_email, received "only-a@example.test"`). |
