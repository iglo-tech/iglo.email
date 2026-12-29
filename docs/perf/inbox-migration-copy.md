# Offline Inbox copy

Run `bun test/inbox/measure-migration-copy.ts` with Bun 1.5.0. This synthetic run on Linux x86-64 used the disk-backed temporary directory. The two projects each had 250 compressed inbound originals with evidence and alternate replay keys, one draft with an attachment, a merged thread, an import job, retry and deletion records, and a restore hold. The instance had a queued push. The source databases were closed and checkpointed.

| Data | Bytes |
| --- | ---: |
| Original instance database | 196,608 |
| Both original project databases including non-mail tables | 2,985,984 |
| Original Inbox files | 52,487 |
| Migrated instance database before copy | 598,016 |
| Migrated instance database after copy | 1,728,512 |
| Staged Inbox files | 52,487 |
| Private progress database | 28,672 |

The copy added 1,130,496 bytes to the prepared instance database. File bytes were unchanged. One run took 6,849 ms for copy including file and directory flushes and 111 ms for verification including rehashing both generations. These times depend on host load and filesystem latency. The measurement excludes backup, project snapshots and cleanup, publication, and transient rollback journals. A migration must budget those separately and retain the original generation.

With the generation marker schema and independent full-text verification (93c2be46), a repeat of the same fixture took 8,395 ms for copy and 112 ms for verification. The staged database grew from 602,112 to 1,736,704 bytes. Original and staged files each totaled 52,487 bytes and the progress database occupied 28,672 bytes. Verification rebuilds the search index from reconciled messages and compares term positions on every pass, including resume. Allow temporary disk space for SQLite's second index and sorted postings. The persistent sizes above exclude this scratch space.
