# Staged instance Inbox storage

Run `bun test/inbox/measure-instance-storage.ts` on Linux. On 2026-12-29, Bun 1.5.0 with SQLite WAL and synchronous FULL gave the following medians across three fresh directories per configuration. Each directory held one instance database and one project database at project schema 43. The baseline wrote to the project. The staged run kept its project tables empty and wrote to the instance. The running service still uses the baseline delivery path.

| Metric | Instance 8, project mail | Instance 9, instance mail |
| --- | ---: | ---: |
| Combined empty databases | 1,196 KiB | 1,564 KiB |
| Database growth for one mailbox and 500 messages | 876 KiB | 1,144 KiB |
| Cumulative receive transaction time | 3,830 ms | 4,191 ms |

The staged schema adds 368 KiB before delivery. The empty size was remeasured after adding the 4 KiB generation table. The delivery runs predate that table, which stays empty during delivery. The extra 268 KiB of growth includes the per-message state, replay ordering, recipient indexes and provenance for two matches per message, one tagged and one catch-all. Both runs wrote the same 54,170 original MIME bytes before compression. Sizes count database files after truncating the WAL and exclude external files. Random UUIDs affect page occupancy.

The script alternates run order. Receive timings were 3,417, 3,858 and 3,830 ms before and 4,088, 4,228 and 4,191 ms after. They include transaction commit and exclude MIME parsing, original file writes, hashing and network work. The host was shared. These numbers characterize this synthetic storage workload only.
