# Inbox rules, sender actions and the sweep (#397–#413)

`bun test/inbox/measure-filters.ts <messages>` builds a shared mailbox at instance schema 10, upgrades it,
and measures a delivery and the actions over stored mail. Each message has a 4 kB body and one in four is
ours. Linux x64 virtual machine with 6 threads, Bun 1.5.0, 2027-01-01. Times are single runs, except the
delivery: the median and 95th percentile of 300, run twice.

**Before** is the stack as first written (#414–#431 on `main`), **after** is what was merged.

| Upgrade, schema 10 to 17 | Before | After |
| --- | ---: | ---: |
| 2,500 messages, 15 MiB | 3,085 ms | 96 ms |
| 5,000 messages, 30 MiB | 13,772 ms | 197 ms |
| 50,000 messages, 289 MiB | not run to its end | 1,601 ms |

Earning the contacts' trust from sent mail looked through all sent mail for each contact, so the time grew
with the square of the mailbox: twice the mail took four times as long, which makes over twenty minutes for
50,000 messages. The server does not answer until its migrations end. It is now one grouped pass.

| One delivery, 50,000 messages stored | Median | p95 |
| --- | ---: | ---: |
| `main` without the rules | 49.8 / 47.5 ms | 81.9 / 73.7 ms |
| All rules in shadow | 51.0 / 50.8 ms | 74.7 / 85.3 ms |

Most of a delivery is the parser child and the file writes. The rules, with the lookups and the counting
they need, add 1 to 3 ms.

| Over 50,000 stored messages | Time | Memory |
| --- | ---: | ---: |
| Sweep preview, every rule | 3,270 ms | 56 to 104 MiB |
| The same with 50 reported domains of 700 | 3,366 ms | 74 to 109 MiB |
| Count one domain's mail | 48 ms | 76 to 84 MiB |
| Report one domain's mail as spam | 121 ms | 76 to 85 MiB |

The sweep reads stored mail as a stream and loads a body only for a sender with a reported sample, so its
memory does not follow the size of the mailbox. At 5,000 messages it took 717 ms and 52 MiB more memory
before, and 386 ms and 13 MiB now. It runs only when the owner presses Preview or Apply, and the server
answers nothing else while it judges.
