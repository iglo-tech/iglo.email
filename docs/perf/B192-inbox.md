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

### Mailbox domain and address filters

On 2026-12-28, `bun test/perf/inbox.ts --storage-only` ran on a shared Linux x64 host with Bun 1.5.0, first on an archive of `9318b2ea`, then with the identity filter. The unchanged mailbox lists took 0.280 / 0.157 ms (Inbox), 0.205 / 0.104 ms (Sent) and 0.312 / 0.121 ms (Drafts) before / after. These short timings vary with host load.

On the same 200,000-message fixture, the new first-page address and domain filters took 1.213 and 0.154 ms respectively. The matching synthetic messages were outgoing. A domain with no matches took 50.330 ms. SQLite walks `inbox_folder_box` in cursor order and probes `inbox_conversation` for each candidate until it fills the page or exhausts the folder. Rare identities can therefore cost more on larger mailboxes.

### Internationalized senders in imported mail

On 2026-12-28 the source archives for the preceding comparison were checked against Git. SHA-256 prefixes for `git archive` were `7ab48fd0fd9616c9` at `9318b2ea` and `2c80387817e0aa83` at `590e87da`. The latter was the control for this measurement. SHA-256 prefixes for `src/inbox/search.ts` and `store.ts` were `0454791fdc83c5bd` and `789ccb39f5be9267` before, `e98afa82ba0f328c` and `9abe96e7ab2670f7` after.

The same synthetic fixture ran on each version with Bun 1.5.0 on a shared Linux x64 host and XFS. It had 200,000 one-message conversations in one mailbox, all with the same timestamp. The first 100,000 were sent and archived. Every thousandth sender alternated between `konto@bücher.example` and `konto@xn--bcher-kva.example`. Each remaining multiple of ten used the subdomain `eu.bücher.example`. The rest used the primary address. The remaining 100,000 conversations were incoming, every thousandth delivered to the ASCII alias. Timings are first-page medians in ms over seven runs after `ANALYZE` and warm-up, with a page size of 50.

| Selection | Before | After |
|---|---:|---:|
| Sent, whole mailbox | 0.129 | 0.166 |
| Sent, primary | 0.142 | 0.160 |
| Sent, alias | 59.104 | 38.411 |
| Sent, exact domain | 62.990 | 39.665 |
| Sent, absent domain | 63.208 | 78.925 |
| Archive, alias | 61.201 | 38.499 |
| Archive, exact domain | 65.004 | 40.668 |
| Archive, exact domain with `subject:sample` | 87.811 | 64.467 |
| Inbox, alias | 32.173 | 31.579 |
| Inbox, exact domain | 35.523 | 33.649 |
| Inbox, absent domain | 66.757 | 66.860 |

Sent and Archive previously returned only the 50 ASCII senders. Both now return all 100 in two pages, from ID 100000 down to 1000 in steps of 1000, with no duplicates, subdomains or further cursor. The matching first page fills after about half as many candidates. A miss still visits all 100,000 sent conversations and costs about 16 ms more here. The incoming controls returned the same 100 matches in the same order. The plans were unchanged across all eleven queries. SQLite scans `inbox_sent_box` or `inbox_folder_box` in cursor order and probes `inbox_conversation`. Only non-ASCII outgoing From addresses need the domain conversion. There are no additional writes or indexes.

In a separate run of the original `bun test/perf/inbox.ts --storage-only` fixture after the fix, the mailbox Inbox, Sent and Drafts took 0.250, 0.218 and 0.302 ms. Its address, domain and absent domain queries took 2.160, 0.277 and 90.021 ms. Load varied between that run and the earlier run above. The paired fixture isolates the change in which senders match.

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

# 1:1 sending and message rendering (B192c)

## Existing sending

