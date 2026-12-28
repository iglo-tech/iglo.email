# B193a: a stuck message on a shared mail server

Brief [B193](../briefs/B193.md), decision [D216](../design/09-decisions.md#d216-a-message-ends-only-through-its-own-time-or-outcome-b193-2026-12-26). **Incomplete: the comparison with a healthy server is missing** (below).

## Setup

- Host: native Linux x86-64, AMD Ryzen 5 5600 (12 threads), data directories on XFS. The runs were alone on the host (`iglo-lock measure`).
- **Before:** the compiled executable of `main` at `06c295ef`. **After:** the one of this branch.
- **Harness:** `bun test/perf/stuck-connections.ts before=<executable> after=<executable>`: one campaign to 150 readers through HTTP, and a loopback mail server. All scenarios of both sides run at the same time, because they wait nearly all the time.
- Raw lines: [`B193a-stuck-message.jsonl`](B193a-stuck-message.jsonl). One run per side.

## Results

| Mail server | Rate | Connections | Side | Sent | Failed | Unknown | Connections opened | Most open | Time |
|---|---|---|---|---|---|---|---|---|---|
| 1.5 s per message | 100/s | 2 | before | 130 | 18 | 2 | 4 | 2 | 98.8 s |
| | | | after | 130 | 18 | 2 | 4 | 2 | 98.7 s |
| 1.5 s per message | 14/s | 10 | before | 150 | 0 | 0 | 10 | 10 | 27.7 s |
| | | | after | 150 | 0 | 0 | 10 | 10 | 27.7 s |
| never answers | 100/s | 2 | before | 0 | 142 | 8 | 8 | 2 | 120.3 s |
| | | | after | 0 | 142 | 8 | 8 | 2 | 121.9 s |
| 0.5 s per message, with a stuck transactional message on one connection since 30 s | 100/s | 2 | before | 109 | 40 | 1 | 4 | 2 | 42.7 s |
| | | | after | **150** | **0** | **0** | 4 | 2 | 53.2 s |

- No reader was sent the campaign twice in any run. The stuck message ended `unknown` on both sides.
- The two runs with a slow or silent server don't change: there every message runs out of its own time. B193b is about those.

**The first build** gave the place of a cut connection to the next message however little time that had left. With 1.5 s per message at 100/s it ended with 130 sent, 0 failed and 20 unknown over 22 connections: 18 messages that were never sent had become `unknown`. So a new connection now needs at least 1 s of the message's time (D216).

## Not measured

Throughput of a healthy server, before and after: `bun test/perf/projects/throughput.ts <executable> <label> 2000 5000`, sides alternating. The series was stopped after one run of the before side (118.9 outbox and 1,161 campaign messages a second), with none of the after side, so it says nothing about the cost of the change.
