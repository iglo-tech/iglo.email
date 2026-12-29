# Instance domain mapping storage

Measured with Bun 1.5.0 on fresh in-memory SQLite databases with foreign keys enabled. Applied the instance migration catalog through version 7 and then separately through version 8. Measured allocated pages with `PRAGMA page_count` at 4096 bytes per page, excluding WAL and project databases.

| Synthetic registry | Version 7 | Version 8 |
| --- | ---: | ---: |
| Empty | 192 KiB | 220 KiB |
| 100 nonprimary projects | 192 KiB | 228 KiB |
| Same projects with 1,000 assignments | unavailable | 360 KiB |

Used registry additions for slugs p0 through p99, names P0 through P99 and hosts p0.example.test through p99.example.test. Assigned mail0.example.test through mail999.example.test in one batch, cycling through the projects in slug order. Random identity index ordering can vary page occupancy between runs.