B192c lets the emailer build a message before sending it and keeps the server's replies in the outcome, on the path every campaign and transactional message takes. The control is `git archive 3ecbd555` (B192a before this change), with a frozen install and the project's AOT build. The harness and its arguments are those of the end-to-end section above. Runs alternated on the same shared host, whose load average was 45 to 60 on 12 threads throughout, so the absolute rates are far below that section's. SHA-256 of the control was `c613f29d24c513762f6c61bad2a19701013235b942c26774bfd4b4ed6b888924` and of the candidate `6ec392dc990248c01338bd72dc368c0bf4cd032355cafbfd01a824bb023bd325`. The candidate predates the merge of `23b81002`, which changes inbox storage only.

| Run order | Build | 300 transactional (s) | 2,500 campaign (s) |
| ---: | --- | ---: | ---: |
| 1 | after | 6.25 | 2.93 |
| 2 | before | 9.53 | 6.04 |
| 3 | before | 8.65 | 5.54 |
| 4 | after | 6.63 | 5.36 |
| 5 | after | 5.02 | 4.66 |
| 6 | before | 8.08 | 5.43 |
| 7 | before | 7.87 | 5.00 |
| 8 | after | 6.68 | 6.53 |

Over the four runs of each, 1,200 transactional messages took 34.13 s before and 24.58 s after, and 10,000 campaign messages 22.01 s before and 19.48 s after. Nothing in the change should make sending faster, so the difference is most likely the host's. The runs show no slowdown, but on a host this busy they cannot rule out a small one.

After the first review the emailer also streams 1:1 messages, drops list headers from them and keeps the replies to single recipients. The same harness compared `d1b843a5` with the result, alternating before, after, after, before, before, after at a load of about 20. SHA-256 of the later executable was `ff377387922aef967e6d8062f76d607fad618b7a8f1d7fec0e4c0be3d9807cee`.

| Build | 300 transactional (s) | 2,500 campaign (s) |
| --- | ---: | ---: |
| before | 3.44, 3.67, 4.71 | 2.56, 2.34, 3.73 |
| after | 3.91, 3.56, 4.07 | 3.74, 1.84, 1.97 |

In total 900 transactional messages took 11.82 s before and 11.54 s after, and 7,500 campaign messages 8.63 s and 7.55 s: no slowdown beyond the noise of this host.

## Rendering a message

Measured 2026-12-22 with `test/inbox/measure.ts` on the compiled executable, on the same shared 12-thread host. "Before" is `d1b843a5`, where the document was built in the server (SHA-256 `d3b6a1683f57496102c35afa6b0f9b6e964687dd2bf07ca8207e6d45a8d42198`). "After" builds it in a child process. Opening times are medians of 9 to 15 requests over HTTP. A second client asked for `/api/health` with 5 ms between requests, and its slowest answer bounds the longest gap in the event loop.

| Ordinary HTML | Before, load about 60 | After, load about 60 | After, load about 10 |
| --- | ---: | ---: | ---: |
| 20 kB | 2.8, 9.8 and 2.8 ms | 156 and 198 ms | 21 ms |
| 200 kB | 25, 41 and 160 ms | 211 and 495 ms | 42 ms |
| 2 MB | not finished in the 12 s allowed | 1,110 ms | 181 ms |

The child costs what starting the executable costs: a median of 31 ms over 15 starts at a load of about 20, with 45 MB of memory. With five times more work than threads on the host it was 150 to 200 ms. There is no quiet "before" run. Other requests gain: their slowest answer during these opens was 17 to 376 ms before, and 48 to 167 ms after at the same load (2 to 5 ms at the lower one).

| Hostile message, after | Open at 1 MB | Open at 2 MB | Slowest other answer |
| --- | ---: | ---: | ---: |
| `https://` and many `)` | 30 ms | 35 ms | 0.4 ms |
| Nested `url(cid:` in one style | 28 ms | 38 ms | 1.5 ms |
| One attribute, repeated | deadline | deadline | 3.4 ms |
| Many attributes on one tag | deadline | deadline | 5.1 ms |
| 99,000 open and 99,000 unmatched end tags | deadline | deadline | 70 ms (load 54) |

