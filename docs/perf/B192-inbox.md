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

## Backup and verification (B192h)

On 2026-12-22 the same shared Linux x64 host ran compiled whole-instance backups on disk under `$TMPDIR`. One stopped project had 20,000 synthetic messages with distinct database identities, each with a separate copy of the same zstd-compressed MIME source and its 80 KiB random attachment. The 40,000 UUID files, databases and directories occupied 3,413,020,672 allocated bytes. There were no uploads. I timed one run per executable with shell `time`, including the check before publication, and measured the output with `du -sB1`. The separate verification column times `backup --verify` on that output.

| Build | Backup (s) | Allocated bytes | Separate verification (s) |
| --- | ---: | ---: | ---: |
| B192a (8c6d734c), mail omitted | 1.281 | 30,879,744 | 0.537 |
| B192h, mail included | 492.370 | 3,393,368,064 | 12.887 |

The B192h backup ran during other local tests and used 11.7 s user and 14.9 s system CPU. Each file is copied and synced individually as for uploads. Allow for several minutes of disk waits on a busy host. Each retained copy adds about 3.16 GiB here, even if no mail changed. A forced replacement needs space for both copies until publication. The 32-byte checksums took 1,280,000 bytes. Cache state and competing writes vary. These single runs are capacity examples, not thresholds.

Executable SHA-256 values were `954ec8dfcfb74532d8d163f2a5d25bad2d70782aa5ad7570c59c90c409b55ef6` (control), `f8026af1bb0d860d2a3593669a4a1d4a274b698eb7e93e7bf84aba84c283d74f` (backup) and `134565672cc08d4e4d64bce6f38cef3e8fec4ec25348eb2715e4cae155bb0e18` (separate verification after removing a second read of compressed sources).
