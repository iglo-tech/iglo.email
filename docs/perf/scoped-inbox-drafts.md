# Staged Inbox draft and send measurements

Run `bun test/inbox/measure-scoped-drafts.ts` with Bun 1.5.0 on Linux.
Each pass creates a fresh synthetic SQLite database and mailbox and times 100
sequential draft creates, send claims, raw file writes, local stream deliveries
and settlements. The sink consumes the stored From header and no network traffic
is generated. Empty bodies and no attachments isolate the cost of the write path.
Setup, migrations and cleanup are outside the timer.

| Path | Three runs (ms) | Median per message (ms) |
| --- | --- | --- |
| Legacy project store and send | 3020, 3016, 3079 | 30.20 |
| Staged instance handlers, mapped project | 4291, 4274, 3427 | 42.74 |

The staged median was 12.54 ms higher per message on this shared host. The
staged run also includes synthetic request creation, scope and revision
checks, evidence storage and JSON responses. The legacy baseline calls the
existing store and send functions directly. This measures the combined
overhead for this fixture. It does not isolate SQLite costs or predict SMTP
throughput. The benchmark alternates the order of the two paths.

## Provenance after deleting an intermediate draft

Compared an archive of 78482ff2 with 48656b5b on the same host, Bun 1.5.0.
For each revision, use `drafts()` from `test/inbox/draft-fixture.ts`, create
one owner draft from the fixture input, then time 500 sequential owner
`POST /drafts` calls with the same input and `forward_message` set to the
first draft's UUID. Read the database size after a truncating WAL checkpoint
before and after the batch. No messages leave the fixture.

| Revision | Database before batch | Database after batch | Batch time |
| --- | ---: | ---: | ---: |
| 78482ff2 | 606,208 B | 1,503,232 B | 5,050 ms |
| 48656b5b | 614,400 B | 1,507,328 B | 5,271 ms |

The new table and index added 8 KiB before the batch. Final sizes differed
by one 4 KiB page. Random UUIDs affect page occupancy, and this single run
on a shared host gives no reliable estimate of a per-draft time difference.