All but the last row are from the run at a load of about 10; at 54, the slowest other answer to any shape was 94 ms. Before, the first of these shapes stopped the server: it still answered nothing after five minutes, when I killed it. The deadline in these runs was 2 s. At a load of 54 the 2 MB ordinary message also missed it and showed as text, so I set it to 4 s, about twenty times what that message takes on a quieter host.

## Memory of a send with 25 MiB of files

`test/inbox/measure.ts <executable> send` uploads the files, starts the server again, resets the kernel's peak (`VmHWM`) and sends the message to a loopback sink.

| Build | Files | Before sending | Peak | Growth |
| --- | --- | ---: | ---: | ---: |
| Before | 20 MiB (25 MiB got 429) | 125 MiB | 192, 193, 192 MiB | 67 MiB |
| After | 22 and 3 MiB | 125 MiB | 139, 133, 136 MiB | 8 to 14 MiB |
| After, DKIM signed by us | 22 and 3 MiB | 96 and 124 MiB | 119 and 137 MiB | 13 to 24 MiB |
| After | 1 kB | 125 MiB | 126 and 127 MiB | 2 MiB |

These single sends led to a reservation of once the size of the files. The files repeated random 64 KiB blocks, and the sink read as fast as it could.

### Several at once, to a slow server

Review round 2 found that sends that this server signs with DKIM together hold much more: Nodemailer's signer keeps the encoded message in memory until it is sent. So a send now reserves 1.2 times the size of its files, or 2.4 times when the chosen mail server has a DKIM key. `measure.ts <executable> send 25 dkim 5` gives each message its own 25 MiB of random bytes, sends all of them at the same moment and pauses the sink 5 ms after each chunk. "Before" is eeaf58c5, which reserved 25 MiB for each. Both are compiled executables of the test build, measured at a load of 30 to 50.

| Build | Sends at once | Went out | Reserved | Growth, each run |
| --- | --- | ---: | ---: | --- |
| Before, signed | 5 | 5 | 125 MiB | 146, 168, 192 and 204 MiB |
| After, signed | 5 | 2, and 3 got 429 | 120 MiB | 48, 49, 64, 98 and 115 MiB |
| After, signed | 2 | 2 | 120 MiB | 40, 41 and 55 MiB |
| After, signed | 1 | 1 | 60 MiB | 0, 1, 3, 11 and 13 MiB |
| Before, not signed | 5 | 5 | 125 MiB | 132, 138 and 146 MiB |
| After, not signed | 5 | 4, and 1 got 429 | 120 MiB | 83, 94 and 112 MiB |

The process held 84 to 136 MiB before sending. Growth includes garbage that was not collected yet, so it varies. A refused send stays a draft, and it had waited 2 s for room. An upload reserves three times its file, so a 25 MB upload can also get 429 while a signed send of that size runs. Mail that Amazon SES signs is not affected: the server then has no key here.

### Many large drafts at once

Review round 3 found that drafts waiting for a renderer held their markup. `measure.ts <executable> drafts 40` saves 40 drafts of 3.9 MB at the same moment. "Before" is e8b02084, "after" lets such requests read their body only at their turn and limits those in line to 64 MiB of bodies. Both are compiled executables of the test build, measured 2026-12-23 at a load of 15 to 30.

| Build | Saved | Refused with 429 | At rest | Peak, each run |
| --- | ---: | ---: | ---: | --- |
| Before | 40 | 0 | 127 MiB | 508 and 513 MiB |
| At their turn, without the limit on bodies | 40 | 0 | 127 MiB | 423 and 459 MiB |
| After | 17 | 23 | 128 MiB | 357 and 375 MiB; 425 and 428 MiB in review |
| After, bodies counted as they arrive | 17 | 23 | 129 MiB | 349 and 364 MiB |
| The same, without a declared length (`chunked`) | 4 and 5 | 36 and 35 | 126 MiB | 290 and 309 MiB |

The bodies of refused requests still arrive and count until they are collected. Without a declared length nobody knows how much room a body will need, so many large ones at once take it from each other and more are refused; one or a few at a time are saved like any other. A draft of up to 64 KiB never waits for this and is never refused for it.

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

