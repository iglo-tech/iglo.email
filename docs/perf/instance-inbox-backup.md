# Instance mail backup, 2026-12-29

Run `bun test/backup/measure-instance-mail.ts` with Bun 1.5.0 on Linux x64.
The control used an archive of `c81c08f104414ba88368a774ede3fee080370e4f`
under `node_modules/.cache/` with the same measurement script. Both runs
used source modules and the Bun helper processes, with no compiled executable.
Each created one synthetic marked instance with zero projects and 32 messages
with one 64 KiB text attachment each. Each of four whole backups had a new
destination on the same host. Discard the first, then take the median of three.
Creation includes verification before publication. Verification below is an
additional read of the published directory.

| Version | Creation (ms) | Verification (ms) | Mail files | Total file bytes |
|---|---:|---:|---:|---:|
| Control | 51 | 2 | 0 | 630,800 |
| Instance files included | 435 | 137 | 64 | 2,732,612 |

The control omitted every referenced file. The new path copies and syncs files,
checks stored SHA-256 digests, streams decompressed originals to count bytes,
and binds database snapshots to a whole backup. Helper startup contributes to
both timings. This small, compressible workload measures the cost of completing
the backup and gives no throughput estimate for a production mailbox.

Control SHA-256 for `src/backup/inbox.ts` was
`50d190e7f1d458b1a16250d46d4f3731a29847131189bb5e36a1244775e16b06`
and for `src/backup/snapshot.ts` was
`ac92b2712baf85b046bed0610877e84273f0ed75480b9e37d0625da08b9a047a`.
