# B193b. A message that never got a connection goes back in the queue

[Brief](../briefs/B193.md) · [Decision D216](../design/09-decisions.md#d216-a-message-ends-only-through-its-own-time-or-outcome-b193-2026-12-26) · [Raw results](B193b-wait-for-connection.jsonl)

## Controls

Measured on 2026-12-29 on Linux x86-64, Bun `1.5.0`. All instance data, SQLite databases and scratch directories used disk-backed storage under `$TMPDIR` (`/var/tmp/agents`). The only SMTP endpoints were disposable loopback sinks.

The control (`before`) was built from a clean `git archive` export of B193a (`49e49ee2b327be7721322b5a2ff38de95b7d42e4`, `src/` tree `6476556085e539937d5a584add8df889f3cbc32f`) using the same frozen `bun.lock` (SHA-256 `e05e7e77c369a999392dd14494ba3d23c7935550f6c50301f168711d625a1cdc`).

| Input | Before (B193a) | After (B193b) |
|---|---|---|
| Base commit | `49e49ee2b327be7721322b5a2ff38de95b7d42e4` | `task/B193b-wait-for-connection` |
| SHA-256 of `dist/iglo.email` | `1b6dfc4a505b1682e4e3c74734eb6ca0fd0c98b58f2d31ad1ed2192f50f079bb` | `26356bf88ffe5aad88e1b020810a951038ff1af3b6ab64483303f529c3cebc29` |

Both sides were exercised with the same compiled harnesses (`test/perf/stuck-connections.ts` and `test/perf/projects/throughput.ts`).

## Slow and silent servers

```sh
bun test/perf/stuck-connections.ts "before=$BEFORE" "after=$AFTER"
```

Each side ran one 150-reader campaign per scenario concurrently with separate data directories and loopback SMTP servers.

| Server | Rate | Limit | Build | Sent | Failed | Unknown | DATA | Accepted | Opened | Peak | Seconds |
|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Stuck transactional send | 100/s | 2 | Before | 150 | 0 | 0 | 150 | 150 | 4 | 2 | 53.1 |
| Stuck transactional send | 100/s | 2 | After | 150 | 0 | 0 | 150 | 150 | 4 | 2 | 53.1 |
| 1.5 s per message | 100/s | 2 | Before | 130 | 18 | 2 | 132 | 132 | 4 | 2 | 98.8 |
| 1.5 s per message | 100/s | 2 | After | 150 | 0 | 0 | 150 | 150 | 2 | 2 | 112.8 |
| 1.5 s per message | 14/s | 10 | Before | 150 | 0 | 0 | 150 | 150 | 10 | 10 | 27.6 |
| 1.5 s per message | 14/s | 10 | After | 150 | 0 | 0 | 150 | 150 | 10 | 10 | 27.6 |
| Silent after DATA | 100/s | 2 | Before | 0 | 142 | 8 | 8 | 0 | 8 | 2 | 121.8 |
| Silent after DATA | 100/s | 2 | After | 0 | 110 | 40 | 40 | 0 | 40 | 2 | 607.3 |

Key observations:

- **1.5 s per message, 100/s, 2 connections:** Before B193b, 18 messages failed without ever reaching SMTP and 2 ended `unknown` after taking a connection near the end of their 60 s combined timer (forcing 2 extra connection replacements). With B193b, waiting messages return to `campaign_wait_queue` and messages that take a ready connection get a full 60 s send deadline: all **150/150 readers** received the campaign once (`0 failed`, `0 unknown`, `0 twice`), reusing just the 2 initial connections.
- **Stuck transactional send & 14/s over 10 connections:** Unchanged — 150/150 sent, 0 failed, 0 unknown; the stuck transactional send was attempted once and stayed `unknown`.
- **Silent after DATA, 100/s, 2 connections:** All campaigns finished cleanly with `0 twice`. Messages that never got a connection retried up to the 5-attempt wait limit (4 requeues with 1/2/4/8 s backoff) and then stopped permanently as `failed` (`connection_wait_timeout`) instead of looping forever.

## Healthy throughput

```sh
for pass in 1 2 3; do
  bun test/perf/projects/throughput.ts "$BEFORE" "before-$pass" 2000 5000
  bun test/perf/projects/throughput.ts "$AFTER" "after-$pass" 2000 5000
done
```

Alternating runs with ten connections and no rate cap, timing 2,000 asynchronous transactional requests and one 5,000-recipient campaign through the last message at the sink (messages per second):

| Pass | Outbox before | Outbox after | Campaign before | Campaign after |
|---|---:|---:|---:|---:|
| 1 | 113.0 | 118.9 | 1466.6 | 1495.2 |
| 2 | 115.6 | 119.1 | 1472.2 | 1392.3 |
| 3 | 118.2 | 112.1 | 1539.3 | 1370.5 |
| Median | 115.6 | 118.9 | 1472.2 | 1392.3 |

Median outbox throughput is within noise (`+2.9%`). Campaign median moved from `1472.2` to `1392.3 msg/s` (`3.40 s` to `3.59 s` for 5,000 recipients, `+0.19 s`) reflecting the per-batch `campaign_wait_queue` probe and the fresh `addressRejected` check right before push.

## Mutations

Each required B193b mutation (plus the R2 cursor wait-queue ownership mutation) was applied temporarily against the implementation and run with `bun test --bail`; all 10 targeted variants failed their expected tests and were reverted cleanly.

| Mutation | Target | Observed failure |
|---|---|---|
| 1a. An `unknown` message goes back in the queue | `src/messaging/sends.ts` | `distinct outcomes: not-permitted, build/local, and refused connections never count as wait-timeout and never requeue` failed. |
| 1b. An `unknown` message goes back in the queue | `src/campaigns/runner/runner.ts` | `two connections: a stuck campaign message ends alone, beside a 1:1 message that is being sent and one that waits` failed. |
| 2a. A message that had a connection goes back | `src/messaging/email.ts` (`cancel`) | `transactional sync & async with idempotency: waiting sends return to queue and deliver once` failed. |
| 2b. A message refused on a connection goes back | `src/messaging/sends.ts` | `distinct outcomes: not-permitted, build/local, and refused connections never count as wait-timeout and never requeue` failed. |
| 3a. The requeue limit is dropped | `src/messaging/sends.ts` | `server stuck for good: campaign and sends stop at the wait limit with connection_wait_timeout` failed. |
| 3b. The requeue limit is dropped | `src/campaigns/runner/runner.ts` | `server stuck for good: campaign and sends stop at the wait limit with connection_wait_timeout` failed. |
| 4. A message that wasn't permitted counts as one that waited | `src/messaging/email.ts` | `1:1 mail that wasn't permitted while waiting uses neither text and never goes out later` failed. |
| 5a. The second eligibility check is left out | `src/campaigns/runner/runner.ts` | `eligibility recheck while waiting: unsubscribe (double vs single opt-in), blocklist, delete, and address policy` failed. |
| 5b. The second eligibility check is left out | `src/messaging/sends.ts` | `eligibility recheck while waiting: unsubscribe (double vs single opt-in), blocklist, delete, and address policy` failed. |
| 6. Cursor `isWaiting` guard is dropped | `src/campaigns/runner/runner.ts` | `cursor rewind across an active campaign_wait_queue row preserves backoff and wait attempts` failed. |
