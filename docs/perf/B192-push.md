# Inbox overview and Web Push (B192e)

Measured on 2026-12-22 on a shared Linux x64 host with Bun 1.5.0, WAL, synchronous FULL and a disk-backed temporary directory. Local observations on invented mail. No push service was contacted.

## The overview

`bun test/perf/push-summary.ts` opens an instance with ten projects of 20,000 one-message threads each, 200,000 messages in all, and asks for each page 51 times over loopback HTTP. The times include the session check, both programs' HTTP work and, for the summary, the ten projects' unread counts and 20 newest unread threads each.

| Unread per project | `GET /api/instance/inbox/summary`, median | Projects page, median |
| --- | ---: | ---: |
| 2,000 | 2.6 to 3.8 ms | 1.8 to 3.4 ms |
| 20,000 (all) | 8.9 to 9.9 ms | 7.1 to 9.5 ms |

The ranges are two runs, the second at a host load above 20. The summary is about 9.7 kB. The cost grows with the unread count, which each project takes from the `inbox_unread` index. The work is synchronous, so the median is also about how long one poll holds the event loop.

## The loop

The push loop is new, so it has no earlier figure. Once a second it takes one write transaction on `instance.db`. With the maximum of 20 devices and nothing due that took 0.2 to 0.3 ms (101-run median). Project databases and the sending path are not touched.

With a backlog, 20 devices with 1,000 due notifications each, one claim takes 40 rows. The index on `(subscription_id, next_attempt_at, id)` replaced one on `(next_attempt_at, id)`, under which each device's rows were found by scanning and sorting.

| Due index | Claim statements, median | Claim with its commit, median |
| --- | ---: | ---: |
| `(next_attempt_at, id)` | 80 ms | 109 ms |
| `(subscription_id, next_attempt_at, id)` | 0.9 ms | 29 ms |

Both were measured in one run at a host load around 80; the commit is a synchronous FULL write.
