# Inbox storage and delivery (B192a)

Measured on 2026-12-22 on a shared Linux x64 host with Bun 1.5.0 (9749a871a), WAL, synchronous FULL and a disk-backed temporary directory. These are local observations. The tests use invented mail, no external services and no live credentials.

## Parsing and durable delivery

Delivery now launches a parser child. The first implementation in `8c6d734c` ran a worker thread. Its longest observed gap was 77 ms on the ordinary samples, but a hostile input could exhaust the server's memory. The child has a separate heap and can be killed while postal-mime is still building its strings. The parent checks Linux VmRSS every 5 ms, kills the child above 512 MiB and sets a 15 s deadline on the injected clock. Sampling can overshoot, especially on a busy server. The limit applies per parser, so intake and import must still process messages serially. A 384 MiB threshold also stopped a valid attachment during measurement. The large HTML sample alone reached 427,298,816 bytes of parser RSS.

Run after building the production executable. The regular harness runs the parser in a second invocation of itself. For the hostile cases the compiled harness starts the production executable in parser mode, since the intake endpoint still returns 404.

```sh
d=$(mktemp -d "$TMPDIR/inbox-compiled.XXXXXX")
exe="$PWD/dist/iglo.email"
bun build --compile --aot ./test/perf/inbox.ts --outfile "$d/bench" &&
  (cd "$d" && ./bench --storage-only)
bun build --compile --aot ./test/perf/inbox-limits.ts --outfile "$d/limits" &&
  (cd "$d" && for n in 10 20 39; do
    systemd-run --user --scope -p MemoryMax=1G -p MemorySwapMax=0 ./limits "$exe" "$n"
  done)
rm -rf "$d"
```

A 1 ms interval measures the longest main event-loop gap including the first and final intervals. Each sample is constructed before timing. The direct run parses in the calling thread. Delivery includes starting the child, reading the result, compressing and hashing, syncing and renaming files, committing the message and checking the attachments. SHA-256 covers the bytes on disk, updated after each write of up to 1 MiB.

| Input | Bytes | Direct parse gap (ms) | Delivery elapsed (ms) | Delivery gap (ms) |
| --- | ---: | ---: | ---: | ---: |
| One base64 attachment | 41,942,990 | 594 | 1,414 | 92 |
| 100 base64 attachments | 41,939,146 | 510 | 7,245 | 73 |
| HTML body | 41,943,040 | 712 | 1,135 | 133 |

The samples compress well. Incompressible mail would write more bytes. The host was heavily loaded. Serial delivery of 100 distinct small messages took 7.456 s (13.4/s, longest gap 96 ms), compared with 2.461 s (40.6/s) on the earlier worker run. These runs differ in host load as well as parser isolation and hashing.

### Mixed text expansion

