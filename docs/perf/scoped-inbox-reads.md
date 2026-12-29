# Scoped inbox lists and search

Run `bun test/inbox/measure-scoped-reads.ts` with Bun 1.5.0 on Linux x64.
The fixture has one mailbox and 5,000 synthetic one-message conversations with
the same timestamp. All match one project. The legacy reader uses its stored
thread fields on the same instance database. Both staged readers derive the
page from visible messages. Each cell is the median of 21 warm calls in
milliseconds after discarding the first call. The default page has 50 rows.

| Query | Legacy | Owner | Project |
| --- | ---: | ---: | ---: |
| Inbox | 0.098 | 7.107 | 8.451 |
| FTS matching all rows | 0.807 | 14.011 | 15.804 |
| FTS matching one row | 0.067 | 0.420 | 0.294 |

The staged reader groups matching rows before paging and then collects
participants and badges for the page. Broad searches pay for grouping the
full matching set. The legacy thread indexes cannot provide the visible
subset's order or counts. These numbers measure synchronous query and
projection time on this host. They exclude delivery, HTTP and file access.
Recheck broad queries on larger stores before activation.

## Thread changes and expiry

The same fixture also measures alternating star changes on 50 threads and
claiming successive batches of 25 expired messages in write transactions.
One message per thread gives both readers the same amount of work. The
fixture has no files. The purge timing includes tombstones and database
cleanup and excludes unlinking files. Each cell is the median in milliseconds
of 21 calls after one warm-up.

| Operation | Legacy | Scoped owner |
| --- | ---: | ---: |
| Star or unstar 50 | 11.514 | 5.807 |
| Claim 25 expired rows | 13.823 | 20.593 |

The staged reader updates stars in one statement. Expiry checks individual
holds and rebuilds references for surviving conversations.