## Message ids that are never reused (B192c)

`inbox_messages.id` became `AUTOINCREMENT`, so an upload or a copy can tell the draft it began on from a later one with the same UUID. Inserting 2,000 messages of about 2 KB of text into an in-memory database, with the indexes, triggers and search of migration 42, took a median of 64 µs of CPU per message before and 65 µs after (nine alternating runs each, Bun 1.5.0, shared machine under load).

## B192i retention

On Bun 1.5.0 with in-memory SQLite, seed 30,000 intake rows, all done, dated 30 January 2026. Compare the store at `4be8c376` with the retention schema on the same data. Then mark every row kept. The clock reads 1 February. Figures are median microseconds per call over 11 batches after one warm-up, 1,000 calls per batch for selecting work and 50 for summary counts.

| Rows | Select next due row | Read counts |
| --- | ---: | ---: |
| Done, before | 1.46 | 2.52 |
| Done, after, default 0 | 3.54 | 4.14 |
| Kept, 30 days | 4.42 | 1,176.52 |

Changing 30 to 0 selected the first expired original in 3.96 microseconds. The expiry query uses the partial index on ingest time. The separate count scans retained entries and grows with their number. These timings exclude S3, parsing and file writes.

On a repeat with 30 of the 30,000 retained rows marked for recovery, the summary took 690 microseconds at `683914b2` (0 waiting) and 643 microseconds with failed recovery included (30 waiting). Both used the same batch sizes and in-memory setup. SQLite used a covering partial index for the 30 failures. The difference in timing is small enough to treat as noise.

### Requesting repair after restoring missing originals

On Bun 1.5.0 with in-memory SQLite, seed 29,970 retained rows and 30 failed rows whose originals were missing. Reset the rows before each request and alternate the order of the two versions. Median thread CPU time over 11 pairs after one warm-up pair, excluding setup and subsequent delivery work.

| Request | Before (`6cedc78b`) | With restored originals |
| --- | ---: | ---: |
| One retained id | 2.0 ms | Below 1 ms timer resolution |
| All eligible rows | 109.2 ms for 29,970 | 112.8 ms for 30,000 |

The single request uses the primary key. The bulk request changes state only for the 30 missing originals, avoiding a rewrite of the scheduling indexes on every retained row.

### Keeping a bulk repair report

On Bun 1.5.0 with in-memory SQLite, queue 30,000 retained originals and compare the store at `f33cd763` with the store that records the latest request and its start time. Reset the rows before each request and alternate the order of the versions. Median thread CPU time over 11 pairs after one warm-up pair, excluding setup and mail processing, went from 105.2 ms to 146.6 ms. The latter includes replacing the previous report with one row per original.

With half those requests complete and half pending, reading progress took 15.0 ms per request (median of 11 groups of ten reads). The settings page asks every two seconds while the latest request has outstanding work. The measurements exclude disk and network latency.

### Sharing the source digest across mailbox deliveries

A two-mailbox delivery at `e447dd0e` hashed the original once in intake and once per mailbox. Intake now passes its digest to both. On Bun 1.5.0, time `Bun.SHA256.hash(bytes, "hex")` with and without two further `new Bun.CryptoHasher("sha256").update(bytes).digest("hex")` calls on the same buffer filled with ASCII a. Median thread CPU time from `process.threadCpuUsage` over nine paired runs after one warm-up pair, excluding parsing, I/O and database work.

| Original | Before | Shared digest |
| --- | ---: | ---: |
| 10 MiB | 13.72 ms | 4.96 ms |
| 40 MiB | 56.85 ms | 18.92 ms |

### Checking raw mail before deleting an S3 original

On Bun 1.5.0, compare an archive of `58875492` with that archive plus the project file check. Each run uses a fresh two-project instance with zero retention, the injected clock, signed SNS notices and local HTTP S3. Alternate deliveries to one and two projects, using unique messages with 8 KiB of ASCII a appended to the body. Time from posting SNS until the S3 server receives DELETE. Discard the first delivery of each kind per run. Eight paired runs alternate which version goes first. Each run contributes six timings per destination count, 48 per version and count.

