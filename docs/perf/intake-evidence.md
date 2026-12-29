# Intake evidence and grouped delivery

On 2026-12-29 the two synthetic 5,000-recipient cases in `test/intake/routing.test.ts`
each committed one mailbox copy and one intake record update, both before and after
adding evidence and rechecking the lease, source and routes at commit.

| Source | Before, ms | After, ms |
| --- | ---: | ---: |
| Signed SNS | 1,436 | 1,463 |
| S3 sweep | 1,451 | 1,496 |

These are medians of three runs of `bun test test/intake/routing.test.ts -t "5000 catch-all"`
in each tree on a shared Linux x64 host. Run order was before, after, after, before,
before, after. Times include instance setup, the local S3 fixture and parser startup.
Individual results ranged from 1,092 to 1,503 ms. These measurements cover the initial handoff
before integration with instance storage. The [storage measurements](instance-inbox-storage.md)
cover persistence separately.

The control was a Git archive of `f3320c28b2e170a90c6033727e1bcaeac0f5a634`
under `node_modules/.cache`. Both ran from source with the same dependencies,
generated assets and manifest, with `IGLO_TEST_PREBUILT=1`. Bun 1.5.0
(`9749a871a`) executable SHA-256 was
`323303f7f3d43ff465f76d452a6a3a4a95c1493f76a4441b3f819f9a4e197f63`.
The measured SHA-256 values for the changed intake files were
`b59e99d6f1185c9b4a0e61d642f47ae1fe7fed2ec8892a4f27ea27f2b194ac80` for `loop.ts`
and `0ccfb692e57d612855784cf3fd1de71684370bd292767628f0dd632ea3f84db2` for `store.ts`.