Each multipart/mixed message contains a text/plain part of repeated `<` and an HTML part containing `<p>x</p>`. Escaping that text was enough to kill the original worker and server together in the [first review](https://github.com/iglo-tech/iglo.email/pull/316#issuecomment-7951957772). Each row below ran in a new 1 GiB cgroup with swap disabled. The peak covers the whole group, including the driver and parser. Production executable SHA-256 was `870b8a2aa95f546605de6574d14e7ce8c29f9f8c406e2cc3e0ba5f42149bb6e4`.

| Text (MiB) | Delivery (ms) | Main-loop gap (ms) | Peak bytes |
| ---: | ---: | ---: | ---: |
| 10 | 1,035 | 25 | 530,595,840 |
| 20 | 806 | 24 | 551,211,008 |
| 39 | 826 | 42 | 592,777,216 |

All three used the fallback. The driver verified sender, subject and Message-ID, streamed back and compared every raw byte, then delivered a second message and checked its preview.

## 200,000 messages

One mailbox holds the 103 deliveries above and synthetic rows up to 200,000, one thread per message. The synthetic rows tie on date, vary in folder, flags and draft state, and include 200 hits for Łódź. The harness runs ANALYZE, prints EXPLAIN QUERY PLAN for both scopes and fails on an unindexed scan of the driving thread or message table. Times are medians in ms for five first-page calls (50 rows by default), including projection into API types.

| View or query | All mailboxes | Mailbox filter | Plan |
| --- | ---: | ---: | --- |
| Inbox | 0.198 | 0.238 | inbox_folder, inbox_folder_box |
| Archive | 0.184 | 0.190 | inbox_folder, inbox_folder_box |
| Spam | 0.197 | 0.246 | inbox_folder, inbox_folder_box |
| Trash | 0.230 | 0.237 | inbox_folder, inbox_folder_box |
| Sent | 0.275 | 0.166 | inbox_sent, inbox_sent_box |
| Drafts | 0.179 | 0.186 | inbox_drafts, inbox_box_drafts |
| Starred | 0.183 | 0.240 | inbox_starred, inbox_starred_box |
| `is:unread` | 0.229 | 0.256 | inbox_recent, inbox_recent_box |
| `has:attachment` | 0.076 | 0.068 | inbox_files_recent, inbox_files_box |
| `lodz` | 3.049 | 2.966 | FTS5, integer primary keys and sort |
| `from:sender subject:sample` | 69.942 | 60.082 | FTS5, inbox_recent or inbox_recent_box, inbox_conversation |

The broad query matches nearly all messages. The earlier plan sorted qualifying threads and took 287.448 and 298.993 ms. Now a probe for the 4,097th FTS hit switches to testing matching message ids against threads in date order. No hits are discarded. The harness checks that the first two pages contain 100 distinct threads. SQLite still builds a set of matching rowids, so the timings are workload dependent. The unread count and most recent 20 unread threads together took 4.492 ms (11-run median) with inbox_unread.

### Very long conversations

The [second review](https://github.com/iglo-tech/iglo.email/pull/316#issuecomment-7952086443) measured a 10,000-message thread at `8c6d734c` under load. Opening it took 420–450 ms, marking it read 470 ms, restoring from spam 900 ms, adding a delivery 130–150 ms, merging on delivery 510 ms and claiming it for purge 410 ms. These operations remain synchronous and are follow-up work. The indexed page timings above cover many separate conversations.

## Existing sending

The initial harness run (omit `--storage-only`) timed 100 journal entries, each inserted, claimed and marked sent in three separate commits. Medians of seven batches in ms after a warm-up follow. The final column repeats the measurement after loading the inbox.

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

## One-off IMAP import (B192d)

A compiled AOT harness imported 20,000 distinct small messages from one local TLS INBOX. Each had a Message-ID, From, Subject and a five-byte body. The harness shares the importer's process with the fake server, drives the project delivery function and writes job progress to SQLite after every message. The timers include connection, authentication, listing, fetching, parsing, durable file writes, indexing and progress commits. They exclude fixture setup and the HTTP and CLI clients.

| B192a base during the run | Elapsed | Messages/s | Peak harness RSS | Longest event-loop gap |
| --- | ---: | ---: | ---: | ---: |
| `8c6d734c`, parser worker | 1,298.410 s | 15.4 | 61.7 MiB | 504.7 ms |
| `3ecbd555`, parser child and stored-file hashes | 2,889.448 s | 6.9 | 54.1 MiB | 433.0 ms |

The second run includes launching and waiting for 20,000 parser processes. Linux maxRSS measures the harness and fake server together and excludes child RSS. See the parser memory measurements above. A 5 ms interval samples the gap between callbacks. Both runs used one connection, full synchronous commits and a shared disk-backed host. Load varied substantially during the runs, so the difference cannot be attributed to the parser alone. The later B192a identity and parser scheduling changes and the shared download turn landed after the child measurement began. The compiled integration tests exercise those changes.

To repeat with the current parser, use an empty disk-backed directory and let the first invocation generate a test certificate.

```sh
d=$(mktemp -d "$TMPDIR/imap.XXXXXX")
bun test/perf/imap.ts "$d" &&
  bun build --compile --aot ./test/perf/imap.ts --outfile "$d/bench" &&
  NODE_EXTRA_CA_CERTS="$d/cert.pem" "$d/bench" "$d" 20000
rm -rf "$d"
```

### Review follow-up, 500 messages

With the merged core, the harness times parser launch through child exit, the remainder of delivery (including the file syncs, database commit and parser result handling), progress writes and the remaining time including TLS and IMAP. Timings are wall seconds on the shared host. Use the command above with 500 in place of 20000.

| Run | Total | Parser child | Remaining delivery | Progress | Other | Peak harness RSS | Longest gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Per-message progress, static IMAP import | 64.242 | 38.017 | 19.623 | 5.884 | 0.718 | 53.2 MiB | 135.2 ms |
| Timed checkpoints, lazy IMAP import | 57.740 | 30.988 | 25.189 | 0.842 | 0.722 | 53.7 MiB | 159.5 ms |

The second run took 115.5 ms per message. The parser still runs in a fresh, memory-limited process per message. Deferring imapflow also defers its logger dependency until an import connects. The largest directly avoidable cost was an extra synchronous progress commit on every message. The second run checkpoints roughly once per second and at folder boundaries. Raw mail still commits individually. Variations in storage and child times make these observations unsuitable as a fixed speedup estimate. Loopback IMAP and all other overhead together took 1.4 ms per message. These measurements do not predict the benefit of prefetch on a high-latency network.

### Content identity and UID checkpoints

On the same loopback source, importing a settled UID twice fetched its source twice at `7fdcba7f` and once with the new checkpoint table. The three-message regression downloads three sources on the first run, zero on the second and three after UIDVALIDITY changes. The first run now commits the checkpoint after delivery, at most 256 records per batch.

For the identity comparison I alternated the parser from `7fdcba7f` and the new parser in one Bun process, using the same 500 small messages as the harness. After one warm-up batch each, the median of five batches was 64.8 and 59.7 microseconds of process CPU per message respectively. There was no discernible increase for small messages. Large attachments cost one additional SHA-256 pass over decoded bytes in the parser child.

A 500-message AOT run during sustained CPU contention took 203.859 seconds, including 134.349 seconds waiting for parser processes. Peak RSS was 54.2 MiB and the longest gap was 599 ms. The host was running twelve concurrent CPU benchmarks during this sample. Its wall time is unsuitable for a comparison with the earlier runs.

### Identity from transfer-decoded MIME leaves

Compared with `6036371e`, hashing the original leaves showed no measurable extra CPU cost for these plain-text fixtures. For a 100-byte body the median fell from 48.92 to 36.16 microseconds per message (−12.76 µs). For a 1 MiB body it fell from 3.603 to 3.496 milliseconds (−0.107 ms). Treat the small differences as observations on a shared host.

Both versions ran in one Bun process with PostalMime 4.2.1. I alternated the order of the two versions each round, discarded one warm-up round and took the median of 11 rounds. Each batch called `parseMime` on the same UTF-8 text/plain message with a Message-ID, From and Subject and a body of repeated ASCII x bytes. The 100-byte batch had 2,000 calls and the 1 MiB batch had 20. The measure is user plus system CPU from `process.cpuUsage()` divided by the batch size. It excludes child startup, storage and IMAP.

## Backup and verification (B192h)

Measured 2026-12-22 on a shared Linux x64 host with Bun 1.5.0 and XFS under `$TMPDIR`. Each fixture had one project, 20,000 invented messages with distinct database identities, 40,000 UUID files and no uploads. Each message had separate copies of the same zstd-compressed MIME source and its 80 KiB random attachment. The timings cover a compiled whole-instance backup including its verification before publication. Allocated bytes come from `du -sB1`.

### Stopped instance, historical controls

These were single runs. Separate verification followed backup without dropping caches, so these are warm-cache observations.

| Build | Backup (s) | Allocated bytes | Separate verification (s) |
| --- | ---: | ---: | ---: |
| B192a (8c6d734c), mail omitted | 1.281 | 30,879,744 | 0.537 |
| Initial mail copy, one sync after every file | 492.370 | 3,393,368,064 | 12.887 |

The initial copy used 11.7 s user and 14.9 s system CPU. The historical control and serial executable SHA-256 values were `954ec8dfcfb74532d8d163f2a5d25bad2d70782aa5ad7570c59c90c409b55ef6` and `f8026af1bb0d860d2a3593669a4a1d4a274b698eb7e93e7bf84aba84c283d74f`. Separate verification of the serial copy used `134565672cc08d4e4d64bce6f38cef3e8fec4ec25348eb2715e4cae155bb0e18`.

### Running server, three runs per setting

The two AOT builds came from `105edd17057a6715e785b7ff602eb7325c29e166` (B192a at `6b5ae77a`), differing only in `PARALLEL` in `src/backup/inbox.ts`. Both copied independent files, waited for every sync and streamed the bytes through SHA-256 against the database. The review changes to diagnostics and file counts came afterwards. SHA-256 of the eight-way executable was `98e33a69f2524acd67bb84162099c4fbab875142376cc7b9cdece1f9a79a2a4e`, and the 32-way executable was `18a98ba3e27fccf5b99ae930021f1697d973873e2233e4cb530480957df433a3`.

All six backups read the same files on one running server. A single client created subscribers over HTTP, waiting 15 ms after each response. A Bun preload around the server's `Database.prototype.run` timed each project database `COMMIT` with `performance.now()`, including background commits. The server used WAL and synchronous FULL. The fixture used synchronous OFF only while seeding. Each run had a five-second baseline with the client active. After each backup the driver measured the directory and removed it before the next baseline. The subscriber database grew during the experiment. Output occupied 3,396,829,184 to 3,401,969,664 bytes. Budget about 3.16 GiB for **each** retained copy here, even without mail changes. Forced replacement needs space for both copies until publication.

`PARALLEL` limits the syncs that are queued. Bun runs them on a thread pool of one thread per CPU thread, so on this 12-thread host the rows labelled 32 had 12 syncs in flight (counted in review) and the rows labelled 8 had 8. A host with 8 threads or fewer sees no difference between the settings, and one with 2 or 4 takes longer than these figures.

The table follows execution order. Commit times are in milliseconds. Each percentile uses the sorted sample at index `floor((n - 1) × p)`. The last column subtracts that run's baseline p99 from its backup p99.

| `PARALLEL` | Backup (s) | Baseline commits | Baseline p99 | Backup commits | p50 | p95 | p99 | Max | p99 change |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 8 | 71.25 | 105 | 74.10 | 1,618 | 24.63 | 59.44 | 127.30 | 272.19 | +53.20 |
| 32 | 49.28 | 144 | 47.14 | 1,133 | 28.50 | 63.77 | 144.34 | 336.03 | +97.20 |
| 32 | 32.91 | 160 | 40.75 | 854 | 17.68 | 60.21 | 134.50 | 203.78 | +93.74 |
| 8 | 109.29 | 152 | 40.91 | 2,802 | 19.91 | 50.35 | 96.79 | 345.04 | +55.87 |
| 8 | 124.01 | 133 | 86.02 | 3,532 | 14.88 | 43.11 | 80.41 | 217.84 | −5.61 |
| 32 | 95.97 | 137 | 81.13 | 2,563 | 19.52 | 45.86 | 91.29 | 224.29 | +10.15 |

I kept 32 because its median elapsed time was 49.28 s against 109.29 s with eight, a 55% reduction (31%, 70% and 23% in the three adjacent pairs). The cost was higher tail latency. The median of the three run-level p99 values was 134.50 ms with 32 and 96.79 ms with eight. The median paired p99 increase was 93.74 ms and 53.20 ms respectively. The worst individual commits were 336.03 and 345.04 ms. Shared CPU and disk load varied considerably, caches were not reset and the baselines were short. These runs support a local trade-off and give no latency guarantee.

An earlier single running-server sample on a separate fixture took 39.875 s with 32 and 2.508 s for immediate warm-cache verification. Its commit p99 rose from 50.74 to 157.10 ms. That executable was `4f4304bc20a84cd1ae007680d80fbe8b8228d3b60c6a0572b47ffcc786605bb1`. The table excludes that sample and the preliminary pair that used a different verification algorithm.

## B192b intake scheduling

With 50,000 unrouted rows due together after an address change, the old query at `6848ed66` used `inbox_due` and a temporary B-tree for ordering. SQLite now merges the pending and delivered scans of that index and looks up the first unrouted row only if both are empty. `EXPLAIN QUERY PLAN` showed no temporary sort for either lookup.

| First row due | Previous median (ms) | Indexed median (ms) |
| --- | ---: | ---: |
| One pending row after 50,000 unrouted rows | 9.307 | 0.021 |
| First unrouted row after removing that pending row | 10.634 | 0.026 |

Bun 1.5.0, in-memory SQLite with the instance 0007 schema and safe integers. All rows had the same due time and no lease. Each pair ran the previous query and the new `intakeStore.due` with that time and checked the selected ID. Each median covers 31 pairs after one warm-up pair. The timings cover selection alone and vary with host load.

## B192b catch-all deliveries

A local two-project instance received a message with `team@example.com` in the SES trace and a folded To list of `z0@example.com` through `z4999@example.com`. One mailbox owned the domain. The signed SNS case also named the list in the envelope. The HTTP S3 fixture held the raw object. Timing began with enabling the sweep or posting SNS and ended when S3 received the delete. A 1 ms interval sampled `performance.now()` in the server process and advanced the test clock by zero to release the loop’s yields.

| Source | Addresses in To | Median elapsed (ms) | Longest gap (ms) |
| --- | ---: | ---: | ---: |
| Sweep | 1 | 139.7 | 23.1 |
| Sweep | 5,000 | 208.2 | 20.8 |
| SNS | 1 | 88.5 | 20.3 |
| SNS | 5,000 | 123.7 | 34.1 |

Three runs per row on Bun 1.5.0. With 500 addresses, a separate single sweep at `d79b692e` took 4,520 ms and the longest gap was 4,369 ms. Grouping by mailbox brought that sample to 152 ms with an 18 ms gap. Load varied on the shared machine. An earlier run during development saw a 141.5 ms gap at 5,000 addresses. The regression tests count the durable writes per mailbox, independently of timing.

For a leading Received field ending in `for `, repeated `@` and `>x`, the sweep header reader took 4.7, 7.7, 12.8 and 23.6 microseconds per call at 2,000, 4,000, 8,000 and 16,000 repetitions respectively. Each figure is the median of 31 batches of 100 calls after one warm-up batch.