| Projects | Median of run medians before (ms) | After (ms) | Median paired change (ms) | Pooled median before (ms) | After (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 94.52 | 81.80 | −10.10 | 93.34 | 78.00 |
| 2 | 181.77 | 173.80 | −13.62 | 158.53 | 169.72 |

The extra work is one streamed SHA-256 read of the compressed raw file per new mailbox copy and a metadata check before deletion. On this shared host the paired changes for two projects ranged from −86 to +120 ms. The two-project pooled median increased by 11 ms while the median paired change was negative. The sample shows no consistent latency change. It does not measure large incompressible files or cold storage.

The fixture ran in process. SHA-256 of the production builds prepared by the test runner was `e1fae10d26f18928cf985af5ab06dfdb4e9451a1922b9799dd2a65cac86f9f41` before and `08ae5b8528c632f8fea2e3be5222deaec99381187eeceb5425ef1c06ce1e4ab0` after. The measured source hashes after the change were `062b1590eef848fab80a817847ded6b3fddd9551808daf322734eeff112d8ada` (inbox store), `81bd28a0e60eace62d41c275d241c84c31525cd910721b8fe479f8392d5d327b` (files), `b4cdd92c36e05587c42d641ef96fc79395cf9d17aa24196c7b72dcd6f287ac60` (project) and `514459a191317a6808f5b112fdf1b2f8b885a0513049f7bc90a4fc8c4dd01d37` (intake loop).

## B192b signed receipt ownership checks

On Bun 1.5.0, compare `9e24f92f` with the ownership change on the same four CPUs. Six rounds alternated which checkout ran first. Each fresh two-project fixture posted 14 signed notices for 8 KiB messages, alternating one mailbox and one in each project. Measure from posting to the local S3 server receiving DELETE. Discard the first pair per run, leaving 36 observations per case and revision.

| Destinations | Median before | Median after | 90th percentile before | 90th percentile after |
| --- | ---: | ---: | ---: | ---: |
| One mailbox | 72.5 ms | 70.6 ms | 103.0 ms | 106.4 ms |
| Two projects | 143.0 ms | 147.3 ms | 183.7 ms | 207.7 ms |

The medians moved by about 3% in either direction. Tail latency varied on the shared machine. Signed notices look up the exact, base and domain digests by key in each project and the instance. The production builds prepared by the test runner had SHA-256 `51686b3deb00391f843f1d8330089455ac9a4523eb7d0da4526dc43b219c2741` before and `f582ef4f37c223913c36ff7205fff4408b2cd0268d5e4f670745f4fab172d0af` after.

## Reply identity on IMAP delivery

On 2026-12-28 with Bun 1.5.0 and disk-backed XFS, run three fresh project databases per version. Give one mailbox 50 aliases on another domain. Deliver 50 synthetic messages serially through `createDelivery` with `imported: true`, each with a unique Message-ID, its own `supportN+ticket@example.org` recipient and an external Cc. Time message creation, child parsing, storage and reading each saved message to check `delivered_to`. Setup and IMAP network time are excluded.

| Version | Wall time per 50 messages (ms) | Correct base aliases per run |
| --- | --- | ---: |
| `792dcb32` | 2177, 2109, 2079 | 0 |
| With reply identity selection | 2095, 2157, 2104 | 50 |

The medians differ by 5 ms across 50 messages, within the variation on this shared host.

For the cross-project check, use two fresh project stores and alternate 20 messages between `support+case` and `support+vip`. The second project owns the exact VIP address and the importing mailbox has the base alias. Alternate which version runs first in three pairs. Without the ownership callback, 10 of 20 defaults were correct in each run (813, 819, 851 ms). With the other store’s mailbox lookup, all 20 were correct (832, 821, 853 ms). The timing includes delivery and reading back each message as above.
