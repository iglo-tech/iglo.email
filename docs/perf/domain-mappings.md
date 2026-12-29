# Instance domain mapping storage

Measured with Bun 1.5.0 on fresh in-memory SQLite databases with foreign keys enabled. Applied the instance migration catalog through version 7 and then separately through version 8. Measured allocated pages with `PRAGMA page_count` at 4096 bytes per page, excluding WAL and project databases.

| Synthetic registry | Version 7 | Version 8 |
| --- | ---: | ---: |
| Empty | 192 KiB | 220 KiB |
| 100 nonprimary projects | 192 KiB | 228 KiB |
| Same projects with 1,000 assignments | unavailable | 360 KiB |

Used registry additions for slugs p0 through p99, names P0 through P99 and hosts p0.example.test through p99.example.test. Assigned mail0.example.test through mail999.example.test in one batch, cycling through the projects in slug order. Random identity index ordering can vary page occupancy between runs.

## Delayed intake history

Repeated the workload above through instance migration 9 using a Git archive of the control and the same Bun 1.5.0 executable (SHA-256 `323303f7f3d43ff465f76d452a6a3a4a95c1493f76a4441b3f819f9a4e197f63`). The source trees were `bc2cee1c9f7f3da622cdf95d88a318845de6634c` and `b7a0d928757099bf5b377e0fb133e14fa01ddd9b`. The last step cleared all assignments in one batch. SQLite retains allocated pages after deletion.

| Synthetic registry | Before | With latest change per domain |
| --- | ---: | ---: |
| Empty | 588 KiB | 592 KiB |
| 100 projects | 596 KiB | 600 KiB |
| 1,000 assignments | 732 KiB | 792 KiB |
| After clearing all assignments | 732 KiB | 792 KiB |
