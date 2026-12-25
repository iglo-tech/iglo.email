# B49: `drive` bound covers real I/O

> **The 3 s wall limit is gone (2026-12-25).** A release gate run failed on it: at a load of 80 on 12
> CPU threads the retention wait in `test/deliverability/ses-events.test.ts` had made 49 of its 50
> steps when the 3 s were over. The waits in `test/wait.ts` now end on what the processes do, not on
> real time. See [Limits since then](#limits-since-then). The rest of this page is the history: the
> evidence against a small iteration cap and against a pause per check still holds.

Test-harness change in `test/campaigns/runner/fixture.ts`. It affects only how long a test waits
for the runner, not the runner itself. Measured on this host (6 cores, 16 GiB RAM), serially,
under `flock ~/.local/state/iglo-email-cos/verify.lock`.

## Root cause

- B42 (ead051f, `docs/perf/B42-runner-flake.md`) cut the bound of `drive` from 20,000 to 2,000
  iterations (`test/campaigns/runner/fixture.ts:135` on `main`). Each iteration is three
  zero-length `Bun.sleep(0)` yields and one clock advance.
- The media test "two campaigns sharing attachments hold them once" (`test/media/media.test.ts:253`)
  and "attachments over the cache budget are evicted and read again" (`:272`) wait on
  `sendHeld` (`:241-251`). The runner reads each attachment with `readFile`, on the libuv thread
  pool, before it pushes the message (`src/media/filesystem.ts:245`, called from
  `src/media/attachments.ts` `bytes()`). That read takes real time. Zero-length yields do not wait
  for it.
- A zero-length iteration costs about 3–5 µs. Two thousand iterations are about 8 ms of wall time,
  shorter than one disk read under the test's load. The iteration count, not real time, is what ran
  out.

## Evidence

Baseline (`main`, bound 2,000), `bun test test/media/media.test.ts`, one run:

```
error: drive: condition not reached after 2000 iterations (step 50 ms): last condition value false; ... wall 8 ms; pushes 0, pending sends 0, sink messages 0; campaign 1 status running sent 0 to_send 3 lease held; campaign 2 status running sent 0 to_send 3 lease held
 24 pass
 2 fail
```

Both failures came from `sendHeld` (`media.test.ts:265` and `:284`). The failing wait had 0
pushes and the lease held, with wall time 7–8 ms. The reviewer's "wall 11 ms" fits the same
shape.

Probe, with the bound raised to 20,000 (temporary, reverted before the fix): all 26 pass. Waits
that needed more than 2,000 iterations finished in very little real time:

```
PROBE iterations 2349 wall 12 ms
PROBE iterations 2001 wall 7 ms
PROBE iterations 1540 wall 11 ms
```

The wall bound was then measured with a temporary probe test that waits on a condition that never
holds (not committed): it stopped at 10,001 ms after 3,212,255 iterations, about 3.1 µs each, with
the `wall limit 10000 ms` diagnostic. That probe ran with the first 10 s bound. The bound is now
3 s (see "Why 3 s"), so the same wait ends at `wall limit 3000 ms`.

## Change

`drive` stops at `WAIT_WALL_MS` (3 s) of real time or at its iteration cap, whichever comes first.
A fourth optional argument, `wallMs`, replaces the 3 s budget for one wait. The new wall-path test
uses 200 ms. The cap is 10,000,000, a runaway guard that the wall bound always reaches first at
about 3 µs per iteration. The diagnostic error is the same as before (B42's stuck-state message),
and it now says which limit was reached. The B42 regression test passes an explicit limit of 50 and
still fails fast with `condition not reached after 50 iterations`.

The wall-path test, "a wait with no iteration limit ends at the wall bound and names it", passes no
iteration limit and a 200 ms budget. It asserts `wall limit 200 ms`, asserts that `iteration limit`
is absent, and asserts that the wait returns in under 2 s. It sits next to the B42 test in
`test/campaigns/runner/runner.test.ts`.

## Why 3 s

- Bun's default per-test timeout is 5 s. A serial `bun test test/campaigns/runner/runner.test.ts`
  or `bun test test/media/media.test.ts` uses it. `bun run test` and `bun run check` pass
  `--timeout=30000`. A wall bound above 5 s would hit the test timeout first in serial runs, and the
  state dump would be lost. That is B42's second symptom. The bound must sit below the smallest
  timeout the documented commands use.
- Margin, measured: with a 4 s bound, a temporary probe with no budget override (since deleted),
  run serially with the default 5 s timeout, stopped at `wall limit 4000 ms` after 4,001 ms with the
  full state dump. The whole test took 4.70 s, because fixture setup runs inside the test. That left
  about 0.3 s under 5 s, too thin, so the lead set the bound to 3 s. At 3 s the same test has about
  1.3 s of room for setup. Under load, the setup margin is the number to watch.
- The media waits that failed need 7–12 ms of wall time (the 1,540–2,349 iteration probes above).
  With four CPU burners (`yes > /dev/null`), the slowest whole test across the runner and media files
  (serial, JUnit) took 1.88 s (the tracked-link test). That is a whole test, so a single wait is
  shorter and has at least about 1.6× headroom under the 3 s bound.
  These numbers come from the independent review of 19adf2c.
- A wait that never completes spends about 3 s of one core before it fails. Real waits finish in
  milliseconds, so the cost falls only on tests that fail anyway.

## Rule

When a shared test helper changes, run every file that imports it in isolation, one at a time, and
do not rely on the full suite alone. B42 changed `drive` and measured one consumer. Its full runs
passed while the media tests failed intermittently under `--parallel=4`. List the consumers with
`grep -rl runnerFixture test`. Today they are `test/campaigns/runner/runner.test.ts` and
`test/media/media.test.ts`. `test/media/measure.ts` is an opt-in measurement script, not a test.

Rejected: sleeping 1 ms of real time per iteration after the first 100 iterations. It fixed the
media tests, but the rate-limit tests in the runner file wait on fake-clock time for many
iterations, and each pause added real time to them. Measured with the same five runs as the
accepted change (serial, under the lock):

| Variant | Runner file, 5 runs | Mean |
| --- | --- | --- |
| Before (bound 2,000) | 18.10, 18.01, 18.43, 18.34, 17.44 s | 18.06 s |
| Rejected: 1 ms pause after 100 iterations | 18.74, 19.61, 21.42, 20.04, 21.01 s | 20.16 s |
| Accepted: wall bound, cap 10,000,000 | 16.98, 17.34, 17.39, 18.20, 18.05 s | 17.59 s |

Per-test JUnit timing for the rejected variant showed the increase in
`D59 pacing never exceeds the per-worker rate in any one-second window` (+1.12 s),
`concurrency and the per-worker message rate bound sends` (+0.59 s) and
`the sliding window holds sends until the window is over` (+0.35 s). Those tests do not touch
the disk.

## Timing after the change

- Runner file (`test/campaigns/runner/runner.test.ts`): 16.98–18.20 s over 5 runs (above), against
  17.44–18.43 s before. No slowdown beyond noise.
- B42 regression test ("a wait that never completes fails with the stuck state"), run alone:
  686 ms before the change, 659 ms after. Its own limit (50) is reached, so the wall bound does
  not apply to it.
- Wall-path test ("a wait with no iteration limit ends at the wall bound and names it") and the
  B42 test, run together by name (`--test-name-pattern`), serially under the lock: 1.53 s for both,
  including fixture setup.
- Media file (`test/media/media.test.ts`): 26 of 26 pass in 10 of 10 isolated runs, 13.95–14.30 s
  each. This run, alone: 26 pass, 14.17 s. Runner file, alone: 31 pass, 18.21 s.

## Other `drive`-style loops

- `test/messaging/send-rate.test.ts` and `test/media/storage.test.ts` moved to the same wall-time
  bound in B54 (`test/wait.ts`, `waitWall`), which `drive` also uses now. Their iteration caps are
  gone. A real-time pause per check was tried and rejected: it moved sink timestamps (taken from
  the injected clock at receipt) far enough to break the one-second pacing check in
  `send-rate.test.ts` ("paces campaign and tx sends together").
- Single `Bun.sleep(0)` yields elsewhere (`test/events`, `test/tx/gate`, `test/analytics`,
  `test/import`, `test/maintenance`) are single steps, not waits, so they are unaffected.

## Limits since then

`waitWall` and `untilState` use the meter of `test/progress.ts`. A wait fails, by name, when one of
these is used up without progress:

| Wait | Idle time | CPU time | Other end |
| --- | --- | --- | --- |
| `waitWall` with a clock (`advance`) | 3 s, once one check has been open for 3 s | 5 s | `limit` iterations |
| `waitWall` without one | 3 s | 5 s | `limit` iterations |
| `untilState` | `stallMs`, 3 s by default | twice `stallMs`, at least 20 s | — |

- **Time spent waiting for a CPU counts as neither.** Nor does most of a wait for the disk: an
  interval in which this process, if it is watched, used the disk counts a quarter of its idle time.
  The main thread that takes the look never finds itself waiting, so before this a loop of commits
  looked idle (2.2 s of 4 s, almost all of them in `fsync`). Where a server is watched alone, what
  this process computes or writes leaves the server's idle time as it is.
- **A step of the clock is no progress.** A clock wait polls without a pause (see "Rejected" above),
  so it uses CPU time all along, and that ends one that never gets there. Over the files that use
  `waitWall`, at a load of 20 to 50, the most one wait used was 0.93 s. A wait whose steps are few
  and known has a `limit` too.
- **Other progress** (`progress`: pushes, receipts, imported rows) starts both counts anew. It
  replaces the loops that `send-rate`, `lease` and `runner` tests had around the wait.
- **A wait without a clock** pauses 2 ms between checks after its first 250 ms, so a hang shows as
  idle time and its polling does not count against work it waits for.
- **`untilState` had the same fault**: 3 s without a visible change is also what a starved host looks
  like. It sleeps between checks, so CPU time there is only that of the work, and the limit is wide.

What a busy host can still do: a test's own timeout is real time. A spin at a small share of a CPU can
reach it before its 5 s of CPU time are used, and so can a clock wait whose steps mostly wait for the
disk, such as a held campaign. So a wait still open after 20 s prints its name and state on stderr. It
does not fail for that, as it may only be slow.

Proof on the retention case, alone, under a CPU quota on that process: with the 3 s wall limit it
failed 2 of 3 runs at 6 % of a CPU and 3 of 3 at 4 %; with these limits it passed 3 of 3 at both.

## See also

- [B42 runner flake](B42-runner-flake.md): the bound and the stuck-state diagnostic this change
  keeps.
