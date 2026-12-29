# Offline inbox generation storage

Measured on Linux x64 with Bun 1.5.0 on 2026-12-29 using
`IGLO_TEST_FAST_PASSWORD_HASH=1 bun test/backup/measure-generation.ts`.
The synthetic instance starts at schema 7 with two schema 43 projects, two
mailboxes, four received messages, two drafts with attachments, IMAP retries,
a push and a small upload. Both projects keep their holds. The explicit plan
maps one domain and retains both projects. The runner rehearses the sealed
backup, stages schema 9, verifies a new whole backup and runs an offline
smoke check on a disposable copy before exchanging directories.

| Directory | Logical file bytes |
| --- | ---: |
| Stopped input after backup | 2,294,178 |
| Published generation under hold | 2,613,666 |
| Retained input including the 4 KiB process lock | 2,298,274 |
| Original whole backup | 2,195,977 |
| Control directory including legacy rehearsal, migration snapshot and journals | 2,426,105 |

The published tree grew by 319,488 bytes. The measurement sums regular file
lengths after publication. It excludes the transient smoke copy and second
whole backup, filesystem metadata and SQLite temporary space. The tiny
fixture emphasizes schema overhead. Budget separately for message volume,
the retained input, any quarantine, both rehearsals and working space.

Repeated at `219c316a` with domain-change history and the generation-bound
control journal. Control bytes can vary with the absolute path and directory
identity. The admission estimate counts three source trees and a backup for
staging and rehearsals. It also reserves two project database lengths on
the SQLite scratch filesystem for the independent search rebuild and sort.
