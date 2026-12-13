# B186: what address validation costs

B186 ([D206](../design/09-decisions.md)) adds one address check to every send (transactional,
campaign, sequence), to subscriber creation and to import, and an hourly refresh of the disposable
lists into instance.db. The send path runs only the checks that need no network: syntax, the
operator's rules, the project's domain lists, known providers, the disposable lists and the
history lookup. It never waits for DNS.

Measured with `bun test/perf/validation/measure.ts` (no network: the list body comes from an
injected fetch). Bun 1.4.5, AMD Ryzen 5 5600 (12 threads), instance.db on disk, median of 5 runs.

## Disposable-list refresh

One list of 200,000 domains, about the size of the largest default list:

|                                                                                      |   time |
| ------------------------------------------------------------------------------------ | -----: |
| new body: parse, delete the list's old domains, insert 200,000 rows, one transaction | 388 ms |
| unchanged body: fetch, hash, skip                                                    |  21 ms |

The refresh runs in the background once an hour, and again after 10 minutes for a list that failed.
A list whose body has not changed is not written again. The write is one `IMMEDIATE` transaction
per changed list, so other writers wait at most about 0.4 s per changed list per hour.

## Per address, on the send path

200,000 addresses, ten domain rules, half the addresses on a listed disposable domain:

|                                                                                  | 200,000 addresses | per address |
| -------------------------------------------------------------------------------- | ----------------: | ----------: |
| before: no check                                                                 |              1 ms |     0.00 µs |
| after, `validation.enabled` off (syntax and rules only)                          |          2,138 ms |     10.7 µs |
| after, `validation.enabled` on (adds known providers, the lists and the history) |          2,635 ms |     13.2 µs |

The history callback here answers in memory. The real one (`addressHistory` in each open project's
bounce store) is two indexed lookups per project: the subscriber by e-mail, then its bounces, and the
unlinked sends to the address (`idx_sends_unlinked_to`), then their bounces. Its first draft let
SQLite start the second half from every unlinked bounce; a `CROSS JOIN` now fixes the order.

About 3 µs of each check is the syntax normalization (`sanitizeEmail`) and about 7 µs is
the rule lookups (the address, then each parent domain, one indexed query each). At SES's default
14 messages a second, 13 µs is under 0.02% of each send's 71 ms. Two variants of the rule lookup
were measured and dropped: one query over all candidates through `json_each` took about 19 µs, and
one through an `IN (?, …)` list sized to the candidates took about 17 µs.

The first run read the instance settings on every check, which cost about 25 µs per address with
validation off. The validator now keeps its view of the settings until a change notification
(instance settings change only through their store's `update`, which notifies every subscriber).
