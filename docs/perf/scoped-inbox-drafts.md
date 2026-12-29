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
