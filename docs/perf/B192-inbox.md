# Inbox storage and delivery (B192a)

Measured on 2026-12-22 on a shared Linux x64 host with Bun 1.5.0 (9749a871a), WAL, synchronous FULL and a disk-backed temporary directory. These are local observations. The tests use invented mail, no external services and no live credentials.

## Parsing and durable delivery

The measurement executable embeds the same parser worker as the production AOT build. Its main entry point drives the public delivery function, since the intake route still returns 404. Run it outside the checkout to exercise resolution of the embedded worker.

```sh
d=$(mktemp -d "$TMPDIR/inbox-compiled.XXXXXX")
bun build --compile --aot ./test/perf/inbox.ts ./src/inbox/mime-worker.ts --outfile "$d/bench" &&
  (cd "$d" && ./bench)
rm -rf "$d"
```

A 1 ms interval measures the longest gap on the main event loop, including the first and final intervals. Each sample is constructed before timing. The direct run parses in the calling thread. The delivery run starts a worker, parses and copies the result, hashes and compresses the original, syncs and renames files, commits the message and checks the attachment count. The executable completed all three shapes from the temporary directory.

| Input | Bytes | Direct parse gap (ms) | Delivery elapsed (ms) | Delivery gap (ms) |
| --- | ---: | ---: | ---: | ---: |
| One base64 attachment | 41,942,990 | 622 | 1,097 | 65 |
| 100 base64 attachments | 41,939,146 | 468 | 1,982 | 23 |
| HTML body | 41,943,040 | 624 | 988 | 77 |

All three direct runs exceeded 200 ms. Worker delivery kept the largest observed gap to 77 ms. The repeated test content compresses well, so disk occupancy and throughput will differ for compressed or random attachments. Serial delivery of 100 distinct small messages took 2.461 s (40.6 messages/s, longest gap 28 ms). An earlier run took 1.800 s (55.6/s).

## 200,000 messages

One mailbox holds the 103 deliveries above and synthetic rows up to 200,000, one thread per message. The synthetic rows tie on date, vary in folder, flags and draft state, and include 200 hits for Łódź. The harness runs ANALYZE, prints EXPLAIN QUERY PLAN for both scopes and fails on an unindexed scan of the driving thread or message table. Times are medians in ms for five first-page calls (50 rows by default), including projection into API types.

| View or query | All mailboxes | Mailbox filter | Plan |
| --- | ---: | ---: | --- |
| Inbox | 0.251 | 0.216 | inbox_folder, inbox_folder_box |
| Archive | 0.235 | 0.146 | inbox_folder, inbox_folder_box |
| Spam | 0.140 | 0.239 | inbox_folder, inbox_folder_box |
| Trash | 0.303 | 0.228 | inbox_folder, inbox_folder_box |
| Sent | 0.201 | 0.159 | inbox_sent, inbox_sent_box |
| Drafts | 0.126 | 0.274 | inbox_drafts, inbox_box_drafts |
| Starred | 0.247 | 0.185 | inbox_starred, inbox_starred_box |
| `is:unread` | 0.168 | 0.164 | inbox_recent, inbox_recent_box |
| `has:attachment` | 0.046 | 0.058 | inbox_files_recent, inbox_files_box |
| `lodz` | 3.891 | 3.555 | FTS5, integer primary keys and sort |
| `from:sender subject:sample` | 287.448 | 298.993 | FTS5, integer primary keys and sort |

The broad query matches nearly all messages. SQLite collects candidate thread ids and sorts by recency before applying the limit. It can still block the caller for around 300 ms. Draft lookup uses inbox_thread_drafts and mailbox lookup uses the primary key. Before adding the two partial attachment indexes, the sparse attachment search took 43.735 and 46.272 ms. The count and most recent 20 unread threads together took 0.669 ms (11-run median) with inbox_unread, down from 15.07 ms.

## Existing sending

The same harness times 100 journal entries, each inserted, claimed and marked sent in three separate commits. Medians of seven batches in ms after a warm-up follow. The final column repeats the measurement after loading the inbox.

| Run | Schema 41 | Schema 42 empty | Schema 42 populated |
| --- | ---: | ---: | ---: |
| First | 1,692.454 | 1,682.743 | 1,628.685 |
| Second | 1,810.755 | 1,934.146 | 1,832.393 |

The migration leaves the sends table and its indexes unchanged. The two runs show variation in both directions. The populated database was 3.8% faster in one and 1.2% slower in the other.

### End to end through the dispatcher

I built the control with `git archive 581128b75c2bb36f6ad580a398c95b3aa7e7bc34`, frozen install and the project's AOT build. The same HTTP client and loopback SMTP sink drove both compiled programs, each time with a fresh data directory and receiving off. Run `MEASURE_DIR="$TMPDIR" bun test/perf/projects/throughput.ts <binary> <label> 300 2500`. The timer ends when the sink receives the last message. SHA-256 of the control executable was `4ca0b5328ab8ce9f98f53e37dfdfe817cd24886ef0512aa600ba1bde020c46f2` and the candidate was `9966623fb340916fa7f765d8342a9f1e4e23a87d822f7b7d5c9d4a8d80d9f62c`.

| Run order | Schema | 300 transactional (s) | 2,500 campaign (s) |
| ---: | ---: | ---: | ---: |
| 1 | 42 | 3.15 | 2.53 |
| 2 | 41 | 2.73 | 2.17 |
| 3 | 41 | 2.68 | 1.94 |
| 4 | 42 | 2.72 | 2.00 |
| 5 | 42 | 3.16 | 2.79 |
| 6 | 41 | 3.51 | 3.39 |

Pooling all three runs per binary, the 900 transactional deliveries took 8.92 s on each (101/s). The 7,500 campaign deliveries took 7.50 s before and 7.32 s after (1,000 vs 1,025/s). The shorter pilot with 500 recipients per campaign had medians of 1,547 and 1,521/s respectively over three runs. There was no aggregate slowdown in the longer comparison. Shared host variation was considerable and the medians in the longer runs favored the control. This measurement cannot rule out a small regression or predict throughput during concurrent intake.
