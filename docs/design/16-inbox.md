# Inbox and 1:1 email

**Status: in progress** ([D208](09-decisions.md#d208-business-inbox-11-mail-pwa-web-push-and-react-spa-shell-owner-2026-12-21), corrected before coding by [D209](09-decisions.md#d209-inbox-design-corrections-before-coding-lead-2026-12-22)). Each task adds an "As built" note to the section it implements.

This document specifies how `iglo.email` adds receiving mail, per-project mailboxes, 1:1 sending, central instance notifications with PWA Web Push, a one-off IMAP importer (API + MCP + CLI), and an embedded React SPA mail client — while keeping one compiled Bun + SQLite executable and strict project isolation ([D142](09-decisions.md#d142-one-instance-serves-several-projects-owner-2026-11-23)).

## 1. Goal and phases

Replace external business mailbox providers (Zoho Mail, Gmail "Send mail as", which Google switches off for external SMTP in January 2027) with a self-hosted inbox in `iglo.email`. The reader to design for is someone leaving Gmail who handles all their business mail here every day.

### Phase 1 (this document)
- **SES inbound:** mail arrives through an SES receipt rule that writes the raw message to S3 and publishes an SNS notice. S3 holds the message until it is durably stored here.
- **Per-project mailboxes and aliases, 1:1 sending:** compose, reply, reply-all, forward, drafts, attachments, `From` picker, through the instance's SES configuration.
- **Embedded React app at `/inbox/` on the instance host:** adapted from `cloudflare/agentic-inbox` (Apache-2.0).
- **Central overview and Web Push** for every project from one installed app, with no third-party relay.
- **One-off IMAP importer** through API, MCP and CLI.

### Phase 2 (Q1 2027)
- Subscriber context next to a thread; replies stopping sequences; AI and MCP inbox tools (`inbox_search`, `inbox_read_thread`, `inbox_draft_reply`); rules, labels and snooze; a web inbox for project users who are not the instance admin.

### Phase 3 (later)
- Other transports behind the same boundaries (Cloudflare Email Routing/Sending, a local SMTP receiver); domain warming and DMARC report parsing.

### Non-goals (Phase 1)
- Continuous IMAP sync, a Zoho API integration, a public port-25 MTA, calendar/contacts/drive, mailboxes shared across projects, customer billing.
- Our own content spam filter: SES's verdicts decide (section 4.4).

## 2. Architecture and module layout

```text
src/inbox/                    project side; owns the project tables
  types.ts        the API's request and response shapes, shared with web/inbox (types only)
  store.ts        mailboxes, aliases, threads, messages, attachments, search
  files.ts        message files on disk: stage, fsync, rename, read, remove
  mime.ts         postal-mime wrapper, address normalization, preview text, attachments
  threading.ts    references first, guarded subject fallback, thread merge
  deliver.ts      deliver(raw, meta): parse, thread and commit one inbound message, idempotent
  render.ts       the message document shown in the sandboxed frame
  send.ts         1:1 MIME assembly, send, settle
  api.ts          the inbox HTTP handlers, mounted twice (section 7)
  imap-import.ts  the one-off importer
src/intake/                   instance side; owns the intake tables
  adapter.ts      the inbound boundary: what a transport hands over
  ses.ts          the SNS route, S3 reads, listing and deletes
  loop.ts         fetch, route, deliver, clean up; the bucket sweep
src/push/                     instance side; owns the push tables
  vapid.ts  encrypt.ts  client.ts  store.ts  loop.ts  summary.ts  routes.ts
web/inbox/                    the React app, its service worker and manifest
```

- **No shared database handles** ([14-projects](14-projects.md#3-instance-store-and-composition)): the instance reaches a project through narrow functions (`mailboxFor(address)`, `mailboxLookup()`, `deliver(raw, meta)`, `unread(limit)`, the inbox API handler), never its `Database`.
- **No network inside a transaction:** S3, SES, IMAP and push requests all run outside one.
- **Loops** use `createLoop` with the injected clock, and stop and drain with the instance's or project's other loops. A project delete waits for a delivery in progress, counted like a request. One cut at the drain's deadline fails before it writes, never recreates the project's directory, and stays pending in the intake.
- **CPU:** parsing a 40 MB message must not stall sending. Intake and import handle one message at a time; B192a measures the longest event-loop block on a 40 MB message and isolates parsing if it exceeds 200 ms (`docs/perf/B192-inbox.md`).

### As built (B192a)

`createProjectInbox` in `src/inbox/project.ts` prepares the files before the instance serves the project. Its synchronous recovery runs before the first loop claim. A late delivery through a stale project handle fails with 503. The instance supplies intake and push with `projects()`, a fresh array of `{ slug, name, mailboxFor, mailboxLookup, deliver, unread }`. A delivery and an instance API call both enter the same request counter as the project router. Removing the project denies new calls. A cut delivery fails its next active check before it can commit. Only preparation creates directories.

- `mailboxFor(address)` returns `{ mailbox, address, catchAll }` or `null`. The mailbox is a UUID. Prefer an exact or untagged result across projects before using any catch-all. For a batch, `mailboxLookup()` returns the same lookup against a snapshot of the project’s addresses and catch-all domains.
- `deliver(raw: Uint8Array | Blob, meta: DeliveryMeta)` returns a promise of `{ message, thread, duplicate, push }`. Both ids are UUIDs. The optional fields alongside `mailbox` are `deliveredTo`, `verdicts` (spam, virus, SPF, DKIM, DMARC and policy, lowercase keys), `imported`, `direction`, `folder`, `read`, `starred` and `receivedAt` (a Date). Mark imports explicitly. Their Date header wins if it falls between 1970 and one day after the supplied internal date. Live delivery uses receipt time. The push preview is `{ from, subject, snippet }` or null. An exact replay uses the raw digest before launching a parser. A duplicate in the inbox returns the preview again so the instance can complete an interrupted transaction.
- `unread(limit)` returns `{ unread, version, threads }`. Zero asks for counts only. `enqueuePush(db, project, payload, now)` in `src/push/store.ts` uses the caller's instance transaction and the payload id for deduplication per subscription.
- `createInboxApi` and `createInboxImport` receive the project router and authentication, the store and an instance access object. The instance handler receives the original request and peer address. Its access object provides `auth()`, `heldElsewhere(value, domain)`, `addressesChanged()` and `push(payload)`. Call the address check and save synchronously, then notify intake. That notification makes unrouted rows due. Intake supplies the wake-up when its loop lands. The instance app, intake, push, import and API handlers return 404 until their tasks land. The CLI dispatches `inbox` to `runInbox(args)`.

One parser slot in the instance budgets serves intake and imports across all projects. The slot covers reading the source through committing and releasing the parsed bytes. Waiting live deliveries go before queued imports, in arrival order within each group. Importers pass `imported: true` and await each delivery before fetching another message.

Postal-mime can allocate gigabytes when escaping a mixed message before returning the body. A worker thread shares the server's memory. Delivery therefore starts the same executable as a parser child. The parent samples the child's resident memory every 5 ms, kills it above 512 MiB and sets a 15 s deadline on the injected clock. Sampling can overshoot. If only the server receives `SIGKILL`, its parser child can keep running without either limit. Stop the entire process group or container to avoid an orphan parser. If the child fails, exits without a result or exceeds a limit, the server re-reads only selected headers from the first 32 KiB, at most 4,096 characters per field. It stores the source and marks the message "Unable to parse message". The parser accepts up to 40 MiB, 256 KiB of headers across parts, 512 parts and 32 nesting levels. Attached messages stay attachments. Each address list keeps up to 250 entries. The searchable text and HTML projections keep up to 1 and 2 Mi UTF-16 code units respectively. A parse failure or truncated body is marked in the message detail. The raw source is retained in full. See [measurements](../perf/B192-inbox.md).

## 3. Data model

### 3.1 Project database (`migrations/0042_inbox.sql`)

- **`inbox_mailboxes`**: `uuid`, `address` (lowercased), `display_name`, `signature_html`, `is_default`, `catch_all_domain` (nullable, unique: takes mail to any other address at that domain), timestamps.
- **`inbox_addresses`**: every address that receives mail, a mailbox's own and its aliases: `address` (unique), `mailbox_id`, `display_name`, `is_alias`. One table, so one address can never be both a mailbox and another mailbox's alias.
- **`inbox_threads`**: `uuid`, `mailbox_id`, `subject`, `normalized_subject`, `snippet`, `participants_json`, `folder` (`inbox`, `archive`, `spam`, `trash`), `trashed_at`, `unread_count`, `is_starred`, `message_count`, `has_attachments`, `has_sent`, `last_message_at`, `merged_into` (nullable), timestamps. `trashed_at` is set on entering `trash` or `spam` and cleared on leaving, so the 30 days count from then.
- **`inbox_messages`**: `uuid`, `thread_id`, `mailbox_id`, `direction` (`inbound`, `outbound`), `status` (inbound: `received`; outbound: `draft`, `sending`, `sent`, `unknown`, `failed`, `bounced`), `status_detail`, `is_read`, `rfc_message_id` (the id recipients see), `sent_message_id` (the id we set, when SES replaced it), `ses_id`, `in_reply_to`, `references_json`, `from_address`, `from_name`, `to_json`, `cc_json`, `bcc_json`, `reply_to_json`, `subject`, `text_body`, `html_body`, `raw_file`, `raw_file_sha256`, `raw_size`, `dedupe_key`, `auth_json` (SES's verdicts), `delivered_to`, `message_at`, `revision`, `source_message_id` and `source_kind` (what a draft replies to or forwards), `resend_draft_id`, timestamps. `UNIQUE (mailbox_id, dedupe_key)`.
- **`inbox_contacts`**: `(mailbox_id, address)` primary key, `name`, `last_at`; kept by the store as messages are written, so completing an address never scans mail.
- **`inbox_refs`**: `(mailbox_id, ref)` primary key, `thread_id`. Every id a message carries or refers to (section 5).
- **`inbox_attachments`**: `uuid`, `message_id`, `filename`, `content_type`, `content_id`, `disposition`, `size`, `file`, `sha256`.
- **`inbox_messages_fts`**: FTS5 (`unicode61 remove_diacritics 2`) over subject, people and text body. It indexes a text form of HTML-only messages. Kept in step with triggers.
- **`inbox_replays`** maps each mailbox and source key to a message. The key is the SHA-256 digest of the original bytes with a separate prefix for verdict-rejected mail. Deleting the message deletes all its replay keys.
- **`inbox_state`** holds the polling version, the draft revision counter and the permanent sending flag. `sends_mail` is set in the transaction that first moves a message to `sending`, before SMTP, and is never cleared, whatever happens to that message.
- **`inbox_import_jobs`**: `uuid`, `mailbox_id`, `status` (`running`, `completed`, `failed`, `cancelled`), `host`, `username`, `folders_json`, counts, `error`, timestamps. Never a password or token. A job still `running` at start becomes `failed` ("interrupted; run it again").

**Permissions:** B192a adds `inbox:get`, `inbox:send` and `inbox:manage` to the permission list **and to the stored Super Admin role in 0042**. That role must match the list exactly or the project refuses to start (`src/roles/roles.ts`), so an upgrade test starts from a 0041 database.

**Folders are the thread's**, as in Gmail. "Sent" lists threads with a sent message, "Drafts" lists draft messages. A composed message's thread starts in `archive`, so it shows in Sent and not in the inbox; an answer moves it to `inbox`. Sending in a thread from trash or spam moves it to `archive`, so one's own mail is never purged with it. New mail in an archived or trashed thread moves it back to `inbox`.

**When messages join or threads merge:**
- A message that is not spam never joins a thread in `spam`. Spam registers nothing in `inbox_refs` until "Not spam", which registers its ids and may merge it. Trash preserves isolation in `spam_trash`, including for subject fallback. A move from either state to Inbox or Archive registers the ids and adds the sender to contacts. Permanent deletion never registers them. "Report spam" removes the thread's refs, so later good mail starts one new thread, not one per answer.
- A merge, and an import into an existing thread, takes the most visible folder (`inbox`, then `archive`, then `trash`) and clears `trashed_at` unless the result is `trash`. So one deleted message never takes its conversation to the trash, whatever the order of folders.
- The thread merged away keeps its row with `merged_into`; its uuid still opens the surviving thread, because notifications and open tabs link to it.

`dedupe_key` is the normalized `Message-ID`, or `sha256:<raw>` when there is none. A second message with the same key and different content (a sender reusing an id) is kept under `<id>#sha256:<raw>`: two successfully parsed copies with the same id, `Date`, `From` and `Subject` count as one. When either parse failed, only a known raw digest proves a replay. A verdict that sends mail to spam gives the copy a separate `verdict:` identity. If it arrives first, a later good copy keeps its own files, takes the normal identity and follows normal threading and push rules. The spam copy stays put. If the good copy arrives first, the failing one is a duplicate with no push. Retrying either delivery adds nothing. User moves to spam or trash leave the original identity unchanged.

A message sent from here has the key `sent:<uuid>`, so mail one sends to oneself is two rows in one thread, the sent one and the received one, whichever is recorded first.

### 3.2 Files

```text
projects/<slug>/inbox/<uuid>      one flat directory, immutable files named by uuid
projects/<slug>/stage/            files being written, named `inbox-…` (the directory is shared with subscriber queries)
```

- Each message keeps its raw source (`raw_file`, zstd) next to its extracted attachments. The original can always be downloaded and re-read after a parser defect.
- **Order:** write to `stage/`, fsync, rename into `inbox/`, fsync the directory, then commit the rows. A crash leaves at most files with no row, removed by a sweep at start, before any writer runs. Deleting commits the rows first, then unlinks.
- Trash and spam are purged after 30 days. The purge skips a conversation while it has a draft. The purge has its own loop, not a `Purge` in the retention loop, because files may be unlinked only after its transaction commits.
- **Backup:** `backup`, `backup --verify`, restore, and a deleted project's archive include `inbox/` as they do `uploads/` (B192h).

### 3.3 Instance database (`migrations/instance/0007_inbox.sql`)

- **`inbox_intake`**: one row per received message: `ses_id` (unique; the object key's last segment, which equals the notice's `mail.messageId`), `bucket`, `object_key` (unique together), `recipients_json`, `verdicts_json`, `source` (`sns`, `sweep`), `state` (`pending`, `unrouted`, `delivered`, `done`, `failed`), `attempts`, `next_attempt_at`, `lease_until`, `error`, `received_at`, timestamps. `delivered` still has its S3 object; `done` does not.
- **`push_vapid_key`**: one row: `public_key`, `private_key_jwk`, created on first use. Stored as given, like SMTP passwords; the operations guide already tells operators to protect the directory.
- **`push_subscriptions`**: `uuid`, `endpoint` (unique), `p256dh`, `auth`, `label` (device), `created_at`, `last_success_at`, `last_error`, `failures`, `vapid_key` (the server key the subscription was made with), `expired` (notifications that expired unsent since the last delivery).
- **`push_outbox`**: `id` (never reused), `subscription_id`, `project` (the slug whose mail it announces), `dedupe` (unique with the subscription), `payload_json`, `attempts`, `next_attempt_at`, `lease_until`, `expires_at`.

0042 and instance 0007 were the next free numbers on 2026-12-22 (`main` at 5694a9a8, no open PR adds one). Both migrations ship whole in B192a, so parallel tasks never race for a number.

### As built (B192a)

Mailbox, thread, message, attachment and job rows use integer primary keys internally and public UUIDs. `inbox_state.version` changes on writes to mailboxes, threads, messages and attachments. `sendsMail()` reads the separate permanent sending flag. `beginSend(uuid, { revision, attachments }, localId, raw)` stores the built source and claims the draft once. The transaction returns 409 if the mailbox no longer owns the From address, the revision changed or the set of attachment UUIDs changed. The project allocates increasing revisions on creation and edit, so deleting and reusing a UUID cannot revive a previous claim. Revisions may skip numbers. Uploads and removals leave them alone. The claim checks the project and instance restore holds. Only a true result permits dispatch. `settle(uuid, outcome)` combines the SMTP result and SES notices in either order. It retains ids and refused recipients, advances status from sending through unknown, failed, sent and bounced, and marks a bounce unread only on the first transition. `outbound(id)` looks up a local send. The SES route gets `SesProject.inbox` with `slug`, `sendsMail()`, `outbound(id)`, `settle(uuid, outcome)` and the optional instance `push(payload)`. B192c owns the SES notice handling, HTML sanitization and the sending policy check before the claim.

Recovery changes sending messages to unknown and running imports to failed. `InboxFiles.put` returns `{ name, sha256 }`. Both hash columns hold lowercase hexadecimal SHA-256 of exactly the bytes written, including zstd compression for originals. A raw file and its hash are present together. The store maintains summaries in the message transaction. Thread pages use a time and integer id cursor, with separate draft and thread indexes. FTS5 stores only the index and folds Polish ł explicitly in addition to the tokenizer's diacritic removal. Blank text alternatives use the HTML text projection. Embedded logos do not count as downloadable attachments. For searches matching over 4,096 messages, the store checks matching message ids in thread date order. The probe selects the query plan without excluding older hits. The hourly purge claims up to 25 expired conversations and unlinks after commit. A restart sweeps orphan UUIDs and only the inbox prefix in the shared staging directory.

### As built (B192h)

Backup copies the files referenced by each project snapshot. A purge that wins the race to a file causes a fresh snapshot with reuse of immutable copies. The command syncs files with bounded parallelism once the set is complete. Both backup and verification stream each file through SHA-256 and compare it with the database. Restore preserves the hold and file modes. The deleted-project tar includes the inbox and excludes staging.

## 4. SES inbound

### 4.1 Settings and route

- Instance settings: `inbox.enabled` (default `false`), `inbox.ses_topic_arns` (empty accepts nothing, D75), `inbox.s3_bucket`, `inbox.s3_prefix`, `inbox.s3_region`, `inbox.s3_access_key`, `inbox.s3_secret_key` (masked).
- `POST /webhooks/service/ses/inbound` on the instance host and unclaimed hosts, like `/webhooks/service/ses`. It uses the same signature, age (24 h) and topic checks and the same subscription confirmation (`src/bounces/ses.ts`).
- The bucket in a notice must equal `inbox.s3_bucket` and the key must be under `inbox.s3_prefix`; anything else is refused. A notice never names what we read or delete elsewhere.
- **S3 is the only payload path.** SES's inline SNS action is not supported: it bounces messages over 150 KB and leaves no copy to recover from.

### 4.2 Accept, then process

1. The route verifies the notice, inserts the `inbox_intake` row (`ses_id` conflict: already known, `200`), commits, answers `200` and wakes the loop. An insert that fails answers `500`, so SNS retries.
2. The loop claims a row, fetches the object (at most 40 MB, SES's own limit) and routes it: each recipient in the notice is matched, lowercased, against every project's addresses, then catch-all domains. `user+tag@` matches `user@`.
3. For each matching mailbox it calls that project's `deliver(raw, meta)`, which is idempotent by `dedupe_key`. A message to two mailboxes is stored once in each.
4. When every recipient in the notice has a mailbox and each has the message, the row becomes `delivered`. Every instance transaction that records a delivery also queues its push notifications (section 8).
   If some recipients match and others do not, the matching mailboxes get it at once and the row stays `unrouted` with the rest. Each recipient moves from remaining to served in `recipients_json` in the transaction that records its delivery, so routing the rest later never brings back a copy the user has deleted.
5. Only then the S3 object is deleted, and the row becomes `done`. A failed delete is retried and never undoes a delivery.

SNS deduplication needs no receipt table here: `ses_id` is unique. (`bounce_receipts` exists, but per project, for bounce notices.) `done` rows are pruned after 90 days.

### 4.3 Where mail could be lost

S3 is the durable queue and SNS only the bell. A **sweep** lists the bucket prefix at start and every 5 minutes and creates a row for each object without one. It skips `AMAZON_SES_SETUP_NOTIFICATION`, which SES writes when a rule is saved.

| Failure | What happens |
|---|---|
| Server down for less than SNS's retry window | SNS retries. Its HTTPS default is 3 retries about 20 s apart; the setup guide raises it to the maximum window, 1 hour. |
| Server down longer, topic misconfigured, SNS gives up | The object stays in S3. The sweep takes objects older than 70 minutes, so it never races a retrying SNS. |
| Swept message | The envelope is gone with the notice, so recipients come from SES's own `Received: … for address` line and from `To` and `Cc`; verdicts from `X-SES-Spam-Verdict`, `X-SES-Virus-Verdict` and `Authentication-Results`, read only in the block SES itself put on top, so a sender cannot forge them. A missing verdict is shown as unchecked, never as a pass. If none of our addresses is named, the row is `unrouted`; other people's addresses in `To` are ignored. An address in SES's own `for` that matches nothing stays `unrouted`, as in a notice. |
| S3 fetch, delivery or a project fails | Retried with backoff from 1 minute to 1 hour, without end while the object exists; an attention line after the 5th attempt. The overview shows how many messages wait. |
| Crash after the project commit, before the instance one | Replay queues the push. The `dedupe_key` makes delivery a no-op only if the same mailbox still owns the address. If ownership changes before replay, the new owner can also receive a copy. |
| Disk full or a database error | The transaction rolls back, staged files are removed, the row is retried, the object stays. |
| Unknown recipient | `unrouted`: the object is kept, the overview lists it (sender, recipient, subject), and an attention line is logged. Adding the address or a catch-all delivers it at once; "Discard" deletes it. |
| Unparseable or oversized parts | Stored with what could be read; the raw source is always downloadable. A parser error is never a reason to drop or loop. |
| Object gone before delivery | `failed`, with an attention line naming the SES id. |
| Bucket lifecycle rule | A backstop only, 30 days, longer than any plausible outage. Rows older than 7 days that still wait are attention lines. |
| A restored copy of the instance | While the restore hold is on ([D67](09-decisions.md)) neither the loop, the sweep nor the push loop runs, so a test restore never consumes production mail or notifies the owner's phone. The route answers `503`. |

Known limit: a swept message sent to several addresses where one was only in `Bcc` reaches the named addresses only.

### 4.4 Spam, viruses and spoofing

SES scans when the receipt rule has scanning on (the guide requires it) and reports `spam`, `virus`, `spf`, `dkim` and `dmarc` verdicts.

- **Spam:** `spamVerdict` `FAIL`, or `dmarcVerdict` `FAIL` where the domain's published policy is `quarantine` or `reject`, puts the thread in `spam`: no push, not counted as unread, purged after 30 days. A spam message never joins an existing thread.
- **Virus** `FAIL`: spam as above, and its attachments cannot be downloaded (`403`); the raw source neither.
- **Everything else** goes to the inbox. When SPF, DKIM and DMARC all fail to confirm the sender, the message shows "We couldn't verify that this came from <domain>".
- "Not spam" and "Report spam" move the thread. They train nothing.

### As built (B192b)

The instance Settings page has an Inbox tab. Save the settings before using **Check connection**. The check works before receiving is enabled. It lists the dedicated prefix and requests one byte from a sample object if available. An empty listing leaves read access untested. The check cannot verify SNS or delete access. Concurrent checks share a result until the Inbox settings change. A change cancels the check and asks the operator to try again. The application allows 30 seconds for an S3 operation and reserves one listing slot for the instance until Bun's native request settles, even after a timeout. Set a dedicated prefix ending in `/` (default `inbound/`). A leading slash, backslashes and dot segments are refused on save, check and receipt. An empty prefix is preserved while receiving is off. Both enabling intake and checking the connection require a valid prefix. The inbox needs explicit S3 credentials, separate from the sending account. The secret stays masked.

The inbound route shares the provider request budget, SNS verifier and confirmation client with the bounce route. Only a signed `Received` notification with an S3 action, matching bucket and prefix and an object name matching the SES id can add mail. The receipt rule’s `receipt.recipients` gives the envelope. Receiving accepts all envelope recipients in a valid notice within the SNS body limit. Repeated notices are idempotent. A signed envelope arriving while a swept message is still waiting adds missing recipients such as Bcc and supplies the receipt verdicts. When disabled, the inbound, waiting and unrouted routes return 404 and the background jobs do no work. A restore hold returns 503 and prevents both background jobs and the connection check.

Leave **Message encryption** off in the SES rule. Use the bucket's server-side encryption. [SES encrypts the message before upload](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-s3.html) when that option is on. A KMS key ARN in the action or S3 encryption client metadata blocks delivery and deletion. The first line must start with an RFC 5322 field name and a colon. An object without a valid first header stays in S3 pending explicit discard. A message with headers that fails MIME parsing still gets a stored raw copy.

Intake processes one message at a time, including manual retries. It compares international domains in ASCII form. Intake records the attempt and a two-minute lease before reading or parsing. On restart an unfinished lease triggers an attention line and backoff so other messages can go first. A project restore hold leaves that recipient pending while the others receive their copies. Each successful project delivery records the remaining addresses, served addresses and mailbox UUIDs already served in `recipients_json` and queues any push in one instance transaction. Intake groups addresses by mailbox for both SNS and the sweep. It delivers once per mailbox, commits all addresses for that copy together and yields between mailboxes. A late receipt cannot route a served address again after an alias changes owners. The last delivery commits `delivered` before the S3 delete. Discard commits that same cleanup state. A restart there can only repeat the delete. A failed operation backs off from one minute to an hour. A failed delete produces an attention line immediately. Restarting after releasing a hold or changing Inbox settings makes waiting work due again. Only an explicit S3 `NoSuchKey` before delivery marks mail missing. A different bucket or prefix never redirects a pending read or delete. Restore the original settings to resume that work.

The summary counts pending mail as waiting after ten minutes or a failed attempt, including a project hold. Missing, encrypted and headerless objects also count. The waiting list gives an SES id and reason. Dismissing an item stops retries and clears the warning. To recover an object without a valid first header, upload a corrected copy under a new name in the same prefix. The sweep picks it up after 70 minutes. Only an explicit discard of a headerless object requests deletion from S3 here. Use the waiting row’s `dismiss_label` for the button, **Delete original from S3** for this case and **Dismiss** otherwise. All other dismissals retain a deduplication record to keep the sweep from reviving them. Unrouted mail has its own count and list. Startup and address changes recheck it behind live mail. When remaining addresses are known and still unmatched, no S3 read is needed.

The sweep runs on startup, after inbox configuration changes and every five minutes. It follows S3 continuation tokens, skips the setup object and leaves the first 70 minutes to SNS. Only the leading SES trace supplies the envelope and verdicts. The isolated MIME parser reads all top-level To and Cc recipients within the 40 MiB source limit, independently of the display limits of 250 entries and 256 KiB of headers. For routing, it scans the unfolded To and Cc fields independently of the display parser. It skips nested comments, keeps quoted words and domain literals together and recovers addresses after an unclosed angle bracket. A bare local address in unquoted display text can also receive a copy. A parser failure, timeout or resource limit keeps the object in S3 and shows it as waiting for retry. Unmatched envelope recipients wait for an address change, an explicit retry or discard. When a sweep finds no local recipient or envelope address, a retry checks the visible addresses again. Each fixed notice refusal reason is logged at most once an hour across the instance. Changing Inbox settings resets the limit. The instance logs name SES ids for unrouted or missing mail and five failed attempts. A daily reminder counts messages still waiting after seven days and names the first three SES ids. Completed deliveries keep their deduplication keys for 90 days.

#### Known limits and recovery backlog

- Once the sweep has delivered a message, the instance ignores a late signed notice whether or not S3 deletion has finished. A Bcc mailbox named only in that notice misses its copy.
- When the notice never arrives and the SES trace names only one recipient, stray quotes in To or Cc can hide another recipient or make a display name look like an address.
- Unrouted mail waits for a gap when live mail is continuously due.
- A crash between the project commit and the intake record leaves the address pending. If it moves to another project before restart, replay uses the current owner. In a SIGKILL test with a moved alias both projects got a copy. Check other ownership changes for missed or unintended copies.
- If every address in a mailbox group moves or is removed after such a crash and before replay, the old owner's copy stays stored and unread but its notification is never sent.

## 5. Threading and Message-IDs

**SES replaces the `Message-ID` header of every message it accepts** ([header fields](https://docs.aws.amazon.com/ses/latest/dg/header-fields.html)). Recipients see `<ses-id@email.amazonses.com>` in us-east-1 and `<ses-id@REGION.amazonses.com>` elsewhere; the id is in the SMTP reply (`250 Ok <ses-id>`). An answer therefore refers to an id we never set.

- The emailer's `Outcome` gains the final SMTP reply and the host of the server it used. When that is an SES endpoint, the id recipients see is built from it and stored as `rfc_message_id`; ours moves to `sent_message_id`. With another server ours stays.
- Every id is registered in `inbox_refs`. An id at `amazonses.com` or a subdomain is registered and looked up as `ses:<local part>`, so the region form does not matter.
- If the reply was lost (`unknown`), SES's Send or Delivery notice settles it: it carries SES's id and, unless its headers were truncated, ours.
- Our own replies put the visible ids in `In-Reply-To` and `References`.

**Matching**, within one mailbox: any of the message's own id, `In-Reply-To` and `References` found in `inbox_refs` names the thread. Because references are registered too, an older message that arrives or is imported later joins the thread its answer created. When the ids name several threads they are merged into the oldest. This also happens when an id becomes known later: storing the id SES gave a sent message joins a thread its answer or its own copy already started. At most 100 references are read per message.

**Subject fallback** only for a message with a reply prefix (`Re:`, `Odp:`, `AW:` and the like) whose references matched nothing: the newest thread with the same normalized subject and the same correspondent, active in the last 30 days. Plain equal subjects ("Invoice") never merge.

### As built (B192a)

The store keeps original id spelling without angle brackets and folds case only for lookup. In deduplication keys it escapes literal `%` and `:` so a sender cannot claim a generated key. It accepts angle-bracketed tokens outside comments or a single bare local@domain filling the entire header. Only paired parentheses hide ids in comments. Free text never becomes a reference. It keeps the first and last 99 reference ids when necessary and joins to the oldest matching integer thread id. It redirects earlier links directly to the survivor. Removing spam status registers the conversation again. An explicitly configured tagged address keeps its tag as the reply identity. A new SES id registers the sending row again. A new visible id replaces the parent in pending replies and advances their revision so a client with stale headers must reload before sending. Contact storage normalizes addresses. Reply-subject fallback checks the correspondent among received senders and outgoing To recipients ignoring case within 30 days of the message date.

A separate unique identity digest covers the normalized id, Date, From and Subject. This finds repeats of a reused id even if the second copy has different transport headers. Mail with no id or only fallback headers uses the full source hash alone. Each recognized transport variant gets a replay key even when it matches an existing message. A second check in the write transaction resolves concurrent deliveries. The loser discards its own files.

### As built (B192c)

`In-Reply-To` and `References` go out as the parent message spelled them. A chain of more than 21 ids goes out as its first and latest 20; the draft keeps all of them. When an SES endpoint accepts a message, its reply names SES's own id, and the Message-ID recipients see is `<id@<region>.amazonses.com>`, or `<id@email.amazonses.com>` in us-east-1. Both the id and that Message-ID are stored with the message, so an answer to either joins the conversation. The region comes from the endpoint's host name (also for FIPS and VPC endpoints), and any other server keeps our Message-ID.

## 6. Sending 1:1 mail

- **Identity:** any of the project's inbox addresses. A reply defaults to the address the message was delivered to, without a `+tag`, or to the mailbox's own address for catch-all mail.
- **Flow:** the draft row becomes `sending` in a transaction, then the message goes out on the dispatcher's transactional class, then the outcome is stored: `sent`, `failed` (nothing was accepted: the user can send again) or `unknown` (it may have been accepted). `unknown` is **never retried by itself**; the thread says so and offers "Send again". A `sending` row found at start becomes `unknown`. Saving before sending means a crash cannot lose the record of a message that went out.
- **Idempotency:** a draft is sent once. A second request for the same draft gets the first one's state, also while it is `sending`. A refusal before sending (an address, the hold, a limit) leaves it a draft.
- **Partly refused:** when the server accepts some recipients and refuses others, the message is `sent` and names the refused ones in the thread.
- **Send again** (`failed`, `unknown`, `bounced`): `POST /messages/:uuid/resend` copies the message into a new draft with its own ids and attachments, which is then sent like any other. Repeating the call returns the same draft, so a retried request can never send twice; if that draft was deleted, the next call makes a new one.
- **Recipients:** every `To`, `Cc` and `Bcc` passes the project's address policy ([D206](09-decisions.md#d206-address-validation-one-policy-for-every-project-instance-wide-rules-b186-owner-request-2026-12-13)), instance checks only (`skipReason`), and a refusal names the address and the reason before anything is sent. The subscriber blocklist does **not** apply: someone who left a newsletter can still be answered. So the dispatcher's sender takes a copy policy per push. `Cc` and `Bcc` go to the emailer as parsed address objects, because it splits header text on commas and a name such as "Kowalski, Jan" would break. An address refused for an earlier complaint or bounce names the instance address rule that would allow it. At most 50 recipients.
- **Bounces:** the SES route asks each project whether it claims our id or SES's (`mail.messageId`; long threads truncate the headers, so ours can be missing). A claimed notice goes to the inbox **before** the bounce store sees it. If the SMTP reply was lost and the notice carries only SES's id, nobody can claim it. So once a project has started sending a 1:1 message (`inbox_state.sends_mail`), the bounce store acts only on notices that name one of its own subscriber sends (`ownRecord`, as with several projects), never by address alone: an unmatched notice is an attention line, and a 1:1 bounce can never blocklist a subscriber. A hard bounce marks the message `bounced` with SES's reason, moves the thread to the inbox as unread and queues a push. It is not a subscriber bounce. A crash between the project's commit and the instance's can lose that push, never the state in the thread.
- **Limits:** 25 MB of attachments through the existing attachment budget, and the built message must stay under SES's 40 MB. A long `References` chain is cut to its first and latest ids.
- No open or click tracking, no unsubscribe headers. While the restore hold is on, sending is refused with its reason.
- Newsletters should use a subdomain (`news.example.com`) so campaigns do not affect the reputation of business mail.

### As built (B192c)

`createInboxSend` (`src/inbox/send.ts`) checks everything that can refuse a draft before `beginSend`: the hold, the revision and attachments the user saw (409), 1 to 50 recipients, the address policy, that the identity still belongs to the mailbox, room in the attachment budget (429), a mail server (503) and the size (413). The emailer's `compose` picks the server and builds the source, the store keeps it in the claiming transaction, and only then does the message go out. The stored source is the bytes sent, apart from a DKIM signature the transport adds. Files are read, encoded, compressed, stored and sent in pieces, never whole, so a send reserves only 1.2 times the size of its files in the attachment budget. A DKIM key on the mail server makes that 2.4 times, because the signer holds the encoded message. So four sends of 25 MB fit at once, or two signed ones; another waits 2 s for room and then gets 429 ([measurements](../perf/B192-inbox.md)). Each file is checked against its stored SHA-256 while the source is built: a missing or changed file is refused with 400 that names it, and the message stays a draft. "Send again" and forwarding check the files they copy in the same way.

- **`sent_revision`** on every message names the draft revision that was submitted, whatever came of it, also after a restart; it is null for a draft and received mail. A client that lost the answer, or finds the draft sent already, sees from it whether that was its own version. A draft's revision is never 0, so a client can ask with revision 0 and no attachments: while the draft is there that is 409 and sends nothing, and once it was submitted the answer is its message, whatever the body names.
- **Large text:** a draft with more than 64 KiB of markup reserves room for that and its plain text too, from the same budget as files.
- **Recipients** come from the draft alone. `Cc`, `Bcc`, `Reply-To`, `Resent-*`, `List-*` and `Precedence` in the mail server's `email_headers` do not apply to 1:1 mail; its other headers do, such as the SES configuration set. Campaign, sequence and transactional mail treat them as before.
- A 4xx or 5xx reply is `failed` with the server's words, whether it answers the greeting, `EHLO`, the login, `MAIL FROM`, the recipients or the message: the server said that it did not take it. A connection that breaks without an answer is `unknown`. For campaigns, sequences and transactional mail nothing changed: what was ambiguous stays so.
- **Lines** stay within SMTP's 998 bytes. A subject with a long unbroken word goes out as encoded words, attached messages as opaque files, and an id over 900 characters is left out of `References`. What still cannot be folded (a name of some 500 quotes) is refused with 400 while the message is still a draft.
- `from` on a sent message is the name it went out under, also when the mailbox was renamed after the draft was saved.
- `claimSesNotice` (`src/inbox/ses.ts`) runs before a notice is routed to a project. It looks for SES's id, then ours. Send, Delivery and every other event confirms `sent`, which also settles an `unknown` message and teaches it SES's id. The region of the visible Message-ID is then the SNS topic's. A hard bounce or a `Reject` marks the message `bounced`; the push has the id `bounce:<message uuid>`, so a repeated notice adds none.
- **Recipients that failed** stay with the message through every state. `refused` holds those the server turned down one by one, each with its reply, also when it refused everyone, when its final reply was lost or never came, and when the project stopped first. `status_detail` gets a line for each bounced recipient. A soft bounce or a complaint adds a line and leaves the message `sent`. A repeated notice adds nothing.
- **Deleting** a conversation or a mailbox for good answers 409 while one of its messages is being handed to the mail server, because its record has to outlive the attempt. Only an attempt this process is making counts, not the stored `sending`, so a row left by a crash or a failed write can always be deleted. The purge waits in the same way.
- **One pool of connections** serves 1:1, campaign and transactional mail. When a message reaches the 60 s limit, the pool is dropped and what still waits in it for a connection is cancelled. That mail has not left: a campaign delivery ends `failed`, a transactional send `failed` with `not_accepted`, and neither is tried again (`test/inbox/shared-pool.test.ts`).

## 7. HTTP API

One set of handlers (`src/inbox/api.ts`), mounted twice:

| Mount | For | Authentication |
|---|---|---|
| `/api/inbox/*` on the project's host | API users, project users, MCP | the project's, with `inbox:get`, `inbox:send`, `inbox:manage` |
| `/api/instance/inbox/projects/:slug/*` on the instance host | the app | the instance session, with its CSRF token |

The instance hands the request to that project's handler; the handler only ever sees its own project's store. These calls count as the project's requests, so a project delete drains them like its own.

**Only the instance mount adds or changes the addresses that receive mail** (mailboxes, aliases, catch-alls), and it refuses one another project holds. Otherwise a token for project B could claim an address of project A and read its mail. On the project mount those calls are `403`; `inbox:manage` there covers names, signatures, deleting and import.
 JSON answers use the `{ "data": … }` envelope and existing error shape. Lists use a cursor (`before`), not page numbers. The shapes are `src/inbox/types.ts`; `src/openapi` documents them.

| Method and path | Does |
|---|---|
| `GET/POST /mailboxes`, `PUT/DELETE /mailboxes/:uuid` | mailboxes with aliases, signature, catch-all. A mailbox with mail is deleted only with `?delete_mail=true` |
| `GET /threads?mailbox=&view=inbox\|sent\|drafts\|starred\|archive\|spam\|trash&q=&before=&limit=` | thread list; `q` searches every folder but spam and trash unless `view` names one, with `from:`, `to:`, `subject:`, `has:attachment`, `is:unread`, `before:`, `after:` |
| `GET /threads/:uuid` | the thread and its messages, without bodies' HTML |
| `PATCH /threads` | `{ uuids, read?, starred?, folder? }`, up to 200 threads in one transaction |
| `DELETE /threads` | `{ uuids }`: forever, only from trash or spam |
| `GET /messages/:uuid/document?images=1` | the HTML document for the frame (section 9) |
| `GET /messages/:uuid/quote` | sanitized HTML for the composer |
| `GET /messages/:uuid/raw`, `GET /attachments/:uuid` | downloads, streamed |
| `POST /drafts`, `GET/PUT/DELETE /drafts/:uuid` | `{ uuid?, mailbox, from, to, cc, bcc, subject, html, reply_to_message?, forward_message?, revision }`; a stale `revision` is `409`. The client may pick the `uuid`: a repeated `POST` returns the draft already made. `DELETE` takes the body of `send`, `{ revision, attachments }`: `409`, and nothing deleted, when either differs |
| `POST /drafts/:uuid/attachments`, `DELETE /drafts/:uuid/attachments/:uuid` | multipart, one file per request. A forward copies the original's attachments |
| `POST /drafts/:uuid/send` | `{ revision, attachments }`: the revision and the attachment uuids on the writer's screen. `409`, and nothing sent, when either differs. Once the draft is no longer a draft, a repeated call answers the message's state, whatever the body says. `Message.sent_revision` is the revision that was submitted, null for drafts and received mail |
| `POST /messages/:uuid/resend` | section 6 |
| `GET /contacts?q=` | addresses from the mailbox's own mail, most recent first |
| `POST /import/imap`, `GET /import/jobs`, `GET /import/jobs/:uuid`, `DELETE /import/jobs/:uuid` | section 10 |

What the app relies on, beyond the table (the comments in `types.ts` are the full contract):

- A draft's `Message.uuid` in its thread is the draft's own `uuid`.
- The server keeps one `<div data-quote="">` at the end of a draft, and bounded `colspan` and `rowspan` on table cells, also in what "Send again" copies. `GET /messages/:uuid/quote` strips `data-quote` and `data-signature` from the original, so nothing in it passes for either.
- Uploads are to become `PUT /drafts/:uuid/attachments/:attachment` with a uuid the app picks. The app and its mock use that already; the route in the table is replaced in a change of its own, before the app is served.
- Adding or removing an attachment leaves `revision` alone. That is why sending and deleting name the attachments too.
- The server may raise a draft's `revision` by itself, and by more than one. After a `409` the app reads the draft: text that is on the screen or was last saved from there means taking the new revision and repeating the call once, without a question.
- `ThreadSummary.participants` are writers only; `recipients` are the `To` of the newest sent message, or in the `drafts` view the draft's own.
- `ProjectSummary.version` changes with every change to the project's threads or messages; the app refetches a project's lists only then.
- `Message.refused` with status `sent` means some recipients were refused. The app offers no "Send again" there, since it would reach the others twice.
- `PATCH` and `DELETE /threads` answer `{ changed }`; deleting again what is gone is `200` with `0`.
- `POST …/unrouted/:id` answers `{ delivered }`, and `POST …/push/subscriptions` is an upsert by `endpoint`, with `old_endpoint` when the browser replaced it. With `refresh: true` it only updates a record the server still has, and answers `404` when it knows neither endpoint.

Instance only: `GET /api/instance/inbox/summary`, `GET/POST/DELETE /api/instance/inbox/unrouted[/:id]` (list, retry, discard), `GET/DELETE /api/instance/inbox/waiting[/:id]` (list, dismiss), `POST /api/instance/inbox/check`, `/api/instance/push/*`.

### As built (B192c)

`createInboxApi` registers one table of routes on both mounts. Reads need `inbox:get`; drafts, attachments, sending, "Send again" and `PATCH /threads` need `inbox:send`; mailbox changes and `DELETE /threads` need `inbox:manage`. Access is checked again after a body is read. An address another project holds is refused in the same synchronous turn as the write, so two projects cannot both claim it. Deletes of a mailbox, a draft or an attachment answer 204, and 404 when repeated. `DELETE /drafts/:uuid` needs the body of a send, `{ revision, attachments }`, so nobody deletes a draft they have not seen: another revision or set of files is 409, compared in the same transaction, and 404 means there is no editable draft with that id: it was deleted, or it is being sent or was sent, and then the message stays in its thread. `DELETE /threads` outside trash and spam is 409 and deletes none of the list; threads that are already gone are not an error, so a repeat answers 200 with `changed: 0`. "Send again" for a message that is `sent` is 409. Every answer is `no-store`. On the project mount `POST /mailboxes` always answers 403, and so does a `PUT` that names `address`, `aliases` or `catch_all_domain`, even unchanged and before anything is looked up, so the answer never tells what another project holds. MCP offers none of these routes until Phase 2. The role editor lists the three permissions in a group of their own, and a new role starts without them.

**The off switch.** While `inbox.enabled` is off, every inbox route answers `404 unknown endpoint` on both mounts, on every host and before any login: the project's `/api/inbox`, `/api/instance/inbox/*`, `/api/instance/push/*`, `/inbox/` and the receiving webhook. Only `POST /api/instance/inbox/check` works, because it is how the inbox is set up. The instance asks `src/inbox/switch.ts` before it routes, by path, so a new route under those paths is covered without a check of its own. A request that waits (for its body, for files, for the renderer) asks again before it acts. A send asks just before it claims the draft, and again when its SMTP connection is ready: before the claim the draft stays a draft, after it the message is `failed` with a reason that says so. A message already handed to SMTP finishes and records its result. Mail, drafts and mailboxes stay stored and are back when the inbox is on again. A request that had passed its last check when the inbox went off (a push subscription, a forward, "Send again", an upload) may still finish saving just after; nothing is sent by it, and nothing can be read while the inbox is off.

## 8. One installed app, one push subscription

Service workers, push subscriptions, cookies and installed apps all belong to one origin, and an iPhone opens other origins in a separate browser sheet without the app's cookies. So **the app lives on one origin: the instance host.** The owner installs it once, signs in once with the instance account, and every notification opens inside it.

- `/inbox/` lists every project. URLs are `/inbox/<slug>/<view>` and `/inbox/<slug>/t/<thread-uuid>`; "All inboxes" is the start page.
- The instance host can also be the primary project's host. There `/inbox/` is the instance's. No project-authored code runs on that origin (D200).
- On a project's own host `/inbox` redirects to `/inbox/<slug>/` on the instance host. Data stays separate per project; only the app is shared. Project users without the instance account have the API in Phase 1, not the app.
- **Manifest** `/inbox/manifest.webmanifest`: `id` and `start_url` `/inbox/`, `scope` `/`, `display: standalone`, PNG icons 192, 512 and maskable, `apple-touch-icon`. The scope is `/` so that the sign-in page, outside `/inbox/`, stays in the app and shares its cookies.
- **Service worker** `/inbox/sw.js`, scope `/inbox/`, `Cache-Control: no-cache`: `push`, `notificationclick` and `pushsubscriptionchange`. It caches no mail.
- The manifest, `sw.js`, icons and bundles are served without a session, because browsers fetch them without cookies and a redirect breaks worker updates. Every other `/inbox/` page redirects to the instance sign-in, which returns to the thread the notification named.

**Overview:** `GET /api/instance/inbox/summary` gives the unread total, the count per project, the newest unread threads across projects, late messages (`waiting`: not delivered 10 minutes after they arrived, or after a failed attempt) and `unrouted` ones. The app's start page and the instance admin's Projects page show it.

**Push:**
- Notified: new inbound mail in the inbox, and a bounce of one's own message. Not spam, not imports.
- `push_outbox` rows are written with the intake state change, so a crash cannot lose a notification. The loop encrypts (RFC 8291, `aes128gcm`), signs (VAPID, RFC 8292, `sub` the instance's `https:` URL) and posts straight to the browser vendor's endpoint: `TTL` 1 day, `Urgency: high`, 10 s timeout. `429` and `5xx` retry with backoff until `expires_at`, honouring `Retry-After`; `404` and `410` delete the subscription. `401` and `403` are attention lines.
- The payload is `{ id, title, body, url, tag, badge }`: sender, subject, a short preview, and an app path. The `tag` is the message uuid, so a repeat replaces instead of doubling. The worker always shows a notification, since iOS revokes a subscription that receives silent pushes, and sets the app badge.
- An endpoint must be a public `https:` address (the existing private-address guard, checked when connecting; no redirects).
- `GET /api/instance/push/key`, `GET/POST /api/instance/push/subscriptions`, `DELETE …/:uuid`, `POST …/:uuid/test`. The app sends its subscription at each start with `refresh: true`, so a rotated one heals and a removed device stays removed: on the `404` the app unsubscribes the browser and says once that notifications are off. Only turning them on there adds the device again. A new server key ends the same way.
- "Sign out" in the app deletes this device's record, unsubscribes the browser and then ends the session, so a signed-out phone gets no previews of mail. When the server cannot be told, the app says so and offers to sign out anyway, unsubscribing only the browser. A session that ended by itself unsubscribes the browser when the app finds out. The next start offers to turn notifications on again.
- While reading, the badge follows the unread count and clears at zero.
- iOS needs 16.4 or newer and "Add to Home Screen"; the app explains this when opened in Safari.

### As built (B192e)

`src/push/` holds `vapid.ts`, `encrypt.ts`, `client.ts`, `store.ts`, `loop.ts`, `summary.ts` and `routes.ts`, with Web Crypto and no new dependency.

- **VAPID:** the key pair is made on first use and kept. `sub` is the root URL with the `https` scheme. A token lasts 12 hours, is reused for one push service's origin (concurrent first calls share one signing) and is renewed in its last hour. A small step of the clock backwards keeps it. A `401` or `403` replaces it only if it is at least an hour old. Tokens are kept in memory, so a restart signs a new one, however recent the last.
- **A device bound to another key:** each subscription keeps the public key it was made with. When that is not the server's key (lost, or a restored database), nothing is sent to it, the list says so and a `refresh` that touches its record, under either endpoint, answers `404` and changes nothing; subscribing without `refresh` records the present key. A push service that names the mismatch (a whole JSON answer of at most 1 KiB whose `reason` is Apple's `VapidPkHashMismatch`) marks the device the same way; a bare `401` or `403` can be a passing fault, so it is only retried. Its queued notifications wait for it to be set up again.
- **What ends notifications:** a new admin password, by the Account page, the API, the reset link sent by email or the CLI, removes every device and everything queued in the transaction that ends the sessions (a TOTP change does not). Deleting a project removes its queued notifications and turning the inbox off removes all of them, in the transaction that saves the setting. A subscription is saved only if its session still holds in the transaction that writes it. Right before each request the loop checks that the row is still queued and its project is served with the inbox on. A project that only cannot be read keeps its queue. A sign-out leaves the device: the app removes its own first.
- **Expired unsent:** a notification removed at the end of its day is counted on its device and shown in `last_error` until a delivery succeeds.
- **Payload:** one `aes128gcm` record in a body of at most 4,096 bytes. A longer payload has its `body`, then its `title`, cut at a character and ended with `…`.
- **Request:** `TTL` is what is left of the queued message's day (60 s for a test), `Urgency: high`, `Topic` 32 characters of the tag's SHA-256. Each connection resolves the name, refuses it unless every address is public and connects to the address it checked. This check is not governed by `webhooks.block_private_addresses`. No redirect is followed. The name lookup and request share 10 seconds.
- **Loop:** it reads once a second, with at most two requests in flight per device and 20 devices, so one device never holds up another. A claim is a 60-second lease, cleared at start. A timeout, a network failure, a refused address, `401`, `403`, `408`, `429` and `5xx` retry after 30 s, doubling to 1 hour, until the message expires; `Retry-After` can lengthen the wait, up to a day. A `429` that names a wait holds back every message of that device for the longest wait still asked (in memory: a restart asks again). A claim settles only its own row, and what is kept per device follows its uuid. Any other answer drops the message. `404` and `410` delete the device, unless its endpoint changed during the request. `401`, `403` and a dropped message are attention lines that name the device's uuid, at most one an hour per device. A failed database read starts a new loop after 1 s, doubling to 60 s.
- **Delivery is at least once.** A crash, or a shutdown that cut the request, between the service accepting a message and the row's removal sends it again with the same tag. A shutdown gives requests in flight 5 seconds. A device test in flight is cut at once and records nothing.
- **Restore hold:** the loop claims nothing and the test route answers `503` `held`.
- **Devices:** at most 20; one more is `409`. Subscribing is an upsert by `endpoint`; with `refresh`, which the app sends at each start, a device the server no longer has is `404` and stays removed, whether the owner removed it or its push service ended it. A label is plain text of at most 100 characters. An endpoint must be an `https:` URL without credentials and not a private address; its name is checked at each connection. A device's `last_error` is a fixed text, never an endpoint. `POST …/test` sends at once, outside the queue, and answers `{ accepted, error }`.
- **Overview:** a project whose inbox cannot be read is listed with `unread` 0 and `version` `""`, with one attention line until it reads again. The admin Projects page shows `–` for it. That page shows unread mail under each project's name, and late and unrouted mail when there is any, only while `inbox.enabled` is on.

Measurements are in [B192-push](../perf/B192-push.md).

## 9. Showing email safely

Email HTML is hostile. Independent layers, any one of which holds alone against scripts:

1. **A document of its own.** The frame loads `GET …/messages/:uuid/document`. The policy is a response header, so it holds in every browser; the iframe `csp` attribute exists only in Chromium and is not used.
   `Content-Security-Policy: sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-…'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`, plus `Referrer-Policy: no-referrer`, `nosniff` and `no-store`.
2. **An opaque origin.** `sandbox` without `allow-same-origin`, in the header and on the iframe, so also when the URL is opened directly. The document can never read our cookies, storage or API.
3. **One script, ours.** `allow-scripts` with a per-response random nonce admits only the script that reports the document's height with `postMessage`. The app accepts it only from that frame's window, as a bounded number.
4. **Sanitizing.** An allow-list of elements and attributes; any other element leaves only its content. Scripts, frames, objects, form controls, `base`, `link`, `meta`, `svg`, `math`, `template` and elements browsers read as raw text (`noscript`, `noembed`, `noframes`, `xmp`, `plaintext`, `textarea`, `title`) go with everything inside them. Links get `target="_blank" rel="noopener noreferrer"` and only `http`, `https`, `mailto` and `tel`. **A raw `<` in the output always begins a tag the sanitizer itself decided to write**, so no reader can find another.

- **Remote images are blocked by the policy**, not by rewriting, which covers CSS too. "Show images" reloads with `images=1`, which adds `https:` to `img-src`. It is per message and never remembered.
- **Inline `cid:` images:** the frame has an opaque origin, so its requests carry no session cookie and an authenticated URL would fail. The server writes them into the document as `data:` images (raster types only, up to 10 MB together; the rest stay ordinary attachments).
- **The composer** is in the app's origin, so any HTML it loads is dangerous: quoted mail, and also drafts and signatures, which a project's API token can write. All three are sanitized on the server when stored or served, and again with DOMPurify before the page shows them or TipTap parses them. Their images are dropped, so nothing remote loads.
- **Attachments:** `Content-Disposition: attachment`, `nosniff`, `Content-Security-Policy: sandbox`, `application/octet-stream` for everything except images, PDF and plain text. Nothing is shown inline as HTML or SVG.
- **Dark mode:** a plain-text message's document declares `color-scheme: light dark`; HTML mail keeps a white page, because its own colors assume one.
- Senders' names, subjects and filenames are plain text everywhere, with control and bidirectional override characters removed.
- The app itself is served with `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`.

### As built (B192c)

`src/inbox/render.ts` builds the document and the fragments for the composer. It never runs in the server: `src/inbox/renderer.ts` hands each message, quote, draft and signature to a child process, by the same `runChild` (`src/inbox/child.ts`) the parser uses.

- **Limits:** 4 s, 256 MiB of memory and 32 MiB of output for each child, two at a time for the whole instance. Up to 100 more wait up to 30 s in line. No child outlives its deadline, so the line always moves, and a message in it holds none of its markup or pictures in memory yet: they are read at its turn. A request that brings more than 64 KiB of JSON, at most 16 MiB, waits for its turn before its body is read. Such requests hold at most 64 MiB together, four times their bodies, and the bodies in line are at most 64 MiB; one more is refused at once with 429. A body without a declared length, as some reverse proxies send it, is counted while it is read: past 64 KiB it takes room for what has arrived and more as the rest comes, and gets 429 when that runs out, so fewer large ones fit at once. Every body, also an uploaded file (25 MB, from the attachment budget), stops with 413 as soon as it passes its limit. A slow request keeps the room it has until its body is in; only someone with access can make one. These places are apart from the parser's one, so opening mail never waits for intake or an import. The largest ordinary message (2 MB) takes about 0.25 s, and 4 s leaves room for a host that is sixteen times slower. Two hostile messages opened together hold up a third for one deadline.
- **Total memory:** plan for 1 GiB for the inbox's children, two of 256 MiB and the parser's 512 MiB, and the server's own on top. That is some 125 MiB at rest, up to 128 MiB for the attachment budget and up to 128 MiB for large drafts. 40 opens at once of a message with a 10 MB picture took it to 420 MiB, and 40 drafts of 3.9 MB saved at once to about 430 MiB ([measurements](../perf/B192-inbox.md)). Both together come to some 700 MiB, so the worst case is about 1.7 GiB. A 2 GB host can just hold it, with very little left for the system and nothing for another large service. The children reach their limits only on hostile messages; a host of 1 GB works for ordinary mail but can run out on those.
- **The children end with the server**, also when it is killed: each asks the kernel for that (`PR_SET_PDEATHSIG`) before it reads its input, as work that never yields could not notice a closed pipe.
- **Drafts and signatures** keep `data-signature=""` and `data-quote=""` on a `div`, which only mark a place for the composer. A quote made from a stored message loses both, so received mail cannot plant one and an answer to an answer has one outer mark. `colspan` and `rowspan` stay on cells, as whole numbers from 1 to 1,000. Sent mail keeps the marks, which other clients ignore. Its plain-text part, also made in a child, puts `|` between the cells of a row and each row on its own line.
- **Waiting is not silence.** `Bun.serve` cuts a connection that says nothing for 10 s. An inbox request has no such limit once its access is checked, because it may wait in this line, for room for its files or for a mail server, each for a limited time of its own. Nor have "Check connection" and the retry of an unrouted message, which wait for S3, and a device's test has 30 s for the push service. A cut there would leave the user not knowing whether their mail went out. While it reads its body and when it answers, the 10 s apply again. A reverse proxy in front has a limit of its own; the app then asks again, and a repeated send gets what became of the first.
- **When a limit is hit**, or the child crashes, the document shows a short notice and the message's text, escaped and without links, which takes one linear pass. When it was only too busy, the notice says so and to reload. A quote is then the text. A draft or signature is refused with 422, or 429 when no place was free, and nothing is stored: markup that was not cleaned is never used.
- **`HTMLRewriter` only says what it sees.** It and a browser can disagree: after `<svg/>` it reads a style as elements, and markup in an attribute there came alive in the browser (review round 2). So nothing of the message is passed on as it was. Every attribute is taken off and only allowed ones are put back, with `<` and `>` escaped and the first of a repeated one winning. The text of a `<style>` is written back with `<` as the CSS escape `\3c `. Every `<` that is only text becomes `&lt;`, and comments, CDATA, processing instructions and doctypes go. A quote and a draft keep no `<style>`, so it goes with its content there. A quote keeps every other word, also a hidden one such as a newsletter's preheader: where a badly closed element ends is the browser's to say, and a visible word must never be lost. Of a button only its label stays. An end tag that runs into the next tag takes that one along, as in a browser. Every tag the sanitizer writes also carries a random mark that no message can know. Last, `seal` reads the output once and takes the marks off: a tag without one goes, for example one in a quoted attribute of an end tag, which `HTMLRewriter` never shows, and any other `<` becomes text. A marked tag in a form the sanitizer does not write makes the message show as its text. An unfinished comment or tag at the end of a message is dropped. A message with more than 200,000 tags is shown as its plain text.
- `http:` and protocol-relative images are requested over `https:`; the policy allows nothing else.
- Quoted history at the end of a message (`blockquote`, Gmail, Yahoo, Proton and Tutanota wrappers, `>` lines in plain text) is folded into a `<details>`.
- Below 640 px fixed widths are released, so a newsletter made for a desktop fits a phone. HTML mail keeps a white page; plain text follows the reader's color scheme.
- `test/e2e/specs/inbox-document.e2e.js` proves the layers in a real browser, on a real instance: nothing of the hostile corpus runs and none of it fell back to text, 3,000 seeded random documents hold only allowed markup as the browser parses them, nothing is requested without consent, and cookies, storage, the parent page and the API are out of reach. It repeats the check with the sanitizer alone and with the policy alone. One exception: the sandbox does not stop a frame from navigating itself, so only the sanitizer stops a `meta` refresh. The first version passed in Chromium, Firefox and WebKit (Playwright 1.64.1, `INBOX_BROWSERS=chromium,firefox,webkit`); after round 2 it ran in Chromium. A `SameSite=Lax` cookie is sent with the frame's own load in all three. Playwright's WebKit is not Safari itself.

## 10. One-off IMAP importer

- `POST /api/inbox/import/imap` (`inbox:manage`), MCP tools `inbox_import_imap` and `inbox_import_status`, and `iglo.email inbox import-imap --url <project url> --mailbox <address> --host <host> --user <user>` with the password from `IMAP_PASSWORD` or a prompt, never an argument. One process owns the data directory, so the CLI is a client of the running server: `--url` is the project's root URL and `IGLO_API_TOKEN` an API user's `name:token` with `inbox:manage`. `--project` is not needed, since the host names it.
- `imapflow` over TLS on 993, certificate checked, private addresses refused as for webhooks (`webhooks.block_private_addresses`). The password lives in memory for the job; imapflow's logger is off; errors are mapped to fixed texts, so no server reply or credential reaches a log, a row or an API answer.
- **Folders** by special use: inbox, sent, archive and trash. Others go to `archive`. Junk and drafts are skipped unless chosen (`include`), and named in `skipped_folders`. Gmail's "All Mail" is read last and adds only what no other folder had; the mail it leaves out is counted in `skipped`.
- One message at a time through the same parser, threading and `dedupe_key` as SES mail, so a second run adds nothing. Sent-folder mail becomes `outbound`, `sent`. The date is the message's own `Date`, or the server's internal date when that is missing or absurd. `\Seen` and `\Flagged` are kept. No push. Read-only: the source mailbox is opened with `EXAMINE`, and nothing there changes.
- A message that fails is counted, with its folder and UID, and the job goes on. A lost connection is retried. One job per project at a time; it can be cancelled, and its mailbox cannot be deleted meanwhile. The subject fallback's 30 days count from the message's own date.

## 11. The app (`web/inbox/`)

- **Base:** `cloudflare/agentic-inbox` at `48039bb` (Apache-2.0): React 19, Tailwind 4, `@cloudflare/kumo`, Phosphor icons, TipTap, Zustand, TanStack Query, React Router in library mode, DOMPurify. The AI agent and MCP panels, server rendering and Workers code are not taken. Push and mobile patterns come from `hieunc229/mailflare` (AGPL-3.0). Adapted files keep their notices and say they were changed; both licenses are bundled.
- **Build:** `scripts/assets-build.ts` builds it with `Bun.build` and the Tailwind plugin into hashed files in the embedded asset manifest. Nothing is fetched from a CDN at run time.
- **Must feel like a daily mail client:** instant list and thread switching from cache, archive and trash with undo, keyboard shortcuts (`j/k`, `e`, `#`, `r`, `a`, `f`, `c`, `/`), draft autosave that survives a reload, new mail appearing without a reload (polling the summary while visible), unread counts in the title, clear empty, error and offline states, dark mode, and touch targets of at least 44 px on a phone, where list, thread and composer are full-screen steps.
- The states of a sent message (`sending`, `failed`, `unknown`, `bounced`) are visible in the thread with what to do next.

### As built (B192f)

- **Addresses:** `/inbox/` is every project's mail, `/inbox/<slug>/<view>` one project's, `/inbox/<slug>/t/<uuid>` a conversation, `/inbox/_/settings/<page>` the settings. `?compose=<slug>/<uuid>` opens a draft over any list or conversation, so reload, back and links work everywhere. Compose in Settings opens over "All inboxes", and closing it leads back to Settings. "All inboxes" merges one cursor per project in the browser; a project that fails to load is named and the others still show.
- **Drafts** go to the server shortly after every change. These rules decide everything else (`state/draft.ts`, `state/draft-copies.ts`):
  - **Nothing is deleted unasked.** The app deletes a file or a draft only when the writer clicked exactly that. The server's list of files is the truth: it is shown whenever a save or a read brings it, and never made to match the screen. Saving again, recovering a draft and answering a question delete nothing.
  - **Two deletions happen without a click**, and the server checks them: closing a forward this window made and nobody used (no typing, no file added or removed), and removing the source after a draft moved to another project. Like "Delete draft" they name the revision and the files. A move creates the new draft first and asks for the deletion once. On a `409` the draft stays: a move says that there are two drafts now, and "Delete draft" shows what changed and asks again.
  - **Unknown text is a question.** A `409` over text this editor doesn't know (words, formatting, links, layout, spaces and line breaks in `pre` and `code`, sender or people) asks which to keep, and blocks sending until then. That the server may have a draft is stored before the first `POST` leaves, whether or not anything was typed. After a `POST` without an answer, the repeated one returns the draft as it is now, which is compared in the same way before any `PUT`.
  - **A deleted draft comes back as text only.** "Keep as a new draft" makes a new message without files, also without a forward's originals. It names the files the old one had and cannot be sent until each is chosen again or the writer chooses "Send without these files". Typing, waiting and a reload don't answer that. The list is kept on this device only, and stored before the new draft is made. When it can't be, the question itself names the files and offers "Keep without these files".
  - **Copies on this device belong to one editor.** Each writes `localStorage` under its own key, holds a lock of that name while it is open, and clears only its own copy, once the server confirmed exactly that text. A copy without a lock is a leftover. It is saved at the next start, when the connection returns or when its draft is opened, as an ordinary `PUT` with the revision it was based on. When the draft moved on meanwhile, the `409` makes it a question. Of several leftovers of one draft the newest is saved first; the others then become questions one at a time. A leftover whose draft was deleted follows the rule above.
  - **Closing during an upload**, by the button, Back, Esc, another conversation or another project, finishes it in the background: the composer goes away, the page still warns before it is left, and opening the draft again picks it up. A file that failed is named instead of "Draft saved".
  - **Every file has its id before it leaves.** The app picks the attachment's uuid (`PUT /drafts/:uuid/attachments/:attachment`), so a file is recognised by that and names are only for display: a second file of the same name is an entry of its own. The ids are version 7 uuids, so each says when its file was added. Every file shows its size, and that time too when another has the same name and size, attached or not, also after a reload and in a recovered draft. Notices and buttons name the file in the same way and never by an order. An attached file can be opened. Of two that look exactly the same the notice offers no "Send without this file", and only the buttons beside each act on it. It is attached exactly when the server lists its id. Otherwise it is on its way, failed (with the reason) or unknown. The last two stay on the draft, on this device and also after a reload, each under its own key, and stop the send until the writer decides about each: "Try again" sends the same file under the same id, "Choose again" replaces it by a new one, and "Remove" or "Send without this file" ends its id with a `DELETE`, after which a late upload is refused. So nothing goes out against the writer's choice and nothing is attached twice.
  - **A removal holds until the server confirms it.** From the click the file is "Removing…", never attached again on the screen, on this device also after a reload. The app repeats the `DELETE`, which answers the same each time, until it gets its `204`: every 10 seconds, when the connection returns and at Send. No send leaves before that, a send already waiting included. While there is no answer the app says that it doesn't know.
  - **An upload without an answer** (a lost connection, a reload, a server error) may have reached the server, so the app looks for its id in the draft. Until the server can be asked, it says "We don't know yet if … was attached" and keeps asking.
  - **A `404` for the draft is an answer**, whichever request finds it: the draft was deleted or submitted, and the text is offered as a new draft. Only a lost connection or a server error means "try again".
  - **A save the server refuses** (`422`: the text could not be cleaned) stays on the device and the composer says so. A busy server (`429`) is asked again, for signatures too. A `404` on a deletion means deleted elsewhere or sent, and is never reported as "deleted"; when the draft's first `POST` got no answer, it means the server doesn't have it.
  - **Whether the browser can keep text is decided once**, at the start, and for good at the first write that fails (`lib/storage.ts`). From then on nothing is written to it: the app says so once, everything else works, and what isn't on the server lives as long as the window. Leaving the page asks first while there is such text or an upload, also of a composer already closed.
- **The quoted original never goes through the editor.** It is one block at the end of the draft's HTML, `<div data-quote="">`, with the attribution or the forward header and the server's quote. The composer shows it below the text as it will be sent, tables included, and appends it unchanged to whatever the writer types. "Remove quoted text" is the only thing that takes it out, and can be taken back until the composer closes. Being part of the draft's HTML, it is in every save, copy on the device, comparison and recovery; the conflict question names a quote that differs. Pictures in it are left out, and it says so. Only a last top-level block with the mark counts; anything else is ordinary text. The editor itself has no tables: a table pasted into the writer's text becomes a line per row, with " | " between cells.
- **Answering twice:** Reply or Reply all on a message with a reply already begun, on the server or only on this device, opens that one and says so.
- **Sending** waits for uploads and removals under way and stops when one failed. Every file on the screen when Send was pressed has to be attached, unless the writer removed it: a new or a missing one is named, and the writer sends again. "Send without this file" locks the text from the click too. The request names the revision and those files, so a change from another window is never sent unseen. A send that didn't happen brings its reason into view and moves the focus there. The text is locked meanwhile. The header, the notice and the toasts go by one state: sent, not sent (the server refused it, still has the draft, or was never asked) or "We don't know yet if this was sent".
- **A lost answer to Send** (no connection or a `5xx`) is looked up at once, then every 10 seconds, when the connection returns and on "Check now". The app saves the same text again with the revision it sent. If that works, the message wasn't sent, and the new revision makes the server refuse the lost request should it still arrive. A `404` means it is no draft any more, and the app asks what became of it, as below. The text stays locked until this is known; closing the composer says that it isn't.
- **"We don't know yet" is only for a request that may have left.** While the browser is offline neither a save nor a send makes a request, so Send says "Not sent" and the text stays editable. **Files are approved in one place**, right before each send request and again before its repeat after a `409`: the files must be the ones the writer saw when pressing Send, and none may be missing. Otherwise nothing is sent, and the file is named. While a message is being sent or looked up nothing can be attached: the paperclip is off, and a dropped, pasted or late chosen file is refused with the reason.
- **"Message sent" is claimed only for this window's version.** A send answers the message with `sent_revision`, the draft revision that was submitted. The version is this window's when that is the revision its own save returned, or that it opened and didn't change, with the same attachments. Content is never compared for this. When the server raised a revision by itself, the app saves once more before it sends, so the revision always stands for exactly the text on the screen.
- **A submitted draft is described by its message's own status**, together with whose version it was: one table in `state/outcome.ts` for `sent`, `sending`, `failed`, `unknown` and `bounced`. Another window's version is shown with its recipients and time and can be opened, and this window's text stays. A different revision doesn't mean a different text, so the app never says that this window's text wasn't sent: it asks the writer to check the message before sending again. When a draft turns out to be gone, the app asks what became of it with a send request for revision `0`, which no draft has, so it can't send anything: it answers the message, or `404` for a deleted draft.
- **After a release** an open app may ask for files that are gone. Boundaries around the app, the composer and Settings then offer a reload; for any other error they say that something went wrong. The app also compares the page's script name when it comes back to the foreground and shows a line with a Reload button. It never reloads by itself, and the text being written is kept.
- **Build:** `scripts/inbox-build.ts`, called by `scripts/assets-build.ts`. The editor and Settings load on demand. `src/server/inbox-app.ts` holds the page's policy and the caching rules; serving `/inbox/` from the instance is not wired yet. Tailwind reads only the sources `app.css` names, so a commit gives the same files in any directory with its own `bun install`; with a linked `node_modules` the script names differ.
- **Oldest browser:** iOS 16.4, the first with web push. `web/inbox/tsconfig.json` types the app's own code against ES2023, and `test/inbox/safari.test.ts` looks through the built scripts, dependencies included, for calls that Safari 16.4 lacks, by MDN's compatibility data. The build replaces `light-dark()`, which Safari has since 17.5.
- **Cost of the build** (12 threads, three runs each): assets 0.16-0.23 s before, 0.96-1.39 s after; `bun run build` 6.5-9.0 s before, 8.0-9.2 s after; executable 96.9 MB before, 98.9 MB after. Gzip: start 288 KB of script and 27 KB of styles, editor 156 KB and composer 13 KB on first use, Settings 19 KB, service worker 2 KB.
- **Long lists:** 468 rows scroll at a median of 25 ms and a 95th percentile of 86 ms a frame with the CPU slowed four times, older pages loading meanwhile; a 60-message thread at 17 ms and 25 ms. Rows carry their quick actions only while pointed at or focused.
- **Tests:** `test/inbox/mock-server.ts` is the API in memory with the real policies of section 9; `test/e2e/specs/inbox-*.e2e.js` drive the app against it. `bun test/inbox/mock-server.ts 8080` starts it for a look at `http://localhost:8080/inbox/`.
- **Known limits:** shortcuts do not work while the focus is inside a message's frame; a first `POST` or a move whose answer is lost can leave an unused second draft; the files a deleted draft had are named only on the device that recovered it; a subscription the push service ended before the app reported its replacement shows as off until turned on again; Drafts has no bulk selection.

## 12. Security invariants

1. Email-authored markup never runs a script and never gets our origin (extends D200, D201).
2. A project's credentials reach only that project's mail (D142).
3. Every 1:1 recipient passes `src/validation/policy.ts` (D206).
4. IMAP and S3 secrets never appear in a log, an error, an API answer or a job row.
5. An SNS message is believed only with a valid signature, age and allowed topic (D75), and only for the configured bucket.
6. **An S3 object is deleted only after its message is committed in every matching mailbox, or by an explicit discard.**
7. Nothing that may have been sent is sent again without the user asking.
8. Sizes, counts, lists and concurrency are bounded.
9. Message contents and addresses are not logged; attention lines name ids.

## 13. Tasks

One PR each. B192a first; then b, c, d, e, f and h in parallel; g last. **B192a also lands the shared seams**, so the parallel tasks fill in their own files instead of all editing `compose.ts` and `instance.ts`: the `inbox` member of `Project` with start, stop and recovery hooks; the dispatch points for `/inbox/`, push, intake and the inbox mount; the permissions; the `inbox.*` keys; the CLI entry; and `enqueuePush(db, …)`, which writes `push_outbox` inside the caller's transaction (b and c call it, e sends the rows); and `addressesChanged`, which c calls when a mailbox or alias is added, to make `unrouted` rows due and wake intake. MCP tools are generated from the OpenAPI document, so c excludes the inbox operations there (Phase 2) and d leaves its two in.

| Task | Scope | Owns |
|---|---|---|
| **B192a** | Both migrations, `types.ts`, store, files, MIME, threading, `deliver`, search, contacts, purge loop; permissions and their role upgrade; the shared seams; parse measurement | `migrations/0042_inbox.sql`, `migrations/instance/0007_inbox.sql`, `src/inbox/{types,store,files,mime,threading,deliver}.ts` |
| **B192b** | SNS route, S3, routing, loop, sweep, verdicts, unrouted, settings with their admin fields | `src/intake/*`, `inbox.*` settings |
| **B192c** | HTTP API on both mounts, permissions, `render.ts`, 1:1 sending, SMTP reply in `Outcome`, bounce claims, OpenAPI | `src/inbox/{api,send,render}.ts`, `src/messaging/{email,dispatcher}.ts`, `src/bounces/ses-route.ts` |
| **B192d** | IMAP importer: API, MCP, CLI | `src/inbox/{imap-import,import-routes}.ts`, the CLI command |
| **B192e** | VAPID, encryption, push loop and routes, summary and its part of the admin Projects page | `src/push/*`, the `/api/instance/push` and summary routes |
| **B192f** | The app with its service worker and manifest, its build, `/inbox/` serving and redirects, browser checks | `web/inbox/*`, `scripts/assets-build.ts` |
| **B192h** | `inbox/` in backup, verify, restore and the deleted-project archive | `src/backup/*`, `src/projects/deleted.ts` |
| **B192g** | Setup guide, compiled-binary end-to-end test, final documentation | `docs/operations.md`, `test/e2e` |
