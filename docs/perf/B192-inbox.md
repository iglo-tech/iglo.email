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

## Backup and verification (B192h)

Measured 2026-12-22 on the shared Linux x64 host with Bun 1.5.0 and XFS under `$TMPDIR`. One project had 20,000 invented messages with distinct database identities. Each had a separate copy of the same zstd-compressed MIME source and its 80 KiB random attachment. There were 40,000 UUID files and no uploads. I timed one compiled whole-instance backup per build including its check before publication. Allocated bytes are from `du -sB1`.

| Build | Backup (s) | Allocated bytes | Separate verification (s) |
| --- | ---: | ---: | ---: |
| B192a (8c6d734c), mail omitted | 1.281 | 30,879,744 | 0.537 |
| Initial mail copy, one sync after every file | 492.370 | 3,393,368,064 | 12.887 |
| Final mail copy, up to 32 concurrent syncs and database hashes | 39.875 | 3,396,947,968 | 2.508 |

The first two runs used a stopped instance. The initial mail copy used 11.7 s user and 14.9 s system CPU. The follow-up used a fresh fixture of the same shape with the server running. For the last run I added the new columns and populated the database hashes on that synthetic fixture, keeping exactly the same files as the two concurrency trials. The final build streams the stored bytes once for verification. A purge retry reuses immutable copies and defers all mail syncs and hashes until a complete set exists. Each retained backup adds about 3.16 GiB here, even if no mail changed. A forced replacement needs space for both copies until publication.

### Running server

One local client posted subscribers over HTTP, waiting 15 ms between completed requests. A preload in the server timed each project database `db.run("COMMIT")` with `performance.now()`. The samples include other project commits. Each baseline lasted five seconds. The first pair used the same server and the same verification code. The final run used the updated B192a server. No log or data from a real mailbox was used.

| Run | Backup (s) | Commits | Median (ms) | p95 (ms) | p99 (ms) | Max (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Before concurrency trials | — | 151 | 12.23 | 28.93 | 38.56 | 42.95 |
| 32 in flight | 62.512 | 1,551 | 21.14 | 56.71 | 126.70 | 214.20 |
| 8 in flight | 53.690 | 1,487 | 16.92 | 44.50 | 121.43 | 516.85 |
| Before final run | — | 147 | 15.46 | 37.53 | 50.74 | 73.03 |
| 32 in flight, database hashes | 39.875 | 1,009 | 21.04 | 60.15 | 157.10 | 304.82 |

I chose 32 for its lower observed worst commit stall in the paired trials. Eight finished sooner and had a lower p99. Shared load and cache state varied, so these single samples do not establish an optimum. The backup writes independent files and waits for every sync, then checks the copy before publishing. Uploads retain their existing copy path.

Executable SHA-256 values for the control, serial copy, 32, 8 and final runs respectively:

```text
954ec8dfcfb74532d8d163f2a5d25bad2d70782aa5ad7570c59c90c409b55ef6
f8026af1bb0d860d2a3593669a4a1d4a274b698eb7e93e7bf84aba84c283d74f
9a71b2c04c598302c1c8893322d623453884d1d259ad1a423bbb5573b107455c
9d5234af4db07baefda51ded95c854ab8e15a9d708cf9e194661ebfd5e795e76
4f4304bc20a84cd1ae007680d80fbe8b8228d3b60c6a0572b47ffcc786605bb1
```

The separate verification of the initial serial backup used `134565672cc08d4e4d64bce6f38cef3e8fec4ec25348eb2715e4cae155bb0e18`.
