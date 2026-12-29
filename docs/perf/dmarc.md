# DMARC report storage

Local Bun 1.5.0, Linux x64, fresh disposable project per run. Compared the unchanged mailbox path (migration 43, no source digest supplied) with incoming report processing (44, SHA-256 supplied) in the same checkout based on f3320c28. Used `openDatabase`, `runMigrations`, one prepared InboxStore and one mailbox. Called `createDelivery` sequentially with the 20 UTF-8 messages `mail(Buffer.from(xml("report" + i)))` for i = 0…19 from the [intake fixture](../../test/intake/dmarc.test.ts). Each has three rows representing 12 messages. Counted SQLite pages before and after delivery and summed regular file lengths in the project's inbox directory. Excludes WAL and temporary files.

| Path | 4 KiB pages before | Pages after | Inbox files | File bytes | Unread |
| --- | ---: | ---: | ---: | ---: | ---: |
| Mailbox | 244 | 251 | 40 | 38,028 | 20 |
| Reports | 249 | 249 | 0 | 0 | 0 |

The two tables and their indexes added 20 KiB at installation. The first 20 receipts and summaries fit those pages. Later reports will allocate more pages as the tables grow.
