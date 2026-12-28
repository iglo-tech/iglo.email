# B193a. One stuck message on a shared SMTP server

[Brief](../briefs/B193.md) · [Decision D216](../design/09-decisions.md#d216-a-message-ends-only-through-its-own-time-or-outcome-b193-2026-12-26) · [Raw results](B193a-stuck-message.jsonl)

## Controls

Measured on 2026-12-28 on Linux x86-64, AMD Ryzen 5 5600, 12 hardware threads, Bun `1.5.0+9749a871a`. The job had four CPUs of quota and 12 GiB of memory on a shared host. All instance data, SQLite databases and scratch directories used disk-backed XFS. The only SMTP endpoints were disposable loopback sinks.

The control was a Git archive of main. For the regression tests only, the original B193a test cases and fixtures from `3c8eec41` were overlaid on that archive. The production build excludes tests. The one- and two-connection dispatcher cases and the stuck campaign with a queued inbox message all failed on main. The new sender was built after merging that same main into the parked branch. Only `src/messaging/email.ts` changed in the production source.

| Input | Before | After |
|---|---|---|
| Commit | `9318b2ea1adb390c29a4b91c8a0680c9ff93c521` | `a851eda08abb87e5974b3f9962172133382d8f4f` |
| Git tree of `src/` | `64a127051388b6bf99b624bc72fed7c9c22121de` | `afc4472cbd1b1c077087d878e511c6ea55c8b0dd` |
| SHA-256 of `git archive` | `7ab48fd0fd9616c9fe7b051317ebd0d9e6098053d1e490b4daeb1727bc21ccf9` | `092efe5753d19c73c03310f8a1f03651962cf9f8d4614d29bd0ee8708cc8cb03` |
| SHA-256 of build inputs | `a32e4da8cb1e69d5504fc3b328b36f435489aa8e81b1fcd483915bf1bfe94f42` | `a4ab2e4ab3d4cae674cb8a9d49a55155a47d9eed6cbd4c53c9ead7da0fb02112` |
| SHA-256 of `dist/iglo.email` | `819d8db8b43b4dec4400f4b608bde6daa5a953c9f26c5b8c62df2c203b6e633b` | `8813f34f9bcc09ebe6ca32119134a6005e561484eb4db74665a8b736f8cb7551` |

Both sides used the same frozen `bun.lock` (SHA-256 `e05e7e77c369a999392dd14494ba3d23c7935550f6c50301f168711d625a1cdc`). Build inputs are the first line of the stamp from `bun test/production-build.ts`. Use the after commit's two harnesses for both sides.

## Slow and silent servers

```sh
bun test/perf/stuck-connections.ts "before=$BEFORE" "after=$AFTER"
```

Each side ran one 150-reader campaign per scenario. The eight processes ran concurrently with separate data directories and SMTP servers. The server measured how many campaign messages reached the end of DATA and how many it accepted, including delayed acceptances after a client had disconnected. The campaign counts came from its HTTP response and the delivery records. Open connections were sampled from Linux TCP state on every connection. Times start at campaign launch.

The stuck transactional message reached the end of DATA 30 seconds before launch. The server sent it a continuation line every 10 seconds, keeping the connection active without giving a final reply. All other messages took 0.5 seconds. In the silent case the server took each message and sent no more bytes, triggering the client's 30-second inactivity limit.

| Server | Rate | Limit | Build | Sent | Failed | Unknown | DATA | Accepted | Opened | Peak | Seconds |
|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Stuck transactional send | 100/s | 2 | Before | 109 | 40 | 1 | 110 | 110 | 4 | 2 | 42.6 |
| Stuck transactional send | 100/s | 2 | After | 150 | 0 | 0 | 150 | 150 | 4 | 2 | 53.2 |
| 1.5 s per message | 100/s | 2 | Before | 130 | 18 | 2 | 132 | 132 | 4 | 2 | 98.7 |
| 1.5 s per message | 100/s | 2 | After | 130 | 18 | 2 | 132 | 132 | 4 | 2 | 98.8 |
| 1.5 s per message | 14/s | 10 | Before | 150 | 0 | 0 | 150 | 150 | 10 | 10 | 27.6 |
| 1.5 s per message | 14/s | 10 | After | 150 | 0 | 0 | 150 | 150 | 10 | 10 | 27.6 |
| Silent after DATA | 100/s | 2 | Before | 0 | 142 | 8 | 8 | 0 | 8 | 2 | 120.3 |
| Silent after DATA | 100/s | 2 | After | 0 | 142 | 8 | 8 | 0 | 8 | 2 | 121.8 |

All campaigns finished. No campaign recipient reached the end of DATA twice. The stuck transactional message was attempted once on each side and stayed `unknown`. Main stopped 40 waiting sends and cut short one send the server accepted. After the change those 41 outcomes were all `sent`. Finishing the campaign took another 10.6 seconds because 40 more messages went out.

An overloaded server can still exhaust each message's own 60 seconds. In the slow two-connection run, 18 readers never reached the server and two messages were accepted too late for the sender to know. The [brief](../briefs/B193.md) recorded 128 sent, 20 failed and 2 unknown on an earlier run. The split depends on when a connection becomes free. A permanently silent server still leaves messages uncertain after DATA, with no automatic resend.

## Healthy throughput

```sh
for pass in 1 2 3; do
  bun test/perf/projects/throughput.ts "$BEFORE" "before-$pass" 2000 5000
  bun test/perf/projects/throughput.ts "$AFTER" "after-$pass" 2000 5000
done
```

With `MEASURE_DIR` and `TMPDIR` on XFS, the same harness alternated the binaries, one instance at a time. It set ten connections and no rate cap. It timed 2,000 asynchronous transactional requests and one 5,000-recipient campaign through the last message at the sink. Rates below are messages per second.

| Pass | Outbox before | Outbox after | Campaign before | Campaign after |
|---|---:|---:|---:|---:|
| 1 | 114.9 | 118.8 | 1549.8 | 1567.4 |
| 2 | 114.0 | 119.1 | 1544.6 | 1582.4 |
| 3 | 119.6 | 120.9 | 1546.8 | 1583.9 |
| Median | 114.9 | 119.1 | 1546.8 | 1582.4 |

Median throughput rose by 3.7% for the outbox and 2.3% for the campaign. One-minute host load ranged from 0.79 to 1.78 at the run boundaries. These three pairs on a shared host show no throughput regression. They cannot establish a speedup or predict provider latency.

## Mutations and earlier results

Each mutation started from a separate archive of `a851eda0`. Each made its targeted case in `test/messaging/stuck-message.test.ts` fail. The same cases passed on the unmodified sender.

| Mutation | Observed failure |
|---|---|
| Close the whole pool at one deadline | All three waiters ended locally instead of reaching SMTP. |
| Keep the closed connection's slot occupied | The single-connection case stalled with one socket opened, none remaining and no replacement. |
| Give the slot out twice | The peak rose to three with a limit of two. |
| Allow a new connection with less than a second left | Three short-lived waiters went out ahead of the message with exactly one second left. |
| Free a closing slot on `destroy()` | A simultaneous stop reported the waiter as `unknown` when it should have been handed back as `not-started`. |

Only the `B193a 2026-12-28` rows in the raw file contribute to the tables. The file preserves the earlier exploratory runs, including the incomplete healthy comparison and the first implementation without a minimum. In that earlier overload case, 130 were sent and 20 ended as unknown, even though the sink accepted only 132. This led to the one-second minimum for opening a connection. With less time, an already reusable connection can still take the message.
