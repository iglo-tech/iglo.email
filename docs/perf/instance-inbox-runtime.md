# Instance Inbox startup

Run `IGLO_TEST_FAST_PASSWORD_HASH=1 bun test/inbox/measure-instance-runtime.ts` with Bun 1.5.0 on Linux. The two synthetic roots have the same two projects and empty mailboxes. One keeps the legacy layout. The other has a released instance generation. The probe checks that the legacy runtime exposes two project stores and the shared runtime exposes none.

The timer covers `openInstance` through router construction, excluding shutdown. Each layout is opened and closed once before measurement. Seven pairs alternate which layout opens first. No listener or background workers run.

| Layout at e0da44c1 | Wall time in ms, in run order | Median in ms |
| --- | --- | --- |
| Legacy | 66, 64, 65, 68, 65, 65, 70 | 65 |
| Shared | 65, 60, 60, 63, 67, 60, 59 | 60 |

The ranges overlap on this shared host. This sample covers fixed startup cost. It does not estimate verification time for a populated database, migration cost, or delivery throughput.
