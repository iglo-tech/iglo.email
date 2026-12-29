# Staged instance Inbox import

On 2026-12-29, `bun test/inbox/measure-instance-import.ts` on Linux with Bun 1.5.0 compared the project importer and the instance owner adapter at `c6bc35bc`. Each sample starts with a fresh database and a mailbox. It imports the same 20 small synthetic EML files serially, then retries all 20 and verifies every duplicate result. The script alternates the order of the two paths across three pairs.

| Measurement | Project | Instance owner |
| --- | ---: | ---: |
| Import ms per batch | 862.58, 795.51, 765.88 | 769.30, 763.72, 785.02 |
| Median import ms | 795.51 | 769.30 |
| Exact retry ms per batch | 1.37, 1.11, 0.81 | 2.29, 1.91, 1.77 |
| Median exact retry ms | 1.11 | 1.91 |
| Database growth after WAL truncation | 20 KiB | 20 KiB |

These figures include MIME parsing in the child, original file writes and commits. Growth excludes external files. Instance mail has no source records in this workload and stays owner-only. Timing excludes HTTP, IMAP, signature verification and runtime authentication. The small sample and shared host do not establish a throughput improvement. Exact instance retries recheck authorization in a transaction.
