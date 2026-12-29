# B193a. One stuck message on a shared SMTP server

[Brief](../briefs/B193.md) · [Decision D216](../design/09-decisions.md#d216-a-message-ends-only-through-its-own-time-or-outcome-b193-2026-12-26) · [Raw results](B193a-stuck-message.jsonl)

## Controls

Measured on 2026-12-29 on Linux x86-64, AMD Ryzen 5 5600, 12 hardware threads, Bun `1.5.0+9749a871a`. All instance data, SQLite databases and scratch directories used disk-backed XFS. The only SMTP endpoints were disposable loopback sinks.

Both sides were built from clean `git archive` exports under disk-backed `$TMPDIR`. Only `src/messaging/email.ts` changed in the production source relative to `main`. The control commit (`9318b2ea`) has the same `src/` tree, archive hash, `bun.lock` hash and build-inputs hash as the earlier 2026-12-28 run; executable SHA-256 hashes reflect the build path embedded by the AOT compiler.

| Input | Before | After |
|---|---|---|
| Commit | `9318b2ea1adb390c29a4b91c8a0680c9ff93c521` | `f717ea3745658a699ff81c0fbd622a82c789e513` |
| Git tree of `src/` | `64a127051388b6bf99b624bc72fed7c9c22121de` | `6476556085e539937d5a584add8df889f3cbc32f` |
| SHA-256 of `git archive` | `7ab48fd0fd9616c9fe7b051317ebd0d9e6098053d1e490b4daeb1727bc21ccf9` | `527f43a3d0900a91a60bce4361bff1452613b9e67c6ba785200d9f09f6033d2c` |
| SHA-256 of build inputs | `a32e4da8cb1e69d5504fc3b328b36f435489aa8e81b1fcd483915bf1bfe94f42` | `3bf48c3f11b2daf49dab4d6dbf24ec2968983df42a2e6854c427e0eac383d118` |
| SHA-256 of `dist/iglo.email` | `d0146ce9c28b35d0e10a7f8bfcd15167a05e785b7ca6094de32ee1c965e6ad65` | `e8737b2a1972e6bee98400a10d336af003fd257e9656ab20120e77727f189ae4` |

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
| Stuck transactional send | 100/s | 2 | After | 150 | 0 | 0 | 150 | 150 | 4 | 2 | 53.1 |
| 1.5 s per message | 100/s | 2 | Before | 130 | 18 | 2 | 132 | 132 | 4 | 2 | 98.8 |
| 1.5 s per message | 100/s | 2 | After | 130 | 18 | 2 | 132 | 132 | 4 | 2 | 98.8 |
| 1.5 s per message | 14/s | 10 | Before | 150 | 0 | 0 | 150 | 150 | 10 | 10 | 27.6 |
| 1.5 s per message | 14/s | 10 | After | 150 | 0 | 0 | 150 | 150 | 10 | 10 | 27.6 |
| Silent after DATA | 100/s | 2 | Before | 0 | 142 | 8 | 8 | 0 | 8 | 2 | 120.3 |
| Silent after DATA | 100/s | 2 | After | 0 | 142 | 8 | 8 | 0 | 8 | 2 | 121.8 |

All campaigns finished. No campaign recipient reached the end of DATA twice. The stuck transactional message was attempted once on each side and stayed `unknown`. Main stopped 40 waiting sends and cut short one send the server accepted. After the change those 41 outcomes were all `sent`. Finishing the campaign took another 10.5 seconds because 40 more messages went out.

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
| 1 | 82.0 | 81.2 | 1321.0 | 1330.6 |
| 2 | 83.3 | 83.8 | 1043.2 | 1282.4 |
| 3 | 92.5 | 99.0 | 1291.7 | 995.8 |
| Median | 83.3 | 83.8 | 1291.7 | 1282.4 |

Median throughput was +0.6% for the outbox and −0.7% for the campaign. One-minute host load ranged from 0.99 to 6.86 at the run boundaries (other jobs ran concurrently on the shared host, which accounts for the pass-to-pass spread). These three pairs show no throughput regression. They cannot establish a speedup or predict provider latency.

## Mutations and earlier results

Each mutation was applied against `f717ea37` in `src/messaging/email.ts` and ran `test/messaging/stuck-message.test.ts` with `--bail`. All nine mutations failed their targeted cases; the unmodified sender passed all 34 cases.

| Mutation | Observed failure |
|---|---|
| Close the whole pool at one deadline | `two connections: the stuck message ends alone, the one beside it and those that wait are sent` failed. |
| Keep the closed connection's slot occupied | `two connections: the stuck message ends alone, the one beside it and those that wait are sent` stalled without a replacement. |
| Give the slot out twice | `a stop at the moment a stuck connection is replaced still ends everything` failed. |
| Allow a new connection with less than a second left | `a new connection goes to a message with time to use it; one with too little left takes a ready one or has failed` failed. |
| Free a closing slot on `destroy()` | `a stop at the moment a stuck connection is replaced still ends everything` failed. |
| Start idle age before `RSET` completes | `a late successful reset past idle_timeout still reuses the connection for a waiting recipient` failed. |
| Veto planned `maxMessages` rotation under one second | `planned rotation at max_messages serves a waiter with under one second left` failed. |
| Allow a retiring half-open socket to capture a waiter | `TLS 421 half-open close (max_conns 2): sibling lane serves waiter instead of unknown` failed. |
| Remove the Nodemailer session-liveness guard (plain socket checks only) | `TLS 421 half-open close (max_conns 2): sibling lane serves waiter instead of unknown` failed. |

Only the `B193a R3 2026-12-29` rows in the raw file contribute to the tables above. The file preserves the earlier `B193a R2 2026-12-29` (`dd065e2f`), `B193a 2026-12-28` (`a851eda0`), and exploratory runs, including the first implementation without a minimum. In that earlier overload case, 130 were sent and 20 ended as unknown, even though the sink accepted only 132. This led to the one-second minimum for opening a new connection outside a healthy planned rotation. With less time, an already reusable connection or a single healthy planned rotation replacement can still take the message.
