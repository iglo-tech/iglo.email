# Inbox rules, sender actions and the sweep (#397–#413)

`bun test/inbox/measure-filters.ts <messages>` builds a shared mailbox at instance schema 10, upgrades it,
and measures a delivery and the actions over stored mail. Each message has a 4 kB body and one in ten is
ours. Apple M-series laptop, Bun 1.5.0, 2027-01-01. Times are single runs, except the delivery: the median
and 95th percentile of 300.

**Before** is the stack as first written (#414–#431 on `main`), **after** is what was merged.

| Upgrade, schema 10 to 17 | Before | After |
| --- | ---: | ---: |
| 2,500 messages, 15 MiB | 1,536 ms | |
| 5,000 messages, 30 MiB | 6,021 ms | 155 ms |
| 50,000 messages, 289 MiB | over 100 s, stopped | 1,481 ms |

Earning the contacts' trust from sent mail looked through all sent mail for each contact, so the time grew
with the square of the mailbox: twice the mail took four times as long, which makes about ten minutes for
50,000 messages. The server does not answer until its migrations end. It is now one grouped pass.

| One delivery, 50,000 messages stored | Median | p95 |
| --- | ---: | ---: |
| `main` without the rules | 8.31 ms | 12.42 ms |
| All rules in shadow | 8.34 ms | 12.86 ms |

Most of a delivery is the parser child and the file writes. The rules are lost in them.

| Over 50,000 stored messages | Time | Memory |
| --- | ---: | ---: |
| Sweep preview, every rule | 869 ms | 32 to 79 MiB |
| The same with 50 reported domains of 700 | 941 ms | |
| Count one domain's mail | 26 ms | |
| Report one domain's mail as spam | 79 ms | |

The sweep reads stored mail as a stream and loads a body only for a sender with a reported sample, so its
memory does not follow the size of the mailbox. At 5,000 messages it took 241 ms and 61 MiB more memory
before, and 94 ms and 26 MiB now.
