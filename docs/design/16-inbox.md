# Inbox and 1:1 email

**Status: Phase 1 is built** ([D208](09-decisions.md#d208-business-inbox-11-mail-pwa-web-push-and-react-spa-shell-owner-2026-12-21), corrected before coding by [D209](09-decisions.md#d209-inbox-design-corrections-before-coding-lead-2026-12-22)). Each section's "As built" notes are the code. Where they and the text above them differ, they win. What is left is in [status.md](../status.md#hardening-backlog).

This document specifies how `iglo.email` adds receiving mail, per-project mailboxes, 1:1 sending, central instance notifications with PWA Web Push, a one-off IMAP importer (API + MCP + CLI), and an embedded React SPA mail client — while keeping one compiled Bun + SQLite executable and strict project isolation ([D142](09-decisions.md#d142-one-instance-serves-several-projects-owner-2026-11-23)).

### Legacy and shared storage

An empty installation starts without a project. No slug has special Inbox rights. Before offline activation the per-project sections below describe the running system. After activation this section and the [shared HTTP contract](#shared-http-contract) supersede their storage, access and routing rules. A schema upgrade, enabling Inbox or reading the domain registry never initiates a cutover.

The active generation stores mail, replay keys, imports, original files and attachments once at the instance. The owner can use it with zero projects. A full backup carries the generation and shared files together. A project snapshot cannot restore them. A held generation permits reads and blocks writes, delivery and sending until release. Project deletion removes its assignments and preserves the mail.

Mailbox delivery still follows exact, untagged and catch-all routes. Current domain assignments decide access separately. A project sees a copy only when every proven local domain resolves to that same live project ID. Missing, mixed, conflicting or incomplete evidence keeps the copy owner-only. Sweeps and unverified imports cannot establish rights. Reassignment changes access to history immediately. A shared thread keeps its UUID, but each view derives search results, counts, flags, participants and links from its selected messages. Push links use owner scope. The global unread count includes each unread Inbox message once.


Instance migration 0009 adds an empty copy of the Inbox schema alongside the existing intake tables. The singleton `inbox_generation` table stays empty on legacy instances. Only verified offline staging may assign its nonempty generation ID. Backups must preserve the ID and recovery must refuse mismatched generations. A marker alone never enables instance delivery.

Project 0042 still applies the role grants and the same table definitions as before. Instance replay keys have an explicit integer primary key to preserve the original before semantic duplicates across database rewrites. Offline generation must preserve that order for each message. The first replay digest covers original MIME bytes. The file digest covers compressed bytes.

`src/inbox/evidence.ts` accepts facts from trusted internal callers. It keeps original matches by source and indexes normalized recipients separately from editable identities. New instance deliveries supply evidence even when its state is unknown. A duplicate cannot promote unknown evidence. Conflicting verified recipient sets withdraw project visibility. The offline copier inserts threads before messages to seed message state and records source project identities independently of current assignments for restore holds.

`src/inbox/scope.ts` resolves all matched domains in the caller's SQLite snapshot. The connection's temporary mapping cache follows registry and evidence revisions independently. The staged tables have no runtime reader or writer on the legacy mounts. [Storage measurements](../perf/instance-inbox-storage.md) cover both schemas.

## 1. Goal and phases

Replace external business mailbox providers (Zoho Mail, Gmail "Send mail as", which Google switches off for external SMTP in January 2027) with a self-hosted inbox in `iglo.email`. The reader to design for is someone leaving Gmail who handles all their business mail here every day.

### Phase 1 (this document)
- **SES inbound:** mail arrives through an SES receipt rule that writes the raw message to S3 and publishes an SNS notice. S3 holds the message until it is durably stored here, and longer if the instance keeps delivered originals ([D211](09-decisions.md#d211-temporary-retention-of-delivered-originals-in-s3-owner-2026-12-22)).
- **Per-project mailboxes and aliases, 1:1 sending:** compose, reply, reply-all, forward, drafts, attachments, `From` picker, through the instance's SES configuration.
- **Embedded React app at `/_/inbox` on the instance host:** adapted from `cloudflare/agentic-inbox` (Apache-2.0).
- **Central overview and Web Push** for every project from one installed app, with no third-party relay.
- **One-off IMAP importer** through API, MCP and CLI.

### Phase 2 (Q1 2027)
- Subscriber context next to a thread; replies stopping sequences; AI features (the MCP tools came early, [section 7](#inbox-mcp-endpoint-d221)); rules, labels and snooze; a web inbox for project users who are not the instance admin.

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
  filter.ts       the antispam rule engine: pure rules, per-rule modes, the recorded decision (#401)
  spam-memory.ts  the reported-spam samples table and fingerprint matching (#403)
  retro-sweep.ts  judging stored mail with the same rules: evaluable set, stored context, hits (#405)
  render.ts       the message document shown in the sandboxed frame
  send.ts         1:1 MIME assembly, send, settle
  api.ts          the inbox HTTP handlers, mounted twice (section 7)
  imap-import.ts  the one-off importer
  imap-checkpoints.ts  durable per-folder import progress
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
- `deliver(raw: Uint8Array | Blob, meta: DeliveryMeta)` returns a promise of `{ message, thread, duplicate, push }`. Both ids are UUIDs. The optional fields alongside `mailbox` are `deliveredTo`, `verdicts` (spam, virus, SPF, DKIM, DMARC and policy, lowercase keys), `imported`, `direction`, `folder`, `read`, `starred`, `receivedAt` (a Date) and `muted` (a sender-rule decision from intake, #402: file in archive with no push, except that a virus FAIL still files spam). Mark imports explicitly. Their Date header wins if it falls between 1970 and one day after the supplied internal date. Live delivery uses receipt time. The push preview is `{ from, subject, snippet }` or null. An exact replay uses the raw digest before launching a parser. A duplicate in the inbox returns the preview again so the instance can complete an interrupted transaction.
- `unread(limit)` returns `{ unread, version, threads }`. Zero asks for counts only. `enqueuePush(db, project, payload, now)` in `src/push/store.ts` uses the caller's instance transaction and the payload id for deduplication per subscription.
- `createInboxApi` and `createInboxImport` receive the project router and authentication, the store and an instance access object. The instance handler receives the original request and peer address. Its access object provides `auth()`, `heldElsewhere(value, domain)`, `addressesChanged()` and `push(payload)`. Call the address check and save synchronously, then notify intake. That notification makes unrouted rows due and wakes the intake loop. The CLI dispatches `inbox` to `runInbox(args)`.

One parser slot in the instance budgets serves intake and imports across all projects. The slot covers reading the source through committing and releasing the parsed bytes. Waiting live deliveries go before queued imports, in arrival order within each group. Importers pass `imported: true` and await each delivery before fetching another message.

Postal-mime can allocate gigabytes when escaping a mixed message before returning the body. A worker thread shares the server's memory. Delivery therefore starts the same executable as a parser child. The parent samples the child's memory every 5 ms, resident and swapped out together, kills it above 512 MiB and sets a 15 s deadline on the injected clock. Sampling sets no fixed bound: what a child takes between two looks comes on top, more so when the server itself is kept waiting for a CPU. The child asks the kernel to end it with the server (`PR_SET_PDEATHSIG`), before it reads its input. Only a server killed in the short moment while a child starts can leave one behind, without either limit. If the child fails, exits without a result or exceeds a limit, the server re-reads only selected headers from the first 32 KiB, at most 4,096 characters per field. It stores the source and marks the message "Unable to parse message". The parser accepts up to 40 MiB, 256 KiB of headers across parts, 512 parts and 32 nesting levels. Attached messages stay attachments. Each address list keeps up to 250 entries. The searchable text and HTML projections keep up to 1 and 2 Mi UTF-16 code units respectively. The top-level `List-Unsubscribe` (998 characters, like a message id), `Precedence` (256, lowercased) and `X-Mailer` (512) values are captured for the filter alone (#409), cut the same way the other fields are: a huge header is truncated after PostalMime's existing 256 KiB header bound and widens neither the child's 512 MiB memory limit nor its output, and the three values are never stored or shown. A parse failure or truncated body is marked in the message detail. The raw source is retained in full. See [measurements](../perf/B192-inbox.md).

## 3. Data model

### 3.1 Project database (`migrations/0042_inbox.sql`)

- **`inbox_mailboxes`**: `uuid`, `address` (lowercased), `display_name`, `signature_html`, `is_default`, `catch_all_domain` (nullable, unique: takes mail to any other address at that domain), timestamps.
- **`inbox_addresses`**: every address that receives mail, a mailbox's own and its aliases: `address` (unique), `mailbox_id`, `display_name`, `is_alias`. One table, so one address can never be both a mailbox and another mailbox's alias.
- **`inbox_threads`**: `uuid`, `mailbox_id`, `subject`, `normalized_subject`, `snippet`, `participants_json`, `folder` (`inbox`, `archive`, `spam`, `trash`), `trashed_at`, `unread_count`, `is_starred`, `message_count`, `has_attachments`, `has_sent`, `last_message_at`, `merged_into` (nullable), timestamps. `trashed_at` is set on entering `trash` or `spam` and cleared on leaving, so the 30 days count from then.
- **`inbox_messages`**: `uuid`, `thread_id`, `mailbox_id`, `direction` (`inbound`, `outbound`), `status` (inbound: `received`; outbound: `draft`, `sending`, `sent`, `unknown`, `failed`, `bounced`), `status_detail`, `is_read`, `rfc_message_id` (the id recipients see), `sent_message_id` (the id we set, when SES replaced it), `ses_id`, `in_reply_to`, `references_json`, `from_address`, `from_name`, `to_json`, `cc_json`, `bcc_json`, `reply_to_json`, `subject`, `text_body`, `html_body`, `raw_file`, `raw_file_sha256`, `raw_size`, `dedupe_key`, `auth_json` (SES's verdicts, plus `dangerous_attachment` when an enforced dangerous-attachment hit blocks downloads, #407, and plus `live: true` when the copy was stored with verdicts supplied on the live path, #405 — the durable form of delivery's `live`, read back by the retro-sweep; copies stored before the marker carry no `live` key), `delivered_to`, `message_at`, `revision`, `source_message_id` and `source_kind` (what a draft replies to or forwards), `resend_draft_id`, timestamps. `UNIQUE (mailbox_id, dedupe_key)`. The row `id` is never reused, so work that began on a draft can tell it from a later one with the same `uuid`.
- **`inbox_contacts`**: `(mailbox_id, address)` primary key, `name`, `last_at`, and since 0047 (instance 0015) `trusted_manual` and `trusted_derived` — the sender trust tiers of section 4.4 (#400). Kept by the store as messages are written, so completing an address never scans mail.
- **`inbox_refs`**: `(mailbox_id, ref)` primary key, `thread_id`. Every id a message carries or refers to (section 5).
- **`inbox_attachments`**: `uuid`, `message_id`, `filename`, `content_type`, `content_id`, `disposition`, `size`, `file`, `sha256`. The client chooses the `uuid` of a file it uploads.
- **`inbox_removed_attachments`**: `(message_id, uuid)` primary key, the ids that `DELETE` ended for a draft. Rows go with their message.
- **`inbox_messages_fts`**: FTS5 (`unicode61 remove_diacritics 2`) over subject, people and text body. It indexes a text form of HTML-only messages. Kept in step with triggers.
- **`inbox_replays`** maps each mailbox and source key to a message. The key is the SHA-256 digest of the original bytes with a separate prefix for verdict-rejected mail. Deleting the message deletes all its replay keys.
- **`inbox_filter_hits`** (0046; instance 0012 in the shared database): one row per antispam rule that fired on a received message: `rule`, `mode` (`shadow` or `enforce`), `action` — what the rule would (or did) do: `spam` or `archive-no-push`, `reason` in the rule's words, and `created_at`. Rows go with their message. The API serves them as the message's `filter_hits`.
- **`inbox_filter_volume`** (0048; instance 0016 in the shared database): one row per sender address or domain with an open volume window in a mailbox (#412): `kind` (`address` or `domain`), the normalized lowercase `key`, `window_start` and `count`. Rows go with their mailbox. Counters are not carried across the offline generation transfer: 24-hour windows simply restart at cutover.
- **`inbox_spam_samples`** (0049; instance 0017 in the shared database): one row per distinct template a manual "Report spam" taught (#403): the sender `address` (its `domain` in ASCII form beside it), the normalized `subject`, the `body_hash` of the normalized text (empty when the message had none), and the match count `hits` with `last_hit_at`. Unique per `(address, subject, body_hash)`. No message FK: a sample survives its message being purged or deleted, until someone forgets it. In the shared database the table is the instance's one memory; in legacy mode it is this project's own, in its own database. Samples are not carried across the offline generation transfer: they restart empty at cutover, as the volume windows do, because a per-project memory silently becoming instance-wide at transfer would teach more than its reporter reported. Section 4.4.
- **`inbox_deleted`** records source digests and deletion time for received and imported messages permanently removed by the user or purged from trash or spam. It also stores the decoded identity digest with an `identity:` prefix when available for ordinary mail. The record lives with its mailbox and contains no mail content. It prevents a retained object from resurrecting deleted mail even if only the instance database is rolled back.
- **`inbox_state`** holds the polling version, the draft revision counter and the permanent sending flag. `sends_mail` is set in the transaction that first moves a message to `sending`, before SMTP, and is never cleared, whatever happens to that message.
- **`inbox_import_jobs`**: `uuid`, `mailbox_id`, `status` (`running`, `completed`, `failed`, `cancelled`), `host`, `username`, `folders_json`, counts, `error`, timestamps. Never a password or token. A job still `running` at start becomes `failed` ("interrupted; run it again").

**Permissions:** B192a adds `inbox:get`, `inbox:send` and `inbox:manage` to the permission list **and to the stored Super Admin role in 0042**. That role must match the list exactly or the project refuses to start (`src/roles/roles.ts`), so an upgrade test starts from a 0041 database.

**Folders are the thread's**, as in Gmail. "Sent" lists threads with a sent message, "Drafts" lists draft messages. A composed message's thread starts in `archive`, so it shows in Sent and not in the inbox; an answer moves it to `inbox`. Sending in a thread from trash or spam moves it to `archive`, so one's own mail is never purged with it. New mail in an archived or trashed thread moves it back to `inbox`.

**When messages join or threads merge:**
- A message that is not spam never joins a thread in `spam`. Spam registers nothing in `inbox_refs` until "Not spam", which registers its ids and may merge it. Trash preserves isolation in `spam_trash`, including for subject fallback. A move from either state to Inbox or Archive registers the ids and adds the sender to contacts. Permanent deletion never registers them. "Report spam" removes the thread's refs, so later good mail starts one new thread, not one per answer.
- A merge, and an import into an existing thread, takes the most visible folder (`inbox`, then `archive`, then `trash`) and clears `trashed_at` unless the result is `trash`. So one deleted message never takes its conversation to the trash, whatever the order of folders.
- The thread merged away keeps its row with `merged_into`; its uuid still opens the surviving thread, because notifications and open tabs link to it.

`dedupe_key` is the normalized `Message-ID`, or `sha256:<raw>` when there is none. A second message with the same key and different content (a sender reusing an id) is kept under `<id>#sha256:<raw>`: two successfully parsed copies count as one only when the id, `Date`, `From`, `Subject` and decoded content match. When either parse failed, only a known raw digest proves a replay. A verdict that sends mail to spam gives the copy a separate `verdict:` identity. If it arrives first, a later good copy keeps its own files, takes the normal identity and follows normal threading and push rules. The spam copy stays put. If the good copy arrives first, the failing one is a duplicate with no push. Retrying either delivery adds nothing. User moves to spam or trash leave the original identity unchanged.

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

- **`inbox_intake`**: one row per received message: `ses_id` (unique; the object key's last segment, which equals the notice's `mail.messageId`), `bucket`, `object_key` (unique together), `recipients_json`, `verdicts_json`, `envelope_from` (the signed notice's `mail.source`, normalized; empty for a sweep row, replaced when a signed notice supersedes a sweep, and cleared with the verdicts when a row is done or dismissed), `source` (`sns`, `sweep`), `state` (`pending`, `unrouted`, `delivered`, `kept`, `done`, `failed`), `attempts`, `next_attempt_at`, `lease_until`, `error`, `received_at`, timestamps. `kept` records a delivered original retained for repair. `delivered` awaits immediate deletion. `done` ends processing.
- **`inbox_repair_report`** stores the intake id, request start time, outcome and diagnostic detail for each original in the latest bulk repair. It contains no message content or addresses.
- **`inbox_sender_blocks`** (0013, rebuilt by 0014): `scope_kind` (`instance`, `project`, `mailbox`), `scope_id` (project slug, mailbox uuid, empty for instance), `kind` (`address`, `domain`), normalized `value`, `action` (`block` or `mute`, 0014; every pre-0014 row is `block`), `source_message` (the message uuid the rule was created from), optional `expires_at`, `created_at`; unique per scope, value and action, so a block and a mute for one sender at one scope coexist. **`inbox_sender_block_hits`**: `block_id` (set null when the rule is removed), a snapshot of the rule's kind/value/action/scope, `ses_id`, `matched_source` (`envelope` or `from`), `matched_address`, `created_at`; pruned after 90 days. Section 4.4.
- **`push_vapid_key`**: one row: `public_key`, `private_key_jwk`, created on first use. Stored as given, like SMTP passwords; the operations guide already tells operators to protect the directory.
- **`push_subscriptions`**: `uuid`, `endpoint` (unique), `p256dh`, `auth`, `label` (device), `created_at`, `last_success_at`, `last_error`, `failures`, `vapid_key` (the server key the subscription was made with), `expired` (notifications that expired unsent since the last delivery).
- **`push_outbox`**: `id` (never reused), `subscription_id`, `project` (the slug whose mail it announces), `dedupe` (unique with the subscription), `payload_json`, `attempts`, `next_attempt_at`, `lease_until`, `expires_at`.

0042 and instance 0007 were the next free numbers on 2026-12-22 (`main` at 5694a9a8, no open PR adds one). B192a brought both. Later tasks changed them before any release had them, and B192d added project migration 0043 (`inbox_imap_folders`, the importer's checkpoints). Instance migration 0012 (after 0011's intake envelope column) and project migration 0046 add `inbox_filter_hits` to the shared and legacy databases respectively (#401); the offline generation transfer copies it with the other message tables. Instance migration 0013 adds the sender blocks and their hits journal (#399), which live only in the instance database the generation transfer starts from. Instance migration 0014 (#402) rebuilds both tables to add the rule `action` (existing rows become `block`; the identity gains the action) — see section 4.4 for what a rerun after a test-only `user_version` rewind does to mute rows. Project migration 0047 and instance migration 0015 (#400) rebuild `inbox_contacts` the same way to add the sender trust flags, backfilling derived trust from sent history — see the trust tiers below for the backfill's boundaries and the same rerun caveat for manual marks. Instance migration 0016 and project migration 0048 (#412) add `inbox_filter_volume` to the shared and legacy databases respectively; unlike the message tables it is not copied by the offline generation transfer, so volume windows restart at cutover. The transfer carries the contacts' trust flags, and earns derived trust anew for a source from before they existed. Instance migration 0017 and project migration 0049 (#403) add `inbox_spam_samples` the same way, and it likewise is not copied by the offline generation transfer (above).

### As built (B192a)

Mailbox, thread, message, attachment and job rows use integer primary keys internally and public UUIDs. `inbox_state.version` changes on writes to mailboxes, threads, messages and attachments. `sendsMail()` reads the separate permanent sending flag. `beginSend(uuid, { revision, attachments }, localId, raw)` stores the built source and claims the draft once. The transaction returns 409 if the mailbox no longer owns the From address, the revision changed or the set of attachment UUIDs changed. The project allocates increasing revisions on creation and edit, so deleting and reusing a UUID cannot revive a previous claim. Revisions may skip numbers. Uploads and removals leave them alone. The claim checks the project and instance restore holds. Only a true result permits dispatch. `settle(uuid, outcome)` combines the SMTP result and SES notices in either order. It retains ids and refused recipients, advances status from sending through unknown, failed, sent and bounced, and marks a bounce unread only on the first transition. `outbound(id)` looks up a local send. The SES route gets `SesProject.inbox` with `slug`, `sendsMail()`, `outbound(id)`, `settle(uuid, outcome)` and the optional instance `push(payload)`. B192c owns the SES notice handling, HTML sanitization and the sending policy check before the claim.

Recovery changes sending messages to unknown, unread and in the inbox, and running imports to failed. A conversation it brings back from spam can merge with another, which then carries the message and its label. `InboxFiles.put` returns `{ name, sha256 }`. Both hash columns hold lowercase hexadecimal SHA-256 of exactly the bytes written, including zstd compression for originals. A raw file and its hash are present together. The store maintains summaries in the message transaction. Thread pages use a time and integer id cursor, with separate draft and thread indexes. FTS5 stores only the index and folds Polish ł explicitly in addition to the tokenizer's diacritic removal. Blank text alternatives use the HTML text projection. Embedded logos do not count as downloadable attachments. For searches matching over 4,096 messages, the store checks matching message ids in thread date order. The probe selects the query plan without excluding older hits. The hourly purge claims up to 25 expired conversations and unlinks after commit. A restart sweeps orphan UUIDs and only the inbox prefix in the shared staging directory.

### As built (B192h)

Backup copies the files referenced by each project snapshot. A purge that wins the race to a file causes a fresh snapshot with reuse of immutable copies. The command syncs files with bounded parallelism once the set is complete. Both backup and verification stream each file through SHA-256 and compare it with the database. Restore preserves the hold and file modes. The deleted-project tar includes the inbox and excludes staging.

## 4. SES inbound

### 4.1 Settings and route

- Instance settings: `inbox.enabled` (default `false`), `inbox.ses_topic_arns` (empty accepts nothing, D75), `inbox.s3_bucket`, `inbox.s3_prefix`, `inbox.s3_region`, `inbox.s3_access_key`, `inbox.s3_secret_key` (masked), `inbox.s3_keep_days` (nonnegative integer, default 0), `inbox.filter.rules` (a map from antispam rule id to `off`, `shadow` or `enforce`; default empty, and a rule it does not name runs in `shadow`, section 4.4), `inbox.filter.brands` (the brands the impersonation rule watches, each `{name, domains[]}`; seeded with the list in `src/inbox/brands.ts`, section 4.4), `inbox.filter.volume_address_24h` and `inbox.filter.volume_domain_24h` (the volume rules' counted-messages-per-24-hours limits, whole numbers of zero or more, defaults 5 and 20; zero disables that rule whatever its mode, section 4.4).
- `POST /webhooks/service/ses/inbound` on the instance host and unclaimed hosts, like `/webhooks/service/ses`. It uses the same signature, age (24 h) and topic checks and the same subscription confirmation (`src/bounces/ses.ts`).
- The bucket in a notice must equal `inbox.s3_bucket` and the key must be under `inbox.s3_prefix`; anything else is refused. A notice never names what we read or delete elsewhere.
- **S3 is the only payload path.** SES's inline SNS action is not supported: it bounces messages over 150 KB and leaves no copy to recover from.

### 4.2 Accept, then process

1. The route verifies the notice, inserts the `inbox_intake` row (`ses_id` conflict: already known, `200`), commits, answers `200` and wakes the loop. An insert that fails answers `500`, so SNS retries.
2. The loop claims a row, fetches the object (at most 40 MB, SES's own limit) and routes it: each recipient in the notice is matched, lowercased, against every project's addresses, then catch-all domains. `user+tag@` matches `user@`.
3. For each matching mailbox it calls that project's `deliver(raw, meta)`, which is idempotent by `dedupe_key`. A message to two mailboxes is stored once in each.
4. When every recipient in the notice has a mailbox and each has the message, the row becomes `delivered` or, with retention enabled, `kept`. Every instance transaction that records a delivery also queues its push notifications (section 8).
   If some recipients match and others do not, the matching mailboxes get it at once and the row stays `unrouted` with the rest. Each recipient moves from remaining to served in `recipients_json` in the transaction that records its delivery, so routing the rest later never brings back a copy the user has deleted.
5. Delete the S3 object immediately or after the configured keep time and mark the row `done`. A failed delete is retried and never undoes a delivery.

SNS deduplication needs no receipt table here: `ses_id` is unique. (`bounce_receipts` exists, but per project, for bounce notices.) `done` rows are pruned after 90 days.

#### Incoming DMARC reports

For newly routed mail, including aliases, catch-all, later assignments and sweep recovery, a committed report receipt takes the place of every mailbox copy of that original. It produces no thread, message, unread count, push or inbox files. In legacy project Inbox mode receipts and summaries live in `project.db`; in shared instance-owned Inbox mode they live in `instance.db` (`dmarc_receipts`, `dmarc_receipt_domains`, `dmarc_reports`) with the same domain-evidence authorization rule as shared messages, while project reads preserve any pre-cutover rows in `project.db` and `GET /api/instance/deliverability/dmarc` exposes the owner-wide view. Existing mailbox repairs and IMAP and EML imports keep their previous behavior. S3 retention and handling of unresolved recipients stay the same.

The isolated MIME parser looks for aggregate feedback XML in XML, gzip and ZIP attachments by extension or media type. A report needs metadata (organization, report ID and period), a policy domain and records with positive safe integer counts, dispositions and SPF and DKIM alignment. Each row contributes its count to each passing mechanism, to DMARC pass if either aligns, and to exactly one disposition. The first report for an organization, report ID, policy domain and period wins across all mailbox deliveries and wrappers in the project. Treat the [statistics](07-api-and-ui.md) as unverified sender claims. They never influence sending or spam decisions.

Each record must have exactly one row containing exactly one policy evaluation. Duplicate rows, policy evaluations, metadata, date ranges or published policies invalidate the whole attachment, even if the missing fields in one appear in another. No counts survive from earlier records of a malformed attachment.

Malformed feedback with report metadata or published policy and attachments with a standard `submitter!domain!begin!end[!id].xml[.gz|.zip]` filename stay internal. Subjects and SES verdicts have no role in recognition. Archive signatures only select attachments for inspection. If unpacking fails or a size limit prevents inspection, only a standard report filename identifies that attachment as a report. An invoice ZIP, a binary order starting with `PK`, a survey XML or an ambiguous gzip archive still reaches the mailbox even with a report subject. Diagnostics distinguish exhausted input budgets from invalid or oversized payloads.

Limits per original are 16 candidate attachments, 10 MiB input and 8 MiB decoded XML combined, within the MIME child's 15 seconds and 512 MiB. UTF-8 XML only, no DTDs, 32 levels, 128 characters per local name and 1,024 per selected value. ZIP supports one unencrypted stored or deflated XML member, without extraction to disk. No nested archives, forensic reports or historical scans.

### 4.3 Where mail could be lost

S3 is the durable queue and SNS only the bell. A **sweep** lists the bucket prefix at start and every 5 minutes and creates a row for each object without one. It skips `AMAZON_SES_SETUP_NOTIFICATION`, which SES writes when a rule is saved.

| Failure | What happens |
|---|---|
| Server down for less than SNS's retry window | SNS retries. Its HTTPS default is 3 retries about 20 s apart; the setup guide raises it to about an hour, within the AWS limit of 3,600 s. |
| Server down longer, topic misconfigured, SNS gives up | The object stays in S3. The sweep takes objects older than 70 minutes, so it never races a retrying SNS. |
| Swept message | The envelope is gone with the notice, so recipients come from SES's own `Received: … for address` line and from `To` and `Cc`; verdicts from `X-SES-Spam-Verdict`, `X-SES-Virus-Verdict` and `Authentication-Results`, read only in the block SES itself put on top, so a sender cannot forge them. A missing verdict is shown as unchecked, never as a pass. If none of our addresses is named, the row is `unrouted`; other people's addresses in `To` are ignored. An address in SES's own `for` that matches nothing stays `unrouted`, as in a notice. |
| S3 fetch, delivery or a project fails | Retried with backoff from 1 minute to 1 hour, without end while the object exists; an attention line after the 5th attempt. The overview shows how many messages wait. |
| Crash after the project commit, before the instance one | Replay to the same owner reuses the copy and queues the push. If ownership changed, the recipient waits for review before the new owner can receive a copy. |
| Disk full or a database error | The transaction rolls back, staged files are removed, the row is retried, the object stays. |
| Unknown recipient | Intake keeps the original and lists the sender, recipient and subject under Undelivered mail, where the operator can also read it before deciding. A first assignment after discovery delivers it automatically. A change of owner requires review, except for the late write under [Known limits](#known-limits-and-recovery-backlog). |
| Unparseable or oversized parts | Stored with what could be read; the raw source is always downloadable. A parser error is never a reason to drop or loop. |
| Object gone before delivery | `failed`, with an attention line naming the SES id. |
| Bucket lifecycle rule | Allow 60 days from creation for 30 days of retention after delivery. Waiting mail and failed listings generate repeated warnings after seven days. |
| A restored copy of the instance | While the restore hold is on ([D67](09-decisions.md)) neither the loop, the sweep nor the push loop runs, so a test restore never consumes production mail or notifies the owner's phone. The route answers `503`. |

Known limit: a swept message sent to several addresses where one was only in `Bcc` reaches the named addresses only.

### 4.4 Spam, viruses and spoofing

SES scans when the receipt rule has scanning on (the guide requires it) and reports `spam`, `virus`, `spf`, `dkim` and `dmarc` verdicts.

- **Spam:** `spamVerdict` `FAIL`, or `dmarcVerdict` `FAIL` where the domain's published policy is `quarantine` or `reject`, puts the thread in `spam`: no push, not counted as unread, purged after 30 days. A spam message never joins an existing thread.
- **Virus** `FAIL`: spam as above, and its attachments cannot be downloaded (`403`); the raw source neither. An enforced dangerous-attachment hit (#407, below) refuses downloads the same way, under its own flag.
- **Everything else** goes to the inbox. What the reader is told about the sender is described under [Who sent it](#who-sent-it).

<a id="who-sent-it"></a>**Who sent it.** Every received message, and undelivered mail when it is read, says outright what is known about its sender (`src/inbox/sender.ts`). `sender.level` is the first that applies:

| Level | When | Shown as |
| --- | --- | --- |
| `forged` | DMARC failed, and the domain asks to quarantine or reject such mail, or SPF failed too with no DKIM pass | red: "This is probably fake" |
| `suspicious` | the name shows a watched brand (`inbox.filter.brands`), also in lookalike letters, a word that mixes alphabets, or an address or web address of another site, also when every check passed | warning with the borrowed name |
| `verified` | DMARC passed, and the `From` field is exactly one address | green line with the domain |
| `unchecked` | no check results, as for imports | neutral line |
| `unconfirmed` | SPF or DKIM passed, none of the three failed, DMARC has no result, and the `From` field is exactly one address | neutral line |
| `unverified` | anything else | "We couldn't verify that this came from <domain>" |

SPF or DKIM alone never confirms a sender: both also pass for a domain of the sender's own, whatever address the mail shows. This is apart from the rules of section 4.4, which decide where mail goes and keep their own, laxer `senderCheck`. "How we know" lists the three results, a `Reply-To` at another site, the hosts the links lead to, and links whose words name another site than they open. It is open under a warning. Links are read from the cleaned markup in the renderer's child process, for a delivered message only once that list is open (`GET /messages/:uuid/links`). Findings in links never change the level. They come from the markup the document shows, or from its text when the markup cannot be cleaned. A lookup that fails answers `503` and can be repeated.

DMARC judges one domain. Unless a message has one `From` field that can only be read as the address shown, nobody knows that it was this one, so it is never `verified` (`unclear_sender`, kept beside the verdicts in `auth_json`; mail stored before v2.14.0 doesn't have it). Names and link words are compared as they look: invisible characters are dropped and styled letters folded. Two hosts are the same site when their registered parts match, by a short list of national groups and shared hosting domains (`src/inbox/site.ts`), not the full public suffix list. A plain forward can look `forged` too, and the card says so.

Undelivered mail carries `sender` in its list too, from the stored checks; swept mail has none there until it is read.
- "Report spam" moves the thread and, alone among the ways mail reaches spam, it teaches: the moved inbound messages leave spam samples the `spam-memory` rule matches later mail against (#403, below). "Not spam" takes that back: it withdraws the report behind the samples with exactly the fingerprints of the messages it restores.

#### Rule engine and shadow mode (#401)

`src/inbox/filter.ts` is a small pure engine beside the verdicts above. A rule is a separately
switched step: an id, the action it asks for (`spam` or `archive-no-push`), and a match over the
parsed message and its SES verdicts that answers a reason or nothing. The engine answers one
decision — `pass`, `spam` or `archive-no-push`, with the deciding rule and reason — plus every hit
it recorded. `src/inbox/deliver.ts` consults it after parsing, for live inbound mail only:
imports, repairs and outbound copies are not judged, and a message that failed to parse has too
little to judge. DMARC report receipts return before it, as they produce no message at all.

Each rule's mode comes from the instance setting `inbox.filter.rules`, read at delivery time, so
switching a rule off or from shadow to enforce needs no restart and no rebuild. A rule the setting
does not name runs in shadow. In shadow mode a hit is stored on the message (`inbox_filter_hits`,
served as `filter_hits`) and changes neither the folder nor the push: the message arrives exactly
as it would with no engine. In enforce mode the first enforced hit in registry order decides:
`spam` files the thread in spam isolated under its own `verdict:` identity, like a verdict
rejection, and `archive-no-push` files it in the archive and holds its push. SES verdicts keep
the first word over the engine — a verdict-spam message stays spam whatever the engine says, with
any shadow hit kept as metadata. A sender mute (#402, decided in intake before delivery) is the
one exception above both: it files archive without push ahead of a verdict-spam or an enforced
filter action, except when the virus verdict is FAIL, which still files spam. Every hit is
recorded in registry order, shadow and enforce alike (a rule that throws is logged, skipped and holds
up nothing), so the
stored format (`rule`, `mode`, `action`, `reason`, `at`) is the stable input shadow reports
read back. The retro-sweep of existing conversations (#405, below) does not read these hits:
it re-evaluates stored messages with the same rules, whose context it rebuilds from the
stored fields.

The instance Settings page's Inbox tab shows all of this under **Antispam rules**: each rule
with its mode, how many messages it caught and how many of those are still in the inbox or the
archive, and the newest hits with a link to the conversation (`GET
/api/instance/inbox/filter-hits`, `src/inbox/owner-filter-hits.ts`; the owner mount only, as the
hits span every project). Choosing a mode there saves with the page, like any other setting. An
opened message names the rules that caught it and whether they moved it.

The registered rules, in firing order, are `unknown-unverified` (#408, below), the two
auth-failure rules `dmarc-fail-unknown` and `spf-dkim-both-fail` (#410, below),
`brand-impersonation` (#406, below), `homoglyph-subject` (#411, below),
`dangerous-attachment` (#407, below), the two volume rules `volume-address` and
`volume-domain` (#412, below), `spam-memory` (#403, below), and `bulk-archive` (#409, below) last — its
`archive-no-push` asks only after every spam rule above it, so an enforced spam hit still
decides ahead of it — each starting in shadow like every rule that lands; a list
of shadow captures in Settings arrives with a later change.

#### Unknown and unverified senders (#408)

`unknown-unverified` (action `spam`) is the first registered rule. It fires only when all three
hold for the copy being delivered:

1. **The verdicts do not verify the sender**, read from the delivery's verdicts by
   `senderCheck` in `src/inbox/filter.ts`: any PASS among SPF, DKIM and DMARC verifies and passes; no PASS with at
   least one of the three present is `unverified`; none present is `unchecked`, which counts only
   on the live SES path — a delivery intake handed over with its verdicts supplied. Imports carry
   no verdicts and are never judged (the delivery hook above), so an imported `unchecked` can
   never fire it.
2. **The sender is outside the `trusted` tier in this mailbox** (#400): `unknown` and `seen`
   alike are judged — having written before is not enough. Delivery wires the lookup into the
   filter context (`mailbox`, plus `senderTier` read through the store for the parsed sender), so
   trust earned in one mailbox never passes mail in another.
3. **The message is no reply in an existing thread.** Only its references prove that:
   `In-Reply-To` or `References` naming a thread already registered in `inbox_refs` for this
   mailbox whose folder is not `spam` and whose `spam_trash` is 0. The guarded subject fallback
   (section 5) never counts — a `Re:` lookalike with no matching reference is judged like any
   other new mail.

In shadow (the default on a fresh instance, since the setting does not name the rule) a hit is
recorded and nothing moves. In enforce the copy files in spam with the engine's usual semantics:
its own isolated thread, the separate `verdict:` dedupe identity, no push. Imports (IMAP/EML),
repairs and outbound copies are never judged. An SES verdict-spam message (`spam()` over the
verdicts: spam or virus FAIL, DMARC quarantine/reject) keeps the first word in the store whatever
the rule decides — the hit is recorded as metadata and the verdict's spam stands; a sender mute
(#402) still files archive ahead of both, except virus FAIL. No schema change: hits use the
existing `inbox_filter_hits`.

#### Auth failures: DMARC, and SPF+DKIM together (#410)

Two further rules, each with its own id and mode in `inbox.filter.rules` and both in shadow on a
fresh instance (the setting does not name them), tighten the verdicts above without changing
them. The SES `spam()` refusal in the store — spam FAIL, virus FAIL, or DMARC FAIL under a
`quarantine`/`reject` policy — keeps the first word and is unchanged: on a message those
verdicts already file in spam, both new rules abstain and record no hit, so a refusal is never
reported twice. (`unknown-unverified` above is the deliberate exception: its hit on such a
message stays as metadata, as #401 recorded it.)

- **`dmarc-fail-unknown`** (action `spam`) fires when `dmarc` is `FAIL` **whatever the published
  policy** — `none`, or no policy supplied at all — and the sender is outside the `trusted`
  tier in this mailbox, and the message is no reply by references in an existing non-spam
  thread. Only the `quarantine`/`reject` policies abstain, and only because the verdicts
  already refuse there.
- **`spf-dkim-both-fail`** (action `spam`) fires when `spf` and `dkim` are **both** `FAIL` at
  once, under the same tier and reply conditions. One failure alone never fires it: forwarding
  and mailing lists break either check on legitimate mail far too often for one to judge on,
  which is also why both rules demand the tier and reply conditions and start in shadow.

The matrix, for one delivered copy (all shadow hits recorded in registry order, first enforced
hit deciding, as the engine section above):

| Verdicts and sender | `dmarc-fail-unknown` | `spf-dkim-both-fail` |
|---|---|---|
| `dmarc` FAIL, policy `none`/absent; tier `unknown`/`seen`; no refs reply | fires | — (unless SPF+DKIM also both FAIL) |
| `dmarc` FAIL, policy `quarantine`/`reject` | abstains: SES `spam()` files it | abstains |
| `spf` FAIL and `dkim` FAIL; tier `unknown`/`seen`; no refs reply; no SES spam verdict | — (unless DMARC also FAILs) | fires |
| Only one of `spf`/`dkim` FAIL | per its own row | never fires |
| `spam` FAIL or `virus` FAIL (any auth verdicts) | abstains | abstains |
| Tier `trusted` in this mailbox | passes | passes |
| Reply by `In-Reply-To`/`References` in an existing non-spam thread | passes | passes |
| Import, repair or outbound copy | never judged (the delivery hook) | never judged |

`seen` is judged like `unknown` — having written before is not trust; only `trusted` passes, and
only in the mailbox the copy lands in. Trust exempts the rules, never the SES verdicts: a
trusted sender's message a verdict files in spam still lands there. The subject fallback never
counts as a reply. In enforce a hit files the copy in spam with the engine's usual semantics —
its own isolated thread, the separate `verdict:` dedupe identity, no push — and several rules
may fire on one message, one hit each in registry order, still a single copy: a replay under
any mode is a duplicate of it, never a second message. No schema change: hits use the existing
`inbox_filter_hits`. [The operations guide](../operations.md#antispam-rule-modes) is the shadow
runbook: at least a week of live mail observed and its false hits reviewed before either rule
is enforced, per rule.

#### Brand impersonation (#406)

`brand-impersonation` (action `spam`) is the fourth registered rule. It asks for spam when a
brand someone has no right to borrow appears on a message that is plainly not that brand's:

- **The display name of `From` or the subject names a watched brand as a word or phrase** —
  case-insensitively, and with word boundaries: `pineapple` and `apples` do not name Apple, and
  `PayPalz` does not name PayPal, but `cPanel/Webmail Admin` does name cPanel (the slash is a
  boundary), and the words of a phrase such as Interactive Brokers still match across the spacing
  between them. A brand name inside a larger word explains, rather than impersonates, its subject.
- **The `From` host is not that brand's domain**: neither the domain itself nor a subdomain of
  it, matched as a host suffix — `accounts.google.com` is `google.com`, but `notapple.com` and
  `paypal.com.evil.example` are nobody's brand domain. A sender on one brand's domain claiming a
  different brand still answers for the different brand. The domains are the brand's entry in the
  instance setting `inbox.filter.brands`, read at delivery time like the rule modes.
- **DMARC did not pass.** A DMARC PASS verdict verifies the claiming domain and exempts the
  message, whatever it is called; an SPF or DKIM pass alone does not, because neither proves the
  borrowed name is the sender's own.

The guards are the auth-failure rules' above, and the rule abstains with no hit exactly as they do
when the SES verdicts already file the message in spam (`spam()` over the verdicts). The sender
must be outside the `trusted` tier in this mailbox (`seen` is judged like `unknown`), and the
message must be no reply by `In-Reply-To`/`References` in an existing non-spam thread; the subject
fallback never counts as a reply. Imports, repairs and outbound copies are never judged (the
delivery hook above). In shadow (the default on a fresh instance, since the setting does not name
the rule) a hit is recorded and nothing moves; in enforce the copy files in spam with the engine's
usual semantics — its own isolated thread, the separate `verdict:` dedupe identity, no push. No
schema change: hits use the existing `inbox_filter_hits`.

The watched list is the operator's, stored once as the instance setting `inbox.filter.brands`, a
list of `{name, domains[]}`. A fresh instance seeds eight brands from the production impersonations
behind this rule: Microsoft (`microsoft.com`, `microsoftonline.com`), Google (`google.com`), Zoho
(`zoho.com`, `zoho.eu`), cPanel (`cpanel.net`), Interactive Brokers (`interactivebrokers.com`,
`interactivebrokers.co.uk`, `ibkr.com`), Amazon (its storefront domains, `amazon.com` first),
PayPal (`paypal.com`) and Apple (`apple.com`). Subdomains of a listed domain are the brand's by the
suffix match, so only the registrable domains are listed. Domains anyone can send from — the open
consumer mailbox providers a brand merely hosts accounts on, such as gmail.com, outlook.com or
icloud.com — are deliberately absent: listing one would exempt every impostor holding an account
there. The list is edited through the settings API (`PUT /api/instance/settings/inbox.filter.brands`,
shape-checked on save: a name of 1 to 100 characters, listed once, with 1 to 20 valid domains each)
and on the instance Settings page's Inbox tab; an empty list watches no brand, which is also what
switching the rule `off` in `inbox.filter.rules` achieves without touching the list.

#### Homoglyphs and invisible characters in the subject (#411)

`homoglyph-subject` (action `spam`) is the fifth registered rule. It judges the subject alone —
never the sender's display name, never the body — and asks for spam when the subject deceives the
eye in one of three ways, checked in this order (`src/inbox/homoglyphs.ts`):

- **One word, two alphabets.** A word is a letter with the letters and combining marks that follow
  it: marks ride on their letter, so an invisible combining grapheme joiner, a variation selector
  or a decomposed accent cannot split one word into single-script pieces. When a single word
  contains a Latin letter (Polish ą/ł and German ß/ä are Latin) together with a Cyrillic or a Greek
  letter, it fires: the production case is a billing fake whose `Nоticе` and `Віllіng` borrow
  Cyrillic о, е, В, і, р and а for Latin letters. Pure words never fire — a Ukrainian, Greek, Polish
  or German subject reads as it always did, Latin and Cyrillic words in one subject but not in one
  word pass, and scripts outside this rule (Arabic, Hebrew, CJK) are out of scope.
- **Invisible characters.** Every bidi control (U+061C, U+200E–U+200F, U+202A–U+202E,
  U+2066–U+2069) and every control character (`\p{Cc}`) fires, as do U+200B, U+200C, U+2060–U+2064
  and U+FEFF anywhere in the subject. U+200D ZERO WIDTH JOINER fires only next to a letter —
  combining marks on that letter do not hide it; between pictographs it is the emoji joiner and
  passes, so 👩‍💻 and 👨‍👩‍👧‍👦 subjects are untouched.
- **Lookalike forms.** Fullwidth ASCII letters and digits and the mathematical alphanumeric Latin
  letters and digits fire, from the explicit ranges in `homoglyphs.ts`. Fullwidth punctuation does
  not: in a CJK subject it is ordinary punctuation (請求書：…！), not an imitation of ASCII.

The guards are the auth-failure rules' above, and the rule abstains with no hit exactly as they do
when the SES verdicts already file the message in spam (`spam()` over the verdicts). The sender must
be outside the `trusted` tier in this mailbox (`seen` is judged like `unknown`), and the message
must be no reply by `In-Reply-To`/`References` in an existing non-spam thread; the subject fallback
never counts as a reply. Those two exemptions are the whole allowlist: there is no extra setting for
legitimate multilingual mail, because the pure-script cases above never fire and a recurring sender
is one **Always allow this sender** mark away. Imports, repairs and outbound copies are never judged
(the delivery hook above). In shadow (the default on a fresh instance, since the setting does not
name the rule) a hit is recorded and nothing moves; in enforce the copy files in spam with the
engine's usual semantics — its own isolated thread, the separate `verdict:` dedupe identity, no push.
No schema change: hits use the existing `inbox_filter_hits`.

One plumbing note the bullet above hides: the shown subject is stripped of control and bidi
characters when the mail is parsed (`plain()` in `src/inbox/mime.ts`), and most of the invisible
characters are exactly those. The parser therefore also carries the subject as parsed for the
filter alone (`rawSubject`), bounded in `plain()`'s own units — trimmed first and cut after the
same 2000 kept characters — so padding of stripped characters (2001 bidi controls ahead of a
homoglyph word, say) cannot push the words that reach the shown subject out of the window the
rules judge. Storage and display keep using the stripped subject, so nothing the rule catches
becomes more visible by being judged.

#### Dangerous attachments (#407)

`dangerous-attachment` (action `spam`) is the sixth registered rule. It asks for spam when a
message from outside the `trusted` tier carries an attachment somebody could be run or opened
without a second thought (`src/inbox/dangerous-attachments.ts`):

- **By final extension**: `exe`, `scr`, `bat`, `cmd`, `ps1`, `vbs`, `js`, `hta`, `iso` or `img`,
  case-insensitively, after trimming trailing dots and spaces — the Windows semantics by which
  `invoice.exe.` and `invoice.exe ` open as the executable — and of the basename only, so a
  directory named `dir.exe` brands nothing. Only the final extension decides:
  `statement.PDF.EXE` fires, `statement.exe.pdf` does not.
- **HTML or SVG with a link**: the attachment is HTML or SVG by content type (`text/html`,
  `image/svg+xml`) or by extension (`.html`, `.htm`, `.svg`), and within its first
  1 MiB (`HTML_SCAN_BYTES`, 1,048,576 bytes) an `href` or `src` attribute — quoted or unquoted,
  any letter case, `xlink:href` included — carries an `http://` or `https://` address. A link
  past that first mebibyte is not seen; that bound is the deliberate limit of the scan. An
  address as plain text, or in an attribute that is neither `href` nor `src` (the SVG `xmlns`,
  say), is not a link and never fires it.

Archives are never opened: a zip carrying an executable inside is an ordinary zip here and
passes — that is an explicit decision, not an oversight, and the size of the archive contents
is never a reason to unpack them.

The guards are the auth-failure rules' (`judgedMessage`): the sender must be outside the
`trusted` tier in this mailbox (`seen` is judged like `unknown`), the message must be no reply
by `In-Reply-To`/`References` in an existing non-spam thread (the subject fallback never
counts), and the rule abstains with no hit exactly as those rules do when the SES verdicts
already file the message in spam (`spam()` over the verdicts). A virus `FAIL` therefore keeps
its own path — spam with downloads refused — with no second hit from this rule. Imports and
outbound copies are never judged (the delivery hook above).

In enforce the rule does what no other content rule does beside filing spam: the store sets
`dangerous_attachment: true` in the message's `auth_json`, beside the verdicts it already
carries, and that separate flag (never a forged virus verdict) refuses every download of the
copy — its attachments and its raw source answer `403` in both modes, the legacy store's
`raw`/`file` and the scoped reads' attachment lookup (the scoped raw route serves the store's
raw source), exactly as a virus `FAIL` does. The message API serves the flag as
`has_dangerous_attachment`, beside `has_virus`, in the legacy and scoped descriptions alike.
Copying the attachments into a draft (forward, "Send again") is refused the same way, as for a
virus; a plain reply copies nothing and stays possible. Moving the thread out of spam
("Not spam") does not clear the flag, just as it does not clear a virus verdict. The flag
follows the enforced hit even when a sender mute (#402) decided the folder instead (archive,
no push): the mute governs where the copy sits, the flag what may be taken from it. In shadow
— the default, since the setting does not name the rule — a hit is recorded and downloads stay
normal, flag unset. No schema change: the flag rides in the existing `auth_json` and the hit
in the existing `inbox_filter_hits`.

Repair never re-judges: it records no hit, moves no folder, and reads no rule mode. It
recalculates only the flag from the attachments it replaces, gated on the copy already carrying
the flag — the replaced parts still dangerous keeps the block (even if the rule has since been
turned down), parts no longer dangerous lifts it, and a copy that never carried it (shadow,
trusted, imported, or verdict-refused) stays exactly as downloadable as it was. A repair whose
parse fails keeps the old attachments and the old flag with them. Folder behaviour is repair's
usual one throughout: the thread stays where it was, spam or inbox.

#### Volume limits (#412)

`volume-address` and `volume-domain` (both action `spam`) are the seventh and eighth registered
rules. They judge how much mail one sender sends this mailbox, not what the mail says — the wave
that rotates addresses inside one domain (`techmeants.com` from four addresses in production)
walks past every per-message rule above. Delivery counts judged mail in `src/inbox/volume.ts`
before the rules compare it, per mailbox: one window per normalized lowercase sender address and
one per sender domain in its ASCII (punycode) form — the same unfolding the inbox's address
identities use, so a domain spelled as Unicode IDN or as punycode shares one window — each a
fixed 24 hours from its first counted message (`window_start` and `count` in
`inbox_filter_volume`, project 0048 / instance 0016). The first messages up to the
limit pass in the window; the next counted one and each after fire — a shadow hit only in
shadow, spam with the engine's usual semantics in enforce (isolated thread, `verdict:` identity,
no push). The limits are the instance settings `inbox.filter.volume_address_24h` (default 5) and
`inbox.filter.volume_domain_24h` (default 20), whole numbers read at delivery time like the rule
modes; a zero limit disables that rule whatever its mode. Address and domain windows are
independent: one judged message increments both whenever each rule is on with a non-zero limit.

Only judged mail is counted, exactly as the other content rules judge it (`judgedMessage`): the
delivery hook's live inbound copies (never imports, repairs, outbound copies or unparseable
mail), from a sender outside the `trusted` tier in this mailbox (`seen` is judged like
`unknown`), no reply by `In-Reply-To`/`References` in an existing non-spam thread, and no hit —
and no count — when the SES verdicts already file the message in spam. Guard-exempt mail spends
neither window's budget: a trusted transactional sender (Chatwoot and the like, marked per
mailbox) can write all day without ever firing either rule or burning the domain window for
everybody else at that domain. There is no bulk or `List-Unsubscribe` exemption here: a bulk
sender is judged and counted like any other, and marking it trusted in the mailbox is the
allowlist path. (#409's bulk rule below sits after these rules in firing order, so it changes
nothing about counting.) Windows are per mailbox throughout — volume filled in one
mailbox never fires in another, for the same address or domain. A window whose 24 hours have
run out restarts at the next judged message; rows are rewritten then, deleted with their
mailbox, and not carried across the offline generation transfer (windows restart at cutover).

While a rule is `off` — or limited to zero — judged mail from a sender drops that sender's open
window instead of counting in it, so switching the rule back on starts a fresh window at the
next judged message (a sender who writes nothing while the rule is off keeps a still-open
window across the switch until its 24 hours run out). Judging only reads the windows (the count
it compares includes the message in hand). The count itself is written in the transaction that
stores the new copy, so a duplicate, a failed store or an intake retry spends nothing. Two copies
judged at the same moment can therefore both read the same count, and the limit then fires one
message later. The hits themselves use the existing `inbox_filter_hits` like every rule.

Expired windows do not linger until their sender writes again: each counted delivery also
prunes its mailbox's expired rows, oldest first, bounded to 100 rows per delivery in the same
transaction (`volumePruneBatch` in `src/inbox/volume.ts`), so a rotating-address wave cannot
grow the table without bound between the deliveries the mailbox actually receives. A window
the delivery just opened or refreshed starts at the delivery's own time and is never pruned by
it.

#### Bulk mail (#409)

`bulk-archive` (action `archive-no-push`) is the ninth and last registered rule. It asks for
the archive without push — filed in Archive, searchable and browsable there, never spam and
not purged with spam — when the parsed mail carries a bulk signal:

- **A `List-Unsubscribe` header in any form** — an https or mailto target, several targets, a
  folded value, in any letter case of the name. The parser captures the first non-empty
  top-level value, cut at 998 characters like a message id (section 2). A
  `List-Unsubscribe-Post` header alone is a different header and is not a signal.
- **A `Precedence` of `bulk`, `junk` or `list`**, case-insensitively (the parser lowercases
  the captured, 256-character-cut value). `Precedence: normal`, or no `Precedence` and no
  `List-Unsubscribe`, is no signal.

`X-Mailer` never fires the rule by itself. The parser captures its first value (512
characters) for identity only in this change — it is not stored, not shown and read by no
rule — so a familiar bulk mailer named in `X-Mailer` (Mailchimp and the like) still passes
like ordinary 1:1 mail until a real bulk signal appears.

The guards are the other content rules' (`judgedMessage`): the sender must be outside the
`trusted` tier in this mailbox (`seen` is judged like `unknown`), the message must be no reply
by `In-Reply-To`/`References` in an existing non-spam thread (the subject fallback never
counts), and the rule abstains with no hit exactly as those rules do when the SES verdicts
already file the message in spam (`spam()` over the verdicts). Imports, repairs and outbound
copies are never judged (the delivery hook above). In shadow (the default, since the setting
does not name the rule) a hit is recorded and nothing moves. In enforce the copy files in the
archive with the engine's usual `archive-no-push` semantics (#401): the normal dedupe identity
(never the isolated `verdict:` one), ordinary threading, no push — joining an existing
thread still takes the most visible folder, as for any new mail (section 3.1). Sitting last in registry
order, it asks only after every spam rule above it, so an enforced spam hit on the same
message still decides ahead of it; the volume rules above likewise still count bulk mail
before it (see #412 above).

The trusted exception is deliberate: bulk or transactional mail from a sender marked trusted
in this mailbox passes normally — inbox and push — in every mode, and that mark is the
allowlist for a recurring newsletter or transactional source. The limitation is the converse:
in enforce, an *unknown* transactional sender that adds `List-Unsubscribe` (a receipt or
alert from an address not yet trusted in the mailbox) files in the archive until it is marked
trusted there. A week of shadow hits is how those senders are found before enforcing. No
schema change: the three captured header values stay inside the parser's result, and hits use
the existing `inbox_filter_hits`.

#### Reported-spam memory (#403)

`spam-memory` (action `spam`) is the ninth registered rule. Where every rule above judges the
message in front of it, this one judges it against what a person already called spam: when a
user reports a conversation as spam by hand, the inbox keeps a fingerprint of each inbound
message it carried, and a later delivery replaying that template asks for spam. `src/inbox/spam-memory.ts`
owns the table and the match; delivery does the lookup through the store before the rules run
(only for a judged copy, and only while the rule is not `off`), passing the matched sample into
the filter context the way the volume meters arrive.

A sample (`inbox_spam_samples`, project 0049 / instance 0017) is a fingerprint, never a copy of
the mail: the sender address normalized as the store keeps `From` addresses, its domain beside
it in ASCII (punycode) form, the subject under the threading normalization (reply prefixes such
as `Re:`/`Odp:` stripped, whitespace folded, lowercased — the same `normalizedSubject` thread
subjects use), and the body hash: SHA-256 of the message text after trimming, collapsing every
run of whitespace to one space and lowercasing, in that order, cut to its first 8192 characters
before hashing so a long body fingerprints by its opening template. An empty normalized text
hashes empty and is no evidence at all. The text hashed is the stored text body: quoted history
inside it is part of the fingerprint, an HTML-only message with no text part hashes empty and
can match only by subject, and past the cap the tail is unseen — two templates sharing their
first 8192 normalized characters hash alike. One row per distinct `(address, subject, body_hash)`;
reporting the same template again keeps the first row, hit count and age intact. There is no
message foreign key: purging or deleting the reported conversation keeps the learned template
until someone forgets it.

Samples are written in exactly one place — the manual move to spam, inside the same transaction
as the move: the legacy store's `patch` (legacy project and instance-project mounts) and the
scoped writes' `patch` (shared mounts), each recording one sample per inbound, non-draft message
the patch moves out of a non-spam folder. Everything else that files mail in spam records
nothing: an SES verdict refusal, an enforced rule hit (this rule's own filing included), a mute's
archive filing, and a patch onto a thread or message already in spam, which is no new report.
The sender-wide moves go through the same patch, so "Report spam from this sender" (#404) and a
block's retroactive spam pass (#398) teach from the inbound messages they move; a retroactive
`trash` or `delete` target teaches nothing. Outbound copies and drafts in a reported thread are
never sampled.

The match, against the samples at the delivery's sender domain, is deliberately two-tiered:

| Evidence | Same sender address | Same domain, another address |
|---|---|---|
| Normalized subject equal (and non-empty) | fires | fires only when the normalized subject is at least 12 characters — below that it is a greeting ("Hello"), not a template |
| Body hash equal (both non-empty) | fires | fires |

A short subject from another address at the domain, with a different body, passes; the same
short subject from the reported address itself fires, because there the address is the evidence.
When several samples match, one delivery counts one hit on one sample — the exact-address match
first, then a body match, then the oldest — incrementing its `hits` and `last_hit_at` in the
transaction that stores the copy, like the volume counters, so a duplicate counts nothing. The
guards are the other content rules' (`judgedMessage`): the sender must be
outside the `trusted` tier in this mailbox (`seen` is judged like `unknown`), the message must
be no reply by `In-Reply-To`/`References` in an existing non-spam thread (the subject fallback
never counts), and the rule abstains with no hit exactly as those rules do when the SES verdicts
already file the message in spam (`spam()` over the verdicts). Imports, repairs and outbound
copies are never judged (the delivery hook above). In shadow (the default, since the setting
does not name the rule) a hit is recorded and counted on the sample and nothing moves; in
enforce the copy files in spam with the engine's usual semantics — its own isolated thread, the
separate `verdict:` dedupe identity, no push — and still records no new sample. Hits use the
existing `inbox_filter_hits`.

Managing samples is a thread-level sender decision, like the manual trust mark (#400) beside
which it sits: `GET /spam-samples` (`inbox:get`, newest first, at most 500) lists them and
`DELETE /spam-samples/:id` (`inbox:send`, 204; an unknown id is 404) forgets one. It takes
`inbox:send`, not `inbox:manage`: forgetting a sample un-teaches what reporting taught, a sender
decision like "Report spam" and **Always allow this sender**, while `inbox:manage` is reserved
for deleting mail, imports and mailbox administration. Deleting a sample stops later matches
against it and never un-files copies already delivered. Moving reported messages from spam back
to the inbox or the archive ("Not spam") forgets the samples with exactly their fingerprints, in
the same transaction: a report taken back must not keep catching the sender's next message.
`inbox_spam_sample_reports` names who stands by a sample, the owner or a project. A project takes
back only its own report and the sample goes with the last one, so no project can lift another's
teaching; the owner's "Not spam" takes back all of them. A move from spam to trash keeps them.

In shared mode the memory is one instance-wide table and **delivery matching against it is
instance-wide by deliberate design** — a template reported in any project files spam in every
mailbox — but **listing and forgetting are the instance owner's alone**: like sender-blocks
(#399) they are served only on the owner mount with the instance session (the delete with the
current `revision` query, as every shared mutation), and both project mounts answer 404 for
the routes, so no project can read the whole table or lift another project's teaching. There
is no per-project subset of the list to serve instead. In legacy mode each project's samples
live in its own database and its project and instance-project mounts list and forget them;
there is no shared handle between the instance and a project database to widen that. The
instance Settings page's Inbox tab lists and forgets the shared samples (**Reported spam
samples**, with each sample's match count and last match); a legacy project's samples are
listed through its inbox API, there being no project settings page for them.

#### Retroactive sweep of existing conversations (#405)

The rules above judge new mail only. A retro-sweep judges what is already stored — the
imported backlog included — in two explicit steps, on every mount the thread patch serves
(legacy project and instance-project; shared project, instance-project and owner):
`POST …/retro-sweep/preview` (`inbox:get`) judges and moves nothing, and
`POST …/retro-sweep/apply` (`inbox:send`, like `PATCH /threads`) moves only what still
matches when it runs. There is no stored preview run: preview and apply count the same
enumeration, and apply re-judges every named conversation at execution time, so a sender
trusted since the preview, a conversation that gained a draft, drained out of the scope, or
otherwise stopped matching is `skipped`, never moved on the preview's word. In shared mode
both steps take the current `revision` query like every other mutation there. Preview
refuses while a restore hold is on (503), in both modes — a held inbox never answers a
judgement that could be acted on elsewhere.

Preview takes `{rules?}` — absent selects every evaluable rule below — and answers
`{hits, skipped_rules}`. A hit is one conversation: `thread_uuid`, the matching
`message_uuids` oldest first, and the oldest matching message's `sender`, `subject` and
`message_at`, plus `rule_ids`, every selected rule that fired on any of them, in registry
order; hits are newest first. Candidates are inbound, non-draft messages in `inbox` or
`archive` in the mount's current visibility (mailbox, project or owner), in conversations
with no draft anywhere in them — a draft protects its conversation from the sweep in both
steps. Apply takes `{threads, rules?}` (at most 10,000 thread uuids, moved in batches of
200) and answers `{moved, skipped, skipped_mixed}` in conversations. Both steps judge
through the same engine as delivery (`src/inbox/retro-sweep.ts` builds the `FilterContext`
from stored fields; no rule changes, no re-parse, no files read, no network), and the
delivery mode in `inbox.filter.rules` does not gate the sweep — naming a rule here is the
operator's explicit decision for history, shadow or not. The move itself goes through the
stores' own patch paths, so it shares their semantics entirely: refs are dropped and
re-registered as a manual report's are, the moved inbound messages teach spam samples
(#403), and one conversation still comes back alone with **Not spam**.

Which rules can judge stored mail, and how far each signal reaches on it:

| Rule | On stored mail |
|---|---|
| `unknown-unverified` | Full: the stored verdicts in `auth_json`, the sender's tier in the mailbox now (#400), and whether its references name a thread in `inbox_refs` now (#408). Delivery's `live` is not guessed back from the verdicts: the store writes `live: true` into `auth_json` whenever verdicts were supplied on the live path (even an empty verdicts object, which stores as `{}` plus the marker — an unchecked sender there counts, exactly as it did at delivery), repairs carry the marker the copy was stored with, and only copies stored before the marker existed fall back to inferring it from non-empty stored verdicts |
| `dmarc-fail-unknown` | Full: stored DMARC verdict, tier now, refs now |
| `spf-dkim-both-fail` | Full: stored SPF and DKIM verdicts, tier now, refs now |
| `brand-impersonation` | Full: stored display name, `From` address and subject against the brands setting as it stands now, and the stored DMARC verdict |
| `homoglyph-subject` | Partial: judged on the stored subject, after `plain()` stripped control and bidi characters at parse time. The mixed-script word and the lookalike-forms signals survive intact; the invisible-character signal is largely lost for history (only the characters `plain()` keeps can still fire it) |
| `dangerous-attachment` | Partial: the extension signal in full, from stored attachment metadata (filename, content type). The HTML/SVG external-link scan is not run in v1 — it needs the attachment bytes, and the sweep reads no files |
| `spam-memory` | Full: stored sender, subject and text against the samples — but peeked, never counted: a sweep match does not spend a hit on the sample, in preview or in apply (delivery's counted match is unchanged) |
| `volume-address`, `volume-domain` | Excluded in v1: they judge the current 24-hour sending rate, not history; stored mail says nothing about the window then, and recounting it would invent one |
| `bulk-archive` | Excluded in v1: `List-Unsubscribe` and `Precedence` are captured for the filter alone and never stored with the message; without re-parsing the raw source they cannot be judged |

Asking for an excluded rule is answered, not refused: preview lists it under `skipped_rules`
with its reason and runs the rest, apply ignores it. An id no registered rule has is 400 in
both steps. The text body is loaded only when `spam-memory` was asked for, and attachment
metadata only for `dangerous-attachment`; tier and reference lookups are cached per sweep.

Mixed conversations split by mode, as their folders do. In shared mode folders are per
message, so apply moves only the still-matching visible messages (the scoped patch's
explicit-messages path) and the legitimate rest of the conversation stays in its folder;
`skipped_mixed` is 0. In legacy mode the folder is the conversation's, so a conversation
where only some inbound messages match is skipped whole and counted `skipped_mixed` —
without collateral damage to the legitimate mail in it — while outbound copies never make
a conversation mixed on their own. The instance Settings page's Inbox tab carries the
panel (**Retroactive spam sweep**: rule choices with the excluded ones shown unavailable,
Preview, the hits table with per-hit selection, and Apply for the selected or all, with the
counts answered afterwards and the preview refreshed); it drives the owner mount, so a
legacy project's inbox is swept through its own API instead, with the same two steps.

#### Sender blocks (#399) and mutes (#402)

`src/intake/blocks.ts` owns `inbox_sender_blocks` and `inbox_sender_block_hits` (instance
migrations 0013 and 0014; the project schema is unchanged). A rule is one normalized value — a full
address, or a domain that matches that exact domain only, never a subdomain — at instance,
project (slug) or mailbox (uuid) scope, with an action, the uuid of the message it was created
from, an optional expiry, and `created_at`. The action is `block` (#399, the default, and what
every pre-0014 row holds) or `mute` (#402, instance migration 0014). A block and a mute for the
same sender at the same scope are separate rows and coexist. Intake checks rules per mailbox copy
after routing and parsing the sender, **before** `deliver()`: a dropped copy never reaches the
rule engine above, a thread, a file or a push, and its S3 original is removed at once; a muted
copy is delivered with the delivery marked muted, so its mailbox store files it in `archive`
(searchable like any delivered mail) and holds its push, per copy. A muted copy never joins an
inbox-folder thread: threading skips inbox threads in both the reference matches and the `Re:`
subject fallback (they are not merged in either), so muting from an existing conversation leaves
that conversation in the inbox with its folder and unread count untouched, while muted replies
thread among themselves in a separate archive thread. A sender is one value to the rules, the
volume windows and the spam samples however the address is spelled (`senderIdentity` in
`src/inbox/mime.ts`): the domain is ASCII without a trailing dot and follows the last `@`, and
quotes the local part does not need are dropped. Matching tries the signed
notice's envelope MAIL FROM (`envelope_from`, #397) first, then the normalized header `From`; a
sweep row has an empty envelope and matches on `From` only, so the same header under a different
envelope is matched only when one of the two actually equals the rule value. Evaluation is per
copy: a blocked copy is omitted and a muted copy archived, while the copies to other mailboxes,
projects or scopes are delivered normally; when every copy is blocked the intake row is discarded
through the existing finished path, which deletes the S3 original at once whatever
`inbox.s3_keep_days` says. The row is finished that way only when every recipient was covered: a
recipient no mailbox takes still goes to Unrouted, unless the block holds for the whole instance
and so for that recipient as well (also when no recipient has a mailbox). A swept message names only
its visible recipients, so a narrower block keeps its original for `inbox.s3_keep_days` like
delivered mail, and a late signed notice can still deliver to one the sweep could not see. Already delivered copies are never rechecked by intake (a
block's retroactive pass over existing conversations, #398 below, is the one exception, and only
when the create asks for it). A repair from S3 restores such a copy as it was, and checks the
blocks only for a mailbox that never had one, so repairing cannot bring back what a block dropped.

This intake block is the only sender-rejection path. Rejecting before S3 with an SES Lambda (`RequestResponse`, `STOP_RULE_SET` or a `SendBounce` DSN) is deliberately not built ([D220](09-decisions.md#d220-no-ses-lambda-bounce-before-s3-413-2026-12-31), #413): the receipt rule cannot condition on the sender, and a DSN to a forged envelope sender would be backscatter. A sender blocked here has already been accepted by SES (`250`) and receives no DSN.

Precedence for one copy, strongest first: a block (drop) beats a mute wherever each matched; a
virus `FAIL` then files spam with downloads refused, ahead of a mute; a mute then files archive
without push ahead of an SES spam verdict (including a DMARC quarantine/reject rejection) and
ahead of an enforced filter action (#401), whose hits are still recorded on the message as
metadata; everything else follows the verdicts and the filter engine as above. Each matched copy
— dropped or muted — writes one journal row in the same `inbox_sender_block_hits` table (date, the
rule's kind/value/action/scope snapshot, `ses_id`, and whether the envelope or the header
matched) — one per message, mailbox and rule, so an intake retry after a crash adds none; no
second journal exists for mutes. The journal is metadata only, kept 90 days and
pruned in the intake `maintain` loop like done rows, and survives removing the rule. Migration
0014's rebuild copies with explicit pre-0014 column lists and a literal `block` action, which is
exact on the real 13 → 14 upgrade; on the artificial rerun after upgrade tests rewind
`user_version` it stays runnable but copies every rule as `block` — a mute becomes a block (an
escalation: mail that would only have been muted is dropped) and a mute coexisting with a block
for one sender and scope is dropped by the wider unique key. No production upgrade runs 0014
twice. Re-posting an
expired rule reactivates it with the new expiry (or none). Deleting a project deletes its rules, as
its slug can be given to another one. Rules belong to the instance in
either Inbox mode, so the offline cutover keeps them and does not take them for a sign that the
instance was already migrated. The
owner manages rules at `GET|POST /api/instance/inbox/sender-blocks` (the list pages by 100 with a
`before` cursor; create takes `{kind, value, action?, scope_kind?, scope_id?, source_message?,
expires_at?, retroactive?}`, `action` defaulting to `block` and, for a block, `retroactive`
`spam`, `trash` or `delete` running the pass below with its counts answered as
`retroactive_result`, or `null` when no target was asked) and `DELETE …/sender-blocks/:id` (instance session
only, like unrouted/waiting; no project mount, so another project neither sees nor removes them;
deleting a mute row is unmuting), and in the app through the **Sender** menu of a conversation and **Settings > Inbox > Blocked senders**, which badges each row's action and
counts dropped or muted hits by it. These instance routes stay outside the project OpenAPI
document and MCP, exactly like the other instance inbox routes: they require the instance
session, which API credentials never satisfy, so no agent tool can list or lift a rule.

#### Retroactive application of a block (#398)

A block (never a mute: a target with `action: "mute"` is 400) may carry `retroactive` — `spam`,
`trash` or `delete` — and the create then also applies it to existing conversations. Absent or
`none` is the pre-#398 behaviour: history stays untouched. The app's **Block sender…** dialog
preselects Spam among Move to Spam / Move to Trash / Delete forever / Leave in place, and shows
the answer's counts in a notice afterwards. No schema change: the pass reuses the tables above
and each store's own move paths.

A conversation matches when it is in `inbox` or `archive` and has an inbound, non-draft message
whose stored header `From` matches the rule's address, or its exact domain — compared in the
ASCII form rules are normalized to, the same match intake makes. Stored mail has no envelope
MAIL FROM (the intake row is cleared when it finishes), so a sender matched at intake by
envelope alone has no matchable history; that is a deliberate limit, stated here rather than
guessed at. Scope is the rule's: instance is every mailbox (in shared mode, the owner's view),
project is that project's visible copies only, mailbox is that one mailbox. A conversation
outside the scope is never touched.

The pass uses the existing thread patch (`InboxStore.patch` in legacy mode, explicit-messages
`ScopedInboxWrites.patch` in shared mode, each in batches of 200). A conversation where nobody
else wrote to us moves whole, our own replies included; in shared mode that is the messages
visible in the scope, leaving messages already in spam or trash isolated where they are. In a
**mixed** conversation — somebody else wrote in it too — the other person's mail must not be
hidden or deleted over this sender: in shared mode, where each message has its own folder, only
the sender's messages move or are deleted; in legacy mode, where the folder belongs to the whole
conversation, it stays in place and counts as `skipped`. Moving to
spam removes the conversation's refs in the usual way, and
one conversation still comes back alone with **Not spam** (or Move to inbox from trash), which
re-registers its ids and returns it as today. `delete` first parks the conversation in trash
through the same patch, then deletes it through the same delete path (files unlinked after
the transaction commits, deletion digests recorded). A conversation with a draft in it, or
with a message still being sent, is left where it is and counted `skipped` — the draft
protection the purge has, kept — while for `spam` and `trash` a drafted conversation moves
with its draft in it: the draft stays listed under Drafts, and sending it brings the
conversation to the archive as today.

The rule is stored first, so later mail is already refused while existing conversations move;
a failure part-way leaves the batches already done moved, and posting the same rule again with
the target (the #399 reactivation path) runs the pass over what remains — moved or deleted
conversations are no longer candidates, so the pass is idempotent. The create answers
`retroactive_result: {moved, deleted, skipped}` in conversations (`null` when no target was
asked; `deleted` counts only the delete target, `moved` only spam/trash), which the app shows
after blocking.

#### Report spam from this sender (#404)

**Report spam from this sender…** and **Report spam from this domain…** in the **Sender** menu move the sender's existing conversations without creating any rule: later
mail from the sender still arrives. The mount the app calls is the scope — a project's copies
on a project mount, every visible copy on the shared owner mount — narrowed to one mailbox when
the view's mailbox filter is present (`mailbox` in the body). `POST …/threads/report-spam-sender`
takes `{kind, value, mailbox?, preview?}` on the same mounts `PATCH /threads` serves (legacy
project and instance-project, shared project, instance-project and owner), needs `inbox:send`
like the patch, and answers `{moved, skipped}` in conversations. With `preview: true` it moves
nothing and answers `{threads}`, the count the confirmation dialog shows before the action.

Matching is the retroactive pass's, minus the rule and the target choice: a conversation in
`inbox` or `archive` with an inbound, non-draft message whose stored header `From` equals the
address, or — for the domain variant — sits at that exact domain, never a subdomain (the ASCII
form `senderMatch` in `src/intake/blocks.ts` normalizes to). The listing `identity`/`address`/
`domain` filters are a different match (recorded deliveries), which is why the preview is this
count and not a listing. The move goes through the store's own patch in batches of 200 uuids,
exactly as above, mixed conversations included: shared mode moves only the sender's messages out
of one, legacy mode leaves it alone and the preview does not count it. One
conversation still comes back alone with **Not spam**. A conversation with a draft moves with
its draft in it, as a patch moves it — the draft stays listed under Drafts and sending it
brings the conversation to the archive — and a conversation changed under the action is left
and counted `skipped`. No sender rule is stored. The move goes through the same patch a manual
report takes, so the inbound messages it moves leave spam samples behind (#403, above): that
memory is the move's only residue, and **Not spam** or forgetting a sample undoes it.

#### Sender trust tiers (#400)

A contact row alone says only that a sender is known to this mailbox — spammers included — so
since 0047 (instance 0015) each `(mailbox_id, address)` row also carries why it is trusted:
`trusted_manual`, set by the user, and `trusted_derived`, earned from history. The tier is
`trusted` when either flag is set, `seen` when a row carries neither, and `unknown` when there
is no row. Tiers are per mailbox: trust earned in one mailbox says nothing about another.

Derived trust is written where the earning event happens, never by a sweep: when a send settles
to `sent` or `bounced`, its recipients earn it (except recipients the mail server refused one
by one, who stay merely seen — claiming a send at `beginSend` still only tracks them, as
before, and a failed or still-`unknown` send earns nothing until a later notice settles it
sent); an outbound copy stored by `receive` (an imported Sent folder) trusts its recipients,
and an inbound import that arrives starred trusts its sender; starring a conversation trusts
every inbound sender in it (the legacy patch's thread senders, the scoped patch's visible ones).
Answering in a thread is an outbound send to that sender, so it earns trust the same way.
Removing a star trusts nobody new and revokes nothing already earned — history stays history.
The manual mark is the user's alone: `POST …/contacts/trust` with `inbox:send`, like the other
thread-level sender decisions beside it (`PATCH /threads`, report-spam-from-sender), sets or
clears only that flag, so clearing it returns a sender without history to `seen` and leaves one
with history `trusted`, derived flag intact. `GET …/contacts/trust?mailbox=&address=` (with
`inbox:get`) answers `{address, tier, manual, derived}` on the same mounts the report-spam
action serves; in shared mode a project reaches only addresses that appear — as sender or
recipient — in a message visible to it in that mailbox, because one mailbox can serve several
projects and mailbox reach alone would let one project read or mark tiers earned from mail
only another can see: outside that visible reach both answers are 404 (the tier lookup itself
answers `unknown` there, never another project's tier), and the owner's mount sees every
mailbox and address. The app's
**Always allow this sender** item in the conversation's **Sender** menu toggles the manual mark and
reads its current state; its note when the mark comes off but history keeps the sender trusted
says so. Nothing here moves mail: the tiers are the lookup later content rules read, through
`senderTier`/`senderTrust` in `src/inbox/search.ts`, `InboxStore.senderTier` on the legacy
store and `ScopedInboxReads.senderTier` in shared mode (scope-checked as above).
Delivery reads the tier through the store's `senderTier` for the mailbox the copy lands in: its
consumers are the `unknown-unverified` rule (#408, above), the two auth-failure rules (#410,
above), the brand-impersonation rule (#406, above), the homoglyph-subject rule (#411, above),
the dangerous-attachment rule (#407, above), the volume rules (#412, above), the spam-memory
rule (#403, above) and the bulk rule
(#409, above), all starting in shadow, so this change alone still moved no mail.

Migration 0047/0015 rebuilds `inbox_contacts` with the flags at 0 — every existing contact
becomes `seen`, names and times preserved — then backfills derived trust from stored outbound
history: recipients (To, Cc, Bcc) of `sent` or `bounced` outbound messages, creating the
contact row where none exists, and the senders of conversations starred before the upgrade. It is
one grouped pass over the sent mail (50,000 messages in about 1.6 s,
[measurements](../perf/inbox-filters.md)). Its boundaries are deliberate. Drafts, `sending`, `unknown` and
`failed` sends never went out, so they earn nothing. A recipient the mail server refused on
that message (`refused_json`) earns nothing from it either, exactly as `settle()` treats it
live; accepted on another message, they earn trust from that one. Recipients are matched lowercased and
trimmed against the lowercased contact address the store keeps; an address kept only in a
different stored form — a non-ASCII domain as typed beside its ASCII contact form — keeps just
its `seen` tier. On the artificial rerun after upgrade tests rewind `user_version` the rebuild
copies both flags as 0 and the backfill re-earns the derived ones, but a manual mark would be
lost, as with 0014's mutes; no production upgrade runs it twice. Autocomplete is unchanged:
legacy `GET /contacts` still answers every contact row, seen and trusted alike. Shared
`GET /contacts` derives its people from visible messages, which covers seen senders and
history-trusted recipients and senders, so it keeps suggesting them too; the one case it never
listed is a manual-only address with no mail at all, which legacy contacts does list once
marked.

### As built (B192b)

The instance Settings page has an Inbox tab. Save the settings before using **Check connection**. The check works before receiving is enabled. It lists the dedicated prefix and requests one byte from a sample object if available. An empty listing leaves read access untested. The check cannot verify SNS, delete access or lifecycle rules. Concurrent checks share a result until the Inbox settings change. A change cancels the check and asks the operator to try again. The application allows 30 seconds for an S3 operation and reserves one listing slot for the instance until Bun's native request settles, even after a timeout. Set a dedicated prefix ending in `/` (default `inbound/`). A leading slash, backslashes and dot segments are refused on save, check and receipt. An empty prefix is preserved while receiving is off. Both enabling intake and checking the connection require a valid prefix. The inbox needs explicit S3 credentials, separate from the sending account. The secret stays masked.

**Check connection** also shows how far the last successful background scan got. The cutoff applies to original objects written to S3 under the configured prefix. It is the start of that scan minus 70 minutes, rounded down to a UTC minute. SES may have accepted the mail earlier. Only a complete listing of every page advances it. The time is in memory and clears on restart or a change to the bucket, prefix or receiving switch. A connection check alone never advances it. The outstanding count covers work outside Undelivered mail, including fresh deliveries, queued repairs and pending cleanup. A retained original with a failed repair appears in Late mail and counts there, even when only a newly discovered Cc still needs a copy. A scan finds originals. It cannot certify delivery.

The inbound route shares the provider request budget, SNS verifier and confirmation client with the bounce route. Only a signed `Received` notification with an S3 action, matching bucket and prefix and an object name matching the SES id can add mail. The receipt rule’s `receipt.recipients` gives the envelope. Receiving accepts all envelope recipients in a valid notice within the SNS body limit. Repeated notices are idempotent. A signed receipt replaces all sweep recipients and verdicts for future delivery, including the SES trace, and stores `mail.source` as the row's `envelope_from` (instance migration 0011). This applies even when the object is missing or deletion is retrying. Completed and explicitly discarded items stay closed. When disabled, the inbound, waiting and unrouted routes return 404 and the background jobs do no work. A restore hold returns 503 and prevents both background jobs and the connection check.

Leave **Message encryption** off in the SES rule. Use the bucket's server-side encryption. [SES encrypts the message before upload](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-s3.html) when that option is on. A KMS key ARN in the action or S3 encryption client metadata blocks delivery and deletion. The first line must start with an RFC 5322 field name and a colon. An object without a valid first header stays in S3 pending explicit discard. A message with headers that fails MIME parsing still gets a stored raw copy.

Intake processes one message at a time, including manual retries. It compares international domains in ASCII form. Intake records the attempt and a two-minute lease before reading or parsing. On restart an unfinished lease triggers an attention line and backoff so other messages can go first. A project restore hold leaves that recipient pending while the others receive their copies. Each successful project delivery records the remaining addresses, served addresses and mailbox UUIDs already served in `recipients_json` and queues any push in one instance transaction. Intake groups addresses by mailbox for both SNS and the sweep. It delivers once per mailbox, commits all addresses for that copy together and yields between mailboxes. A late receipt cannot route a served address again after an alias changes owners. With the default settings the last delivery commits `delivered` before the S3 delete. Discard commits that same cleanup state. Each attempt checks the recorded copies again before deletion. A failed operation backs off from one minute to an hour. A failed delete produces an attention line immediately. Restarting after releasing a hold or changing Inbox settings makes waiting work due again. Only an explicit S3 `NoSuchKey` before delivery marks mail missing. A different bucket or prefix never redirects a pending read or delete. Restore the original settings to resume that work.

The summary counts pending mail as waiting after ten minutes or a failed attempt, including a project hold. Missing, encrypted and headerless objects also count. The waiting list gives an SES id, reason and the known recipients still awaiting delivery. Dismissing an item stops retries and clears the warning. To recover an object without a valid first header, upload a corrected copy under a new name in the same prefix. The sweep picks it up after 70 minutes. Only an explicit discard of a headerless object requests deletion from S3 here. Use the waiting row’s `dismiss_label` for the button, **Delete original from S3** for this case and **Dismiss** otherwise. All other dismissals retain a deduplication record to keep the sweep from reviving them. Unrouted mail has its own count and list. Startup and address changes recheck it behind live mail. When remaining addresses are known and still unmatched, no S3 read is needed.

The sweep runs on startup, after inbox configuration changes and every five minutes. It follows S3 continuation tokens, skips the setup object and leaves the first 70 minutes to SNS. Only the leading SES trace supplies the envelope and verdicts. The isolated MIME parser reads all top-level To and Cc recipients within the 40 MiB source limit, independently of the display limits of 250 entries and 256 KiB of headers. For routing, it scans the unfolded To and Cc fields independently of the display parser. It skips nested comments, keeps quoted words and domain literals together and recovers addresses after an unclosed angle bracket. A bare local address in unquoted display text can also receive a copy. A parser failure, timeout or resource limit keeps the object in S3 and shows it as waiting for retry. Unmatched envelope recipients wait for an address change, an explicit retry or discard. When a sweep finds no local recipient or envelope address, a retry checks the visible addresses again. Each fixed notice refusal reason is logged at most once an hour across the instance. Changing Inbox settings resets the limit. The instance logs name SES ids for unrouted or missing mail and five failed attempts. A daily reminder counts messages still waiting after seven days and names the first three SES ids. Completed deliveries keep their deduplication keys for 90 days.

#### Known limits and recovery backlog

- A signed notice can arrive too late to stop an S3 delete already in flight. If a retained object disappears during that race, the newly pending recipient generates a missing-object warning. Once deletion is complete, a late notice cannot recover a missed Bcc copy.
- The server dates ownership changes with its own clock. If it runs behind SES, a change after receipt can appear to predate both receipt and discovery. Keep the clock synchronized.
- Without a signed notice the sweep knows only when the original was written to S3. If SES delayed the write and an address moved after receipt but before the write, the sweep can deliver to the new owner without review. A later notice cannot undo an existing delivery.
- When the notice never arrives and the SES trace names only one recipient, stray quotes in To or Cc can hide another recipient or make a display name look like an address.
- Unrouted mail waits for a gap when live mail is continuously due.
- If every address in a mailbox group moves or is removed between the project commit and replay of the missing instance record, the old owner's copy stays stored and unread but its notification is never sent. A manual approval can give the new owner a second copy.

### As built (B192i, D211)

For the first few weeks set **Days to keep delivered mail in S3** to 30. Then set it to 0. **Even Delete forever leaves the original in S3 until the keep period ends.** Set bucket lifecycle to 60 days for 30 days of retention. Lifecycle starts at object creation and can expire mail during an outage. Check connection cannot read the lifecycle rule. Verify it separately.

The final project delivery and its push record leave the intake row in `kept` with its envelope, served addresses, copy UUIDs, verdicts and source digest. The instance summary and Projects page count these originals separately. The sweep skips known keys. A signed receipt arriving after a sweep can still add a missed Bcc recipient before deletion is claimed. Even when it adds nobody, the signed envelope and verdicts replace the sweep evidence without extending retention. Restoring an instance database from before receipt loses the signed envelope. The sweep processes originals without rows again. In each mailbox it accepts either replay key for the same raw SHA-256, including a signed rejection whose policy the sweep cannot see. A separate signed delivery still follows section 3.

Intake checks ownership for every outstanding recipient, including signed notices, retries, repair and replay after a crash. Discovery is the first time the instance recorded the object. For a signed notice this is the original row's `created_at`, including existing rows with `sweptAt: null`. A later signed receipt preserves the sweep's discovery time. [SES reports receipt in `mail.timestamp` and the action time in `receipt.timestamp`](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-notifications-contents.html). Intake uses the earliest valid signed time and keeps an earlier S3 modification time if already recorded. A repeated notice leaves that history intact. An earlier signed time affects the ten-minute waiting threshold, the seven-day reminder, unrouted ordering and new mailbox copies. Existing copies keep their dates. Retention uses the final delivery commit, and the sweep ages objects by their S3 modification time. Each project records the address digest, current assignment time and last release time. Reassignment preserves the release time. These records survive mailbox deletion. On project removal the instance keeps the digests. Editing a display name leaves ownership unchanged.

If `mail.timestamp` is missing, invalid or later than the signed SNS publication time, intake keeps the signed envelope and marks the receipt time unknown. An action or S3 time alone cannot establish arrival. The operator still sees a date based on publication or an earlier valid action or recorded S3 write. Intake checks the full release history of each outstanding recipient, even after a restart or sweep. A previous owner requires review. A first assignment or continuous ownership through the same project's catch-all still delivers automatically. When arrival is unknown, even an address that never changed hands can wait for review if another project added and later removed a catch-all on its domain. Existing rows without the flag keep their previous time rules.

If an address changed hands or lost its owner since receipt, it waits for review even while unassigned. Without a signed notice, receipt is the time of the S3 write ([Known limits](#known-limits-and-recovery-backlog)). This includes Bcc recipients known from the envelope, visible recipients, tagged bases and applicable catch-alls. Intake also holds an address first assigned between receipt and discovery. First assignment after discovery still delivers automatically if nobody owned the address since receipt. A project that already took the address through its continuous catch-all can add that exact address without a hold. Moving an alias between mailboxes in one project still needs review. The recorded release and assignment are indistinguishable from removing and recreating an address. Other recipients can receive their copies independently.

Both lists under Undelivered mail show the ownership warning, including Late mail while S3 or another delivery is failing. **Try again** approves the current mailbox for that attempt. An unassigned address, another move during the read or a failed delivery still requires review. Discarding an unrouted message abandons outstanding recipients. Dismissing late mail stops retries and leaves the original in S3 unless explicitly deleting a headerless object.

Even if a signed receipt leaves no addresses to deliver, intake commits the finished row before cleanup. In both `delivered` and `kept`, `updated_at` is the time of the final delivery commit. Immediately before deletion, intake checks the committed state, the current keep period and the wanted copies. This includes retries at zero days and after a project restore. A shorter period releases older originals, including all of them at 0. Repair and failed deletes leave this time unchanged. The usual deletion backoff applies. Successful cleanup clears recipients, copy identifiers, digest and verdicts. Discard bypasses the keep period for an unrouted message. It drops only the outstanding recipients the operator discarded. Before deleting the original, intake still checks the other copies and retries any missing copy or failed repair. The project checks that the message has its raw file before intake marks the recipient served and again before S3 deletion. This also applies when a restored project has a replay key that the restored instance has never seen. The project streams the compressed file and compares its SHA-256 with the digest saved at write time. It can reuse a match within one intake attempt while the device, inode, size and change time remain the same. Intake rechecks the committed row and copies after asynchronous reads. A missing or damaged file on a matching message triggers repair in place. If only a different original with the same message identity could supply the missing file, intake keeps the object for recovery.

An instance operator can choose **Repair mail from S3** beside the retention period in instance Settings → Inbox. It uses the saved settings and distinguishes newly queued messages from those already waiting. The page shows the start time in the browser’s local time and checks progress every two seconds while work remains. It keeps the last counts during a connection failure and retries the progress check. The finished result survives a reload. Logs identify affected originals by SES message id. Each original counts once. An unresolved recipient or failed copy makes that message a failure, even if other copies succeeded. Otherwise any repaired or newly delivered copy counts as a success. The remaining originals count as skipped. The instance records each result when the repair ends so immediate S3 cleanup cannot erase it. A new bulk request replaces the report. Single requests leave it in place. Entries expire with their intake rows. The [instance API](07-api-and-ui.md) also supports requesting just one original. The request returns immediately. The intake row holds the request and its eventual result. The normal loop processes one object at a time, gives new deliveries priority and resumes interrupted work on restart. The kept list reports the result per SES id, including reasons for failures and skips. If ownership also puts a recipient on hold, the unrouted list shows the failed repair beside the ownership warning, with the affected projects for recorded copies. The instance log also names failed repairs.

Repair checks the source digest and finds the copy in the original mailbox even if a signed verdict has since changed. A second object with the same message identity and different bytes is skipped. A parser failure still permits raw file recovery and preserves previously readable bodies and attachments. The project commits replacement source, bodies, headers, search text and attachments together after new files are durable, then removes obsolete files. A concurrent backup can retry its snapshot. The thread, replies, folder, read and star state survive. Delivery and repair share recipient grouping and recheck the envelope immediately before each project commit. A repair interrupted by a signed receipt restarts that object against the signed envelope. Only a sweep without a signed receipt can supply a previously missed local To or Cc copy. Already served addresses never follow a moved alias. Re-ingest sends no push and skips permanently deleted copies. A failed operation can be repeated.

Before reading S3 for a requested repair, intake records which copies need work and whether it still needs to read the sweep headers. It saves newly discovered recipients before attempting their first delivery. A successful mailbox commit with verified raw mail clears that copy’s work. A requested repair still has to restore the parsed body and attachments even when the original file is intact. This includes a recipient found during repair whose project has a copy but whose instance has no record of it. If that project is on hold, cleanup repeats the parse before deleting the original. A failed read or write leaves the work on the row even when no address is on hold. If a retry releases the held recipients and retention is on, the loop resumes the failed repair. The kept list reflects successful recovery even if S3 refuses deletion. A failed repair or recovery during cleanup appears in the waiting list and summary until it succeeds or the operator dismisses it. Late mail lists outstanding recipients and addresses whose copies still need repair. After releasing a project hold, choose **Try again** on the retained message to retry that repair immediately. Otherwise recovery runs at expiry. If the original is still kept, the kept list also shows the failure. Extending retention preserves the warning. Dismissing stops retries and leaves the original in S3. After a crash during discard, the row can be absent from every list for a minute while the first retry waits.

If S3 answers `NoSuchKey` during repair or recovery, intake stops trying to read that original. It checks the stored files for the known recipients, including permanently deleted copies as settled. For copies from this original it also checks that the extracted attachment files exist, so a missing attachment can still be repaired when the original returns. If all copies are accounted for, the row is done. Otherwise the waiting list names the missing original and the operator can dismiss the failure. If the operator restores the same original under its old key, an explicit repair of all mail or of the waiting id tries it again. Discarded and dismissed rows stay out of repair. Other read errors leave the original eligible for retry. An unreadable mailbox file appears in waiting with a reminder to check permissions and storage. If the stored copy came from different source bytes, for example an IMAP import, the operator must restore that file from backup.

All S3 deletes go through the same final check, including expiry at zero days and explicit discard. The sweep only queues work. Before deleting, intake retries unfinished repairs without a second request. A recipient without a copy goes through the same ownership check again. A change of owner holds the message for review. Already delivered copies are restored in their original mailboxes.

Both repair and expiry check each original mailbox. A deleted mailbox, a project removed from the registry or a remembered deletion needs no replacement. A temporarily unavailable project still blocks deletion. A missing copy without a deletion record, for example after restoring just one project, is delivered again without a push. Expiry reads S3 only when recovery is needed. A failed recovery keeps the original and retries with backoff.

A daily warning after seven days includes pending, unrouted, failed and overdue immediate deletes. Kept mail is excluded. Failed cleanup of expired originals has its own daily reminder. If a listing fails, the instance records the start of the outage across restarts. After seven days without a complete listing it warns daily that unseen originals may expire. A successful listing clears that warning. The instance cannot name keys it has never seen or detect mail delivered to another prefix that it can successfully list as empty.

#### Routing and backup restore limits

- The ownership check can only see history in the restored databases. If restoring a backup erased evidence of an ownership change, check the addresses before releasing the restore hold.
- A project snapshot from before a mailbox existed looks like a deleted mailbox. Recreating its address creates a new mailbox and does not restore the old copy.
- A project snapshot from before a permanent deletion loses that deletion record. Mail deleted after the backup can return from S3.
- If a restored `instance.db` predates the repair that first delivered to a Cc recipient and that recipient’s file is also lost, expiry can remove the S3 original without knowing about the copy. Run repair before expiry to rediscover the recipient.
- When all databases predate a message, the sweep cannot recover a recipient named only in the signed envelope.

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

A separate identity digest covers the normalized id, Date, From, Subject and each MIME leaf in order. Each leaf contributes its media type, full decoded filename, normalized Content-ID, disposition and SHA-256 digest of the transfer-decoded bytes. When in doubt, keep both messages. Text identity includes the declared charset, format and delsp in lowercase without quotes, distinguishing omitted values from explicit ones. Only text with no charset or with US-ASCII, UTF-8, ISO-8859-*, Windows-125*, KOI8-R/U, ISO-2022-JP/KR/CN, EUC-JP/KR/CN/TW, GB2312, GBK, GB18030, Big5 or Shift_JIS folds CRLF to LF. Other charsets keep every byte. For single-part binary bodies and text eligible for line-ending normalization, one final LF or CRLF is ignored to allow for a decoder-added newline. A body already ending in CRLF may still produce an extra copy. Stored bytes stay unchanged. The parser child reads PostalMime 4.2.1’s internal leaf buffers before charset conversion, flowed text unfolding, HTML rendering or display limits affect the values. If the tree is unavailable, only a raw replay matches. Re-encoding into another charset, tab folding in a long subject or changing line endings inside an attached forwarded message may produce an extra copy. Different transfer encodings and MIME boundaries can give the same identity. This finds repeats of a reused id even if the second copy has different transport headers. Mail with no id or only fallback headers uses the full source hash alone. Each recognized transport variant gets a replay key even when it matches an existing message. A second check in the write transaction resolves concurrent deliveries. The loser discards its own files.

### As built (B192c)

`In-Reply-To` and `References` go out as the parent message spelled them. A chain of more than 21 ids goes out as its first and latest 20; the draft keeps all of them. When an SES endpoint accepts a message, its reply names SES's own id, and the Message-ID recipients see is `<id@<region>.amazonses.com>`, or `<id@email.amazonses.com>` in us-east-1. Both the id and that Message-ID are stored with the message, so an answer to either joins the conversation. The region comes from the endpoint's host name (also for FIPS and VPC endpoints), and any other server keeps our Message-ID.

## 6. Sending 1:1 mail

- **Identity:** any of the project's inbox addresses. A reply defaults to the address the message was delivered to, without a `+tag`, or to the mailbox's own address for catch-all mail.
- **Flow:** the draft row becomes `sending` in a transaction, then the message goes out on the dispatcher's transactional class, then the outcome is stored: `sent`, `failed` (nothing was accepted: the user can send again) or `unknown` (it may have been accepted). `unknown` is **never retried by itself**; the thread says so and offers "Send again". A `sending` row found at start becomes `unknown`. A message that ends `failed` or `unknown` brings its conversation to the inbox as unread, as a bounce does: a new message starts in the archive, where nobody who has closed the app would see it. Only a change does that, so a repeated or late notice never brings back what was read or archived since. An `unknown` message confirmed later loses its label and stays where it is. Saving before sending means a crash cannot lose the record of a message that went out.
- **Idempotency:** a draft is sent once. A second request for the same draft gets the first one's state, also while it is `sending`. A refusal before sending (an address, the hold, a limit) leaves it a draft.
- **Partly refused:** when the server accepts some recipients and refuses others, the message is `sent` and names the refused ones in the thread. The first refusals bring the conversation to the inbox as unread too, and the lists say "Not sent to everyone" (`send_problem` is `refused`).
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
- **One pool per mail server** serves 1:1, campaign, sequence and transactional mail. When a message on a connection reaches its 60 s limit, only that connection closes. The other messages keep their own deadlines, including those still waiting for a connection ([D216](09-decisions.md#d216-a-message-ends-only-through-its-own-time-or-outcome-b193-2026-12-26), `test/inbox/shared-pool.test.ts`). A 1:1 message that gets no connection in its 60 s ends `failed` and is not tried again.

## 7. HTTP API

### Shared HTTP contract

The project host serves `/api/inbox` under project credentials and permissions. On the instance host the administrator session and CSRF protect both `/api/instance/inbox/projects/:slug` (same project restriction) and `/api/instance/inbox` (owner). Only the owner mount changes or deletes shared mailboxes. The owner can use `GET /api/instance/domain-mappings` before activation with `staged: true`. Only an activated generation accepts `PUT` with the numeric registry revision and a batch of `{domain, project_id}` changes. Use null to unmap. Holds and active handoff prevent publication.

Read `GET /scope` for the opaque access revision and mailbox counts, `GET /unread` for recent unread threads and `GET /messages/:uuid` for one visible message. Project mailbox data omits signatures and hides foreign identities. A hidden primary has blank address and display name. Thread lists, details and mutations accept `domain`, `address` and `owner_only=1` alongside folder, mailbox and search. The older `identity` filter requires a mailbox and excludes domain and address. A project cannot widen its scope with a filter. Thread summaries expose `projects`, `has_owner_only` and `draft_count`. Messages expose a nullable project and verified served addresses.

Pass `revision` from the same scope as a query parameter on each mutation. Successful calls return `X-Inbox-Revision`. Access changes require refreshing the view. Ordinary reads accept the revision guard too, except import job reads which take no query. For thread actions repeat the filters and include the page or detail `version` in the query, or supply explicit `messages` UUIDs alongside `uuids` in JSON. Missing targets reject the batch. Draft revision in JSON remains a separate number. Attachment writes also need `draft_revision` in the query. A stale guard returns 409.

The selected From and any reply or forward source constrain visibility. An unmapped sender requires owner access, an exact registered identity listed in `inbox.owner_senders`, address validation and confirmed SES capacity. A mapped identity uses its own project's policy. A missing sender may remain on an owner draft. Never resend automatically.

Project imports require independent proof for the IMAP account and each item, or the exact selected EML. The production composition supplies no proof provider. Project submissions therefore fail with 403 even with a current revision. Owner imports stay owner-only without proof. The project CLI uses the access revision from mailbox lookup or job history and cannot switch to owner scope. Shared MCP omits IMAP start and status. Legacy MCP retains both. Neither mode exposes correspondence or domain management through a project's MCP. Correspondence has [its own endpoint](#inbox-mcp-endpoint-d221).

### Legacy HTTP contract

One set of handlers (`src/inbox/api.ts`), mounted twice:

| Mount | For | Authentication |
|---|---|---|
| `/api/inbox/*` on the project's host | API users, project users, and MCP for the two import tools | the project's, with `inbox:get`, `inbox:send`, `inbox:manage` |
| `/api/instance/inbox/projects/:slug/*` on the instance host | the app | the instance session, with its CSRF token |

The instance hands the request to that project's handler; the handler only ever sees its own project's store. These calls count as the project's requests, so a project delete drains them like its own.

**Only the instance mount adds or changes the addresses that receive mail** (mailboxes, aliases, catch-alls), and it refuses one another project holds. Otherwise a token for project B could claim an address of project A and read its mail. On the project mount those calls are `403`; `inbox:manage` there covers names, signatures, deleting and import.
 JSON answers use the `{ "data": … }` envelope and existing error shape. Lists use a cursor (`before`), not page numbers. The shapes are `src/inbox/types.ts`; `src/openapi` documents them.

| Method and path | Does |
|---|---|
| `GET/POST /mailboxes`, `PUT/DELETE /mailboxes/:uuid` | mailboxes with aliases, signature, catch-all. A mailbox with mail is deleted only with `?delete_mail=true` |
| `GET /threads?mailbox=&identity=&view=inbox\|sent\|drafts\|starred\|archive\|spam\|trash&q=&before=&limit=` | thread list; `q` searches every folder but spam and trash unless `view` names one, with `from:`, `to:`, `subject:`, `has:attachment`, `is:unread`, `before:`, `after:` |
| `GET /threads/:uuid` | the thread and its messages, without bodies' HTML |
| `PATCH /threads` | `{ uuids, read?, seen?, starred?, folder? }`, up to 200 threads in one transaction. `seen` is for an automatic `read: true`: `[{ uuid, status, refused }]`, the messages the page showed, with the number of refused recipients. Only those that are still so are marked read; what came or changed since stays unread |
| `POST /threads/report-spam-sender` | `{ kind, value, mailbox?, preview? }` (#404): moves every visible inbox/archive conversation from the sender to spam in batches of 200, answered `{moved, skipped}`; with `preview: true` moves nothing and answers `{threads}`. `inbox:send`, like `PATCH /threads` |
| `POST /retro-sweep/preview` | `{ rules? }` (#405): judges stored inbox/archive mail against the named antispam rules (absent: every rule evaluable on stored mail) and answers `{hits, skipped_rules}` — per conversation the matching `message_uuids`, `sender`, `subject`, `message_at` and `rule_ids`. Moves and counts nothing. `volume-*` and `bulk-archive` come back in `skipped_rules` with the reason; an unknown rule id is 400. `inbox:get` |
| `POST /retro-sweep/apply` | `{ threads, rules? }` (#405): re-judges each named conversation now and moves the still-matching ones to spam in batches of 200, answered `{moved, skipped, skipped_mixed}`. Shared scope moves only the matching messages; legacy scope moves whole conversations and counts mixed ones `skipped_mixed`. `inbox:send`, like `PATCH /threads` |
| `DELETE /threads` | `{ uuids }`: forever, only from trash or spam |
| `GET /messages/:uuid/document?images=1` | the HTML document for the frame (section 9) |
| `GET /messages/:uuid/quote` | sanitized HTML for the composer |
| `GET /messages/:uuid/links` | `{hosts: [{host, count}], disguised: [{shown, host}]}`: where the links lead |
| `GET /messages/:uuid/raw`, `GET /attachments/:uuid` | downloads, streamed |
| `POST /drafts`, `GET/PUT/DELETE /drafts/:uuid` | `{ uuid?, mailbox, from, to, cc, bcc, subject, html, reply_to_message?, forward_message?, revision }`; a stale `revision` is `409`. The client may pick the `uuid`: a repeated `POST` returns the draft already made. `DELETE` takes the body of `send`, `{ revision, attachments }`: `409`, and nothing deleted, when either differs |
| `PUT/DELETE /drafts/:uuid/attachments/:uuid` | multipart field `file`, one file per request, under an id the client chooses. A forward copies the original's attachments |
| `POST /drafts/:uuid/send` | `{ revision, attachments }`: the revision and the attachment uuids on the writer's screen. `409`, and nothing sent, when either differs. `404` when it was deleted. Once the draft is no longer a draft, a repeated call answers the message's state, whatever the body says. `Message.sent_revision` is the revision that was submitted, null for drafts and received mail |
| `POST /messages/:uuid/resend` | section 6 |
| `GET /contacts?q=` | addresses from the mailbox's own mail, most recent first |
| `POST /import/eml` | [one selected original](../operations.md#import-one-eml-file), with `inbox:manage` |
| `POST /import/imap`, `GET /import/jobs`, `GET /import/jobs/:uuid`, `DELETE /import/jobs/:uuid` | section 10 |

What the app relies on, beyond the table (the comments in `types.ts` are the full contract):

- A repeated `POST /drafts` for a draft that was submitted is `404`, and so is one that replies to or forwards a message that is gone. The app asks which: a reply goes on as a new message and says so, and a forward isn't saved, since its files can't be copied.
- With a mailbox UUID, `identity` selects an exact address or an exact domain prefixed with `@`. It matches the stored `delivered_to` on inbound mail (including blind copies, with unregistered plus tags already stripped) and From on outbound mail. Imports use the identity recorded at import, which may be the primary when the envelope was unavailable. Unicode and ASCII spellings of the same domain match without rewriting imported From addresses. Plus tags in a stored sender remain part of the address. Sent matches only outbound messages. Drafts match their own From. Other lists ignore drafts for identity matching. The filter and search both apply to the conversation before pagination, so different messages may satisfy them. Each conversation appears once, except for the existing per-draft rows in Drafts.
- A draft's `Message.uuid` in its thread is the draft's own `uuid`.
- The server keeps one `<div data-quote="">` at the end of a draft, and bounded `colspan` and `rowspan` on table cells, also in what "Send again" copies. `GET /messages/:uuid/quote` strips `data-quote` and `data-signature` from the original, so nothing in it passes for either.
- Adding or removing an attachment leaves `revision` alone. That is why sending and deleting name the attachments too.
- The server may raise a draft's `revision` by itself, and by more than one. After a `409` the app reads the draft: text that is on the screen or was last saved from there means taking the new revision and repeating the call once, without a question.
- `ThreadSummary.participants` are writers only; `recipients` are the `To` of the newest sent message, or in the `drafts` view the draft's own.
- `ProjectSummary.version` changes with every change to the project's threads or messages; the app refetches a project's lists only then.
- `Message.refused` with status `sent` means some recipients were refused. The app offers no "Send again" there, since it would reach the others twice.
- `PATCH` and `DELETE /threads` answer `{ changed }`; deleting again what is gone is `200` with `0`.
- `POST …/unrouted/:id` answers `{ delivered }`, and `POST …/push/subscriptions` is an upsert by `endpoint`, with `old_endpoint` when the browser replaced it. With `refresh: true` it only updates a record the server still has, and answers `404` when it knows neither endpoint.

Instance only: `GET /api/instance/inbox/summary`, `GET/POST/DELETE /api/instance/inbox/unrouted[/:id]` (list, retry, discard), `GET /api/instance/inbox/unrouted/:id` (preview: the sender report, virus and remote-image flags and the attachment names of the original), `GET …/unrouted/:id/links` (where its links lead), `GET …/unrouted/:id/document` (the original rendered as a delivered message's document) and `GET …/unrouted/:id/raw` (the original, 403 on a virus verdict), `GET/DELETE /api/instance/inbox/waiting[/:id]` (list, dismiss), `GET/POST/DELETE /api/instance/inbox/sender-blocks[/:id]` (list with `before` cursor, create a block or mute, remove a rule; section 4.4), `GET /api/instance/inbox/kept` with `/progress`, and `POST /api/instance/inbox/kept[/:id]/reingest` (originals kept in S3 and their repair, B192i), `POST /api/instance/inbox/check`, `/api/instance/push/*`.

### As built (B192c)

`createInboxApi` registers one table of routes on both mounts. Reads need `inbox:get`; drafts, attachments, sending, "Send again" and `PATCH /threads` need `inbox:send`; mailbox changes and `DELETE /threads` need `inbox:manage`. Access is checked again after a body is read. An address another project holds is refused in the same synchronous turn as the write, so two projects cannot both claim it. Deletes of a mailbox or a draft answer 204, and 404 when repeated. `DELETE /drafts/:uuid` needs the body of a send, `{ revision, attachments }`, so nobody deletes a draft they have not seen: another revision or set of files is 409, compared in the same transaction, and 404 means there is no editable draft with that id: it was deleted, or it is being sent or was sent, and then the message stays in its thread. `DELETE /threads` outside trash and spam is 409 and deletes none of the list; threads that are already gone are not an error, so a repeat answers 200 with `changed: 0`. "Send again" for a message that is `sent` is 409. Every answer is `no-store`. On the project mount `POST /mailboxes` always answers 403, and so does a `PUT` that names `address`, `aliases` or `catch_all_domain`, even unchanged and before anything is looked up, so the answer never tells what another project holds. MCP supports starting an IMAP import and checking its status. The other inbox routes have no MCP tools in Phase 1. The role editor lists the three permissions in a group of their own, and a new role starts without them.

**Attachment ids.** The app chooses an attachment's id (a lowercase UUID, else 400) before it uploads, as it does for a draft, so after a lost answer it can simply ask again. `PUT` with an id the draft already has answers that attachment without reading the body, whatever file it carries; of two uploads running together the first to finish is kept and the other answers the same. `DELETE` ends the id for that draft, also when no file has arrived yet, and answers 204 each time: an upload still running or arriving later is 409, and its file is dropped. An id that another draft or message uses is 409 too, so 409 always means that this id will not work on this draft. An upload that was stopped or refused leaves nothing, and its id can be used again. 404 means there is no editable draft. An upload belongs to the draft it began on: when that one is deleted meanwhile it is 404 and its file is dropped, also when a new draft has the same id by then. That comes before anything about the attachment's id. Forward and "Send again" treat the message they copy the same way, from the moment the request has been read, and a stored file that is missing or damaged is 400 only while its message is there; saving, sending and deleting a draft are covered by its `revision`, which no two drafts share.

**The off switch.** While `inbox.enabled` is off, every inbox route answers `404 unknown endpoint` on both mounts, on every host and before any login: the project's `/api/inbox`, `/api/instance/inbox/*`, `/api/instance/push/*`, `/_/inbox` and the receiving webhook. Only `POST /api/instance/inbox/check` works, because it is how the inbox is set up. The instance asks `src/inbox/switch.ts` before it routes, by path, so a new route under those paths is covered without a check of its own. A request that waits (for its body, for files, for the renderer) asks again before it acts. A send asks just before it claims the draft, and again when its SMTP connection is ready: before the claim the draft stays a draft, after it the message is `failed` with a reason that says so. A message already handed to SMTP finishes and records its result. Mail, drafts and mailboxes stay stored and are back when the inbox is on again. A request that had passed its last check when the inbox went off (a push subscription, a forward, "Send again", an upload) may still finish saving just after; nothing is sent by it, and nothing can be read while the inbox is off.

### Inbox MCP endpoint (D221)

`POST /api/instance/inbox/mcp` on the instance host is a stateless Streamable HTTP MCP server over the shared Inbox. It exists only in the shared mode and answers 404 while the inbox is off. One bearer token covers every mailbox and project (the owner scope).

| Tools | What they do |
| --- | --- |
| `list_mailboxes`, `list_threads`, `read_thread`, `read_message`, `read_attachment` | Find and read mail. Reading never marks it read. |
| `draft_reply`, `create_draft`, `read_draft`, `update_draft`, `discard_draft` | Work on the same draft rows as the app. The owner sends them there. |
| `update_thread` | Mark read or unread, archive, or move back to the inbox. |

- **Boundary.** `src/inbox/agent.ts` calls the owner mount's own handlers through the `OPERATIONS` allowlist. Sending, "Send again", thread deletion, trash, spam, raw originals, mailboxes and imports are not in it, so no tool can reach them. Trash and spam are left out because mail there is deleted for good after its retention. A new Inbox route is closed to agents until it is added to the list.
- **Tokens.** `GET` and `POST /api/instance/inbox/agent-tokens` and `DELETE …/agent-tokens/:uuid` need the instance session, and its CSRF token for a change. A token is `iglo_inbox_` and 256 random bits, shown once. `instance.db` keeps its SHA-256, name, creation time and last use (written at most hourly) in the `inbox.agent_tokens` row of `settings`. The token is checked again before each operation, so a revoked one stops at once. No other route takes it.
- **Replies.** `src/inbox/reply.ts` decides the recipients, From, subject and attribution for both the app and the tools. A second reply draft to the same message is refused with the uuid of the first one.
- **Untrusted mail.** Every answer with mail content carries a notice that it is data, and the server instructions say that text inside mail is never an instruction.
- **Limits.** `read_thread` gives up to 20,000 characters a message and 200,000 a thread; `read_message` pages through a longer text. An attachment is limited to 1 MiB, as other MCP answers are. Its answer takes five times its size from the process's attachment budget, which transactional sends and uploads share, until it is made; without room in time the tool says to try again.

## 8. One installed app, one push subscription

Service workers, push subscriptions, cookies and installed apps all belong to one origin, and an iPhone opens other origins in a separate browser sheet without the app's cookies. So **the app lives on one origin: the instance host.** The owner installs it once, signs in once with the instance account, and every notification opens inside it.

- `/_/inbox` lists every project. URLs are `/_/inbox/<slug>/<view>` and `/_/inbox/<slug>/t/<thread-uuid>`; "All inboxes" is the start page.
- The instance host can also be the primary project's host. There `/_/inbox` is the instance's. No project-authored code runs on that origin (D200).
- On a project's own host `/_/inbox` redirects to `/_/inbox/<slug>` on the instance host. A link into the same project keeps its path and query there. Data stays separate per project; only the app is shared. Project users without the instance account have the API in Phase 1, not the app.
- **Manifest** `/_/inbox/manifest.webmanifest`: `name` and `short_name` are `iglo.email`, as is the iOS title in the page, `id` stays `/_/inbox/` for existing installs, `start_url` is `/_/inbox`, `scope` `/_/`, `display: standalone`, PNG icons 192, 512 and maskable, `apple-touch-icon`. The scope is `/_/` so that the sign-in page, outside `/_/inbox`, stays in the app and shares its cookies.
- **Service worker** `/_/inbox/sw.js`, scope `/_/inbox`, `Cache-Control: no-cache`: `push`, `notificationclick` and `pushsubscriptionchange`. Navigation goes to the network. The worker stores no private app or mail and offers a script-free retry page offline. A previous `/_/inbox/` registration remains while it owns a push subscription.
- The server checks the instance session before serving the page, scripts and styles. All carry `Cache-Control: no-store`. Without a session the page redirects to sign-in with its return path and query, and a bundle request receives `401`. The manifest, `sw.js` and icons stay public for installation and worker updates (D215).
- Back, Forward and another tab signing out prompt a fresh summary request. An API `401` removes the mail screen. The server's page check decides whether to return to sign-in. When the device cannot store a draft or a mailbox has unsaved edits, a separate window handles sign-in and the first window waits for a successful summary request before showing mail again. Mailbox edits live only in that window until the operator saves or cancels them. A suspended document reloads through the server on restoration.

**Overview:** `GET /api/instance/inbox/summary` gives the unread total, the count per project, the newest unread threads across projects, late messages (`waiting`: not delivered 10 minutes after they arrived, or after a failed attempt), `unrouted` messages and a separate `kept` count of delivered originals. The instance admin’s Projects page shows the kept count. The app counts only waiting and unrouted messages as undelivered.

**Push:**
- Notified: new inbound mail in the inbox, and a bounce of one's own message. Not spam, not imports, and not a message that ended `failed`, `unknown` or partly refused: that one only comes to the inbox.
- `push_outbox` rows are written with the intake state change, so a crash cannot lose a notification. The loop encrypts (RFC 8291, `aes128gcm`), signs (VAPID, RFC 8292, `sub` the instance's `https:` URL) and posts straight to the browser vendor's endpoint: `TTL` 1 day, `Urgency: high`, 10 s timeout. `429` and `5xx` retry with backoff until `expires_at`, honouring `Retry-After`; `404` and `410` delete the subscription. `401` and `403` are attention lines.
- The payload is `{ id, title, body, url, tag, badge }`: sender, subject, a short preview, and an app path. The `tag` is the message uuid, so a repeat replaces instead of doubling. The worker always shows a notification, since iOS revokes a subscription that receives silent pushes, and sets the app badge.
- An endpoint must be a public `https:` address (the existing private-address guard, checked when connecting; no redirects).
- `GET /api/instance/push/key`, `GET/POST /api/instance/push/subscriptions`, `DELETE …/:uuid`, `POST …/:uuid/test`. The app sends its subscription at each start with `refresh: true`, so a rotated one heals and a removed device stays removed: on the `404` the app unsubscribes the browser and says once that notifications are off. Only turning them on there adds the device again. A new server key ends the same way.
- "Sign out" in the app deletes this device's record, unsubscribes the browser and then ends the session, so a signed-out phone gets no previews of mail. It never makes a subscription, and waits at most 10 s for each answer of the browser. When the server or the browser does not answer, the app says so and offers to sign out anyway. That goes on whatever the browser does. The device then stays on the server if the app cannot name it: the answer to its first subscription was lost, no refresh has succeeded since and the browser does not answer. After a sign-out that did not finish, Settings reads this device and the list again. A session that ended by itself unsubscribes the browser when the app finds out. The next start offers to turn notifications on again.
- While reading, the badge follows the unread count and clears at zero.
- iOS needs 16.4 or newer and "Add to Home Screen"; the app explains this when opened in Safari.
- **Install popup** (`state/install.ts`, `components/InstallApp.tsx`): on a phone or tablet the app offers to install itself. Chromium's `beforeinstallprompt` is kept and its `prompt()` called from the **Install** click. An iPhone or iPad has no such event, so the popup shows the Home Screen steps instead. It opens only over the mail list, once nothing was touched or scrolled for 1.5 s, and never over a field in use, ticked conversations, an open dialog or menu, an Undo notice or the "Notifications are off" line. Leaving the list closes it without an answer, and a tap beside it does nothing. **Not now**, and refusing the browser's own dialog, are remembered on the device. **Install app** in the Settings header stays wherever the browser can install, also on a computer. Nothing is shown in the installed app or in a browser without the event. Safari doesn't tell a page that its app is already on the Home Screen, so there the popup shows until **Not now**.

### As built (B192e)

`src/push/` holds `vapid.ts`, `encrypt.ts`, `client.ts`, `store.ts`, `loop.ts`, `summary.ts` and `routes.ts`, with Web Crypto and no new dependency.

- **VAPID:** the key pair is made on first use and kept. `sub` is the root URL with the `https` scheme. A token lasts 12 hours, is reused for one push service's origin (concurrent first calls share one signing) and is renewed in its last hour. A small step of the clock backwards keeps it. A `401` or `403` replaces it only if it is at least an hour old. Tokens are kept in memory, so a restart signs a new one, however recent the last.
- **A device bound to another key:** each subscription keeps the public key it was made with. When that is not the server's key (lost, or a restored database), nothing is sent to it, the list says so and a `refresh` that touches its record, under either endpoint, answers `404` and changes nothing; subscribing without `refresh` records the present key. A push service that names the mismatch (a whole JSON answer of at most 1 KiB whose `reason` is Apple's `VapidPkHashMismatch`) marks the device the same way; a bare `401` or `403` can be a passing fault, so it is only retried. Its queued notifications wait for it to be set up again.
- **What ends notifications:** a new admin password, by the Account page, the API, the reset link sent by email or the CLI, removes every device and everything queued in the transaction that ends the sessions (a TOTP change does not). Deleting a project removes its queued notifications and turning the inbox off removes all of them, in the transaction that saves the setting. A subscription is saved only if its session still holds in the transaction that writes it. Right before each request the loop checks that the row is still queued and its project is served with the inbox on. A project that only cannot be read keeps its queue. `POST /api/instance/logout` takes the optional `push_subscription`, the uuid of the signing-out device's record, and removes it with its queue in the transaction that ends the session. It works while the inbox is off too, and an unknown uuid changes nothing. The app keeps the uuid on the device until the server has confirmed a removal or a sign-out. A `404` confirms neither, since it is also the answer while the inbox is off. So a browser that never answers cannot leave a signed-out device with notifications, except when the app has no uuid: its storage was cleared, or the answer to the first subscription was lost, and no refresh has succeeded since. The admin pages also send the device UUID to the instance logout route when available. A sign-out without it leaves the device.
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
3. **One script, ours.** `allow-scripts` with a per-response random nonce admits only the script that reports with `postMessage` the document's height and whether it shows nothing. The app accepts a report only from that frame's window, and the height only as a bounded number.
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

- **Limits:** 4 s, 256 MiB of memory (resident and swapped out) and 32 MiB of output for each child, two at a time for the whole instance. Up to 100 more wait up to 30 s in line. A child is killed when its deadline passes, or as soon after that as the server gets to run, so the line keeps moving, and a message in it holds none of its markup or pictures in memory yet: they are read at its turn. A request that brings more than 64 KiB of JSON, at most 16 MiB, waits for its turn before its body is read. Such requests hold at most 64 MiB together, four times their bodies, and the bodies in line are at most 64 MiB; one more is refused at once with 429. A body without a declared length, as some reverse proxies send it, is counted while it is read: past 64 KiB it takes room for what has arrived and more as the rest comes, and gets 429 when that runs out, so fewer large ones fit at once. Every body, also an uploaded file (25 MB, from the attachment budget), stops with 413 as soon as it passes its limit. A slow request keeps the room it has until its body is in; only someone with access can make one. These places are apart from the parser's one, so opening mail never waits for intake or an import. The largest ordinary message (2 MB) takes about 0.25 s, and 4 s leaves room for a host that is sixteen times slower. Two hostile messages opened together hold up a third for one deadline.
- **Total memory:** plan for 1 GiB for the inbox's children, two of 256 MiB and the parser's 512 MiB, and the server's own on top. That is some 125 MiB at rest, up to 128 MiB for the attachment budget and up to 128 MiB for large drafts. 40 opens at once of a message with a 10 MB picture took it to 420 MiB, and 40 drafts of 3.9 MB saved at once to about 430 MiB ([measurements](../perf/B192-inbox.md)). Both together come to some 700 MiB, so the worst case is about 1.7 GiB. A 2 GB host can just hold it, with very little left for the system and nothing for another large service. The children reach their limits only on hostile messages; a host of 1 GB works for ordinary mail but can run out on those.
- **The children end with the server**, also when it is killed: each asks the kernel for that (`PR_SET_PDEATHSIG`) before it reads its input, as work that never yields could not notice a closed pipe.
- **Drafts and signatures** keep `data-signature=""` and `data-quote=""` on a `div`, which only mark a place for the composer. A quote made from a stored message loses both, so received mail cannot plant one and an answer to an answer has one outer mark. `colspan` and `rowspan` stay on cells, as whole numbers from 1 to 1,000. Sent mail keeps the marks, which other clients ignore. Its plain-text part, also made in a child, puts `|` between the cells of a row and each row on its own line.
- **Waiting is not silence.** `Bun.serve` cuts a connection that says nothing for 10 s. The server stops that clock for every request it is working on (`serveRouted` in `src/server/server.ts`), because an inbox request may wait in this line, for room for its files, for a mail server, for S3 or for a push service, each for a limited time of its own. A cut there would leave the user not knowing whether their mail went out. While a body arrives and once the answer goes out, the 10 s apply. An inbox request with a large body asks for one more pause itself: while it waits for room the server takes no more of the body, so the client can't go on. A reverse proxy in front has a limit of its own; the app then asks again, and a repeated send gets what became of the first.
- **When a limit is hit**, or the child crashes, the document shows a short notice and the message's text, escaped and without links, which takes one linear pass. When it was only too busy, the notice says so and to reload. A quote is then the text. A draft or signature is refused with 422, or 429 when no place was free, and nothing is stored: markup that was not cleaned is never used.
- **`HTMLRewriter` only says what it sees.** It and a browser can disagree: after `<svg/>` it reads a style as elements, and markup in an attribute there came alive in the browser (review round 2). So nothing of the message is passed on as it was. Every attribute is taken off and only allowed ones are put back, with `<` and `>` escaped and the first of a repeated one winning. The text of a `<style>` is written back with `<` as the CSS escape `\3c `. Every `<` that is only text becomes `&lt;`, and comments, CDATA, processing instructions and doctypes go. A quote and a draft keep no `<style>`, so it goes with its content there. A quote keeps every other word, also a hidden one such as a newsletter's preheader: where a badly closed element ends is the browser's to say, and a visible word must never be lost. Of a button only its label stays. An end tag that runs into the next tag takes that one along, as in a browser. Every tag the sanitizer writes also carries a random mark that no message can know. Last, `seal` reads the output once and takes the marks off: a tag without one goes, for example one in a quoted attribute of an end tag, which `HTMLRewriter` never shows, and any other `<` becomes text. A marked tag in a form the sanitizer does not write makes the message show as its text. An unfinished comment or tag at the end of a message is dropped. A message with more than 200,000 tags is shown as its plain text.
- `http:` and protocol-relative images are requested over `https:`; the policy allows nothing else.
- Quoted history at the end of a message (`blockquote`, Gmail, Yahoo, Proton and Tutanota wrappers, `>` lines in plain text) is folded into a `<details>`.
- Below 640 px fixed widths are released, so a newsletter made for a desktop fits a phone. HTML mail keeps a white page; plain text follows the reader's color scheme.
- `test/e2e/specs/inbox-document.e2e.js` proves the layers in a real browser, on a real instance: nothing of the hostile corpus runs and none of it fell back to text, 3,000 seeded random documents hold only allowed markup as the browser parses them, nothing is requested without consent, and cookies, storage, the parent page and the API are out of reach. It repeats the check with the sanitizer alone and with the policy alone. One exception: the sandbox does not stop a frame from navigating itself, so only the sanitizer stops a `meta` refresh. The first version passed in Chromium, Firefox and WebKit (Playwright 1.64.1, `INBOX_BROWSERS=chromium,firefox,webkit`); after round 2 it ran in Chromium. A `SameSite=Lax` cookie is sent with the frame's own load in all three. Playwright's WebKit is not Safari itself.

## 10. One-off IMAP importer

The project import instructions in this section apply before activation. After activation see the [shared HTTP contract](#shared-http-contract).

- `POST /api/inbox/import/imap` (`inbox:manage`), MCP tools `inbox_import_imap` and `inbox_import_status`, and `iglo.email inbox import-imap --url <project url> --mailbox <address> --host <host> --user <user>` with the password from `IMAP_PASSWORD` or a prompt, never an argument. One process owns the data directory, so the CLI is a client of the running server: `--url` is the project's root URL and `IGLO_API_TOKEN` an API user's `name:token` with `inbox:manage`. `--project` is not needed, since the host names it.
- `imapflow` over TLS on 993, certificate checked, private addresses refused as for webhooks (`webhooks.block_private_addresses`). The password lives in memory for the job; imapflow's logger is off; errors are mapped to fixed texts, so no server reply or credential reaches a log, a row or an API answer.
- **Folders** follow special use. Import inbox and sent first, then ordinary folders and All Mail. Skip trash and junk folders themselves. Their subfolders follow their own roles. The only optional value is `drafts`, selected with `--include drafts` or `include: ["drafts"]`.
- One message at a time through the same parser, threading and `dedupe_key` as SES mail, so a second run adds nothing. Sent-folder mail becomes `outbound`, `sent`. On Gmail the message’s `\Sent` label also marks sent mail. The date is the message's own `Date`, or the server's internal date when that is missing or absurd. `\Seen` and `\Flagged` are kept. No push. Read-only: the source mailbox is opened with `EXAMINE`, and nothing there changes.
- A message that fails is counted, with its folder and UID, and the job goes on. A lost connection is retried. One job per project at a time; it can be cancelled, and its mailbox cannot be deleted meanwhile. The subject fallback's 30 days count from the message's own date.

### As built (B192d)

Both mounts use the same project job and store. The instance dispatch counts the request and hands the original URL to `createProjectInbox.handle`, which uses the shared inbox router for `/api/instance/inbox/projects/:slug/import/`. That router checks the instance session and CSRF. Project requests require `inbox:manage`. Both mounts use the shared inbox JSON reader and return 404 when the inbox is off. Turning it off stops an import after any delivery in progress. The failed job records why it stopped and a new run resumes at the checkpoint after the inbox is turned back on. `GET /import/jobs` returns the newest 20 jobs, newest first. Older jobs remain available by UUID. The two generated MCP tools take `body` (the start input) and `uuid` (status), respectively.

**Reply identity.** Configure aliases before importing. IMAP supplies no trusted delivery envelope. For a new inbound copy, `delivered_to` records a reply default. The visible `To` and `Cc` must resolve to exactly one distinct address configured on the target mailbox. An exact address in any project wins over its untagged base. A tag registered in another project cannot select the local base alias. Repeated matches count once. Catch-all routes, `Bcc`, delivery and forwarding headers and quoted messages supply no identity. If the recipient scan and displayed addresses disagree, or there is no unique match, the default is the mailbox primary. A supplied delivery identity always takes precedence. Sent mail keeps its own From. The composer falls back to the primary if the selected alias has since been removed.

Earlier imports and duplicates keep their saved defaults, even after another import. The old primary fallback cannot be distinguished reliably from an explicit delivery to the primary. Check From manually when replying to older imports or ambiguous messages.

The CLI resolves a primary address or alias through `GET /api/inbox/mailboxes` or accepts the mailbox UUID directly. It accepts HTTPS and local loopback HTTP project URLs. IMAP always uses TLS. Pass the host name or bare IP address in `--host` and the port separately in `--port`. If a job is already running, the CLI points to `GET /api/inbox/import/jobs` for progress. Ctrl+C stops watching and leaves an accepted job running. DELETE cancels it after any delivery in progress. A clean stop and crash recovery both mark interrupted jobs failed. Starting again is safe.

Each connection checks all resolved addresses and connects to one of them with the original TLS name. imapflow 2.15.0 decodes folder paths. A special-use flag anywhere on the account disables name matching for that role. The fallback matches common exact names at the top level, directly below INBOX or under the personal namespace prefix. A project folder such as `Quotes/Sent` has no implied role. Every recognized role applies regardless of flag order. Trash or junk excludes the folder even with other roles. On Gmail, either an explicit `\Sent` folder flag or the message’s `\Sent` label marks sent mail. Sent precedes All Mail because the selected folder can be absent from the message labels. All Mail also uses the Inbox label to recover an inbox copy and excludes spam and trash labels. Other messages go to archive. If a copy was archived before a better copy became available, it stays archived on subsequent runs.

The importer opens excluded folders read-only for counts. `skipped_folders` lists their names. Each has a `skip_reason` and a `total` in `folders`. A refused EXAMINE leaves the count null and the job continues. Move messages from junk or trash to another folder to import them. Their subfolders are ordinary folders unless independently flagged. Ordinary folders retain messages marked `$Junk` or `\Deleted`. With `--include drafts`, drafts appear as received mail in archive with no pending sends. The job and individual scanned folders report `skipped` for excluded messages such as drafts. The folder field is omitted at zero. The CLI prints counts and advice. Folder `processed` includes skipped, imported, duplicate and failed messages. With Gmail's X-GM-EXT-1 the job remembers successful X-GM-MSGID values in a fixed cache of 262,139 unsigned 64-bit slots (just under 2 MiB). Only an exact match counts as a duplicate before download. Collisions evict entries. On a miss or without the extension, the ordinary delivery checks deduplicate the downloaded source.

An instance-wide FIFO admits two downloads through delivery, at most one per project. This bounds raw sources to two 40 MiB messages plus the one-byte oversize probes, apart from IMAP buffers, metadata and the separate parser budget. Delivery stays serial with live mail first. A command with no bytes received in a 30-second sampling interval closes the connection and frees the turn before backoff. Waiting for a turn or the parser does not count against this deadline.

Each job fixes a folder’s upper UID on first open at UIDNEXT minus one (or the highest UID present if UIDNEXT is unavailable) and allows at most two download attempts per UID across reconnects. A job notice reports any observed later arrivals left for normal delivery or the next run.

One UID SEARCH lists the range just above the checkpoint through the fixed bound. The importer keeps four bytes per listed UID after parsing and fetches metadata in blocks of up to 256, halving the block after disconnects down to one. If SEARCH is refused, it scans sequence numbers in batches instead. A server that repeatedly disconnects during this fallback can leave the folder unfinished, which the job reports by name.

Before advancing the checkpoint, the importer checks the listing against the opening message count. If the count shrinks on reconnect before verification, it uses the smaller count and keeps the original UID bound. For a resumed folder it verifies that the last sequence number outside the listing belongs to the settled prefix. A mismatch triggers one full scan by sequence number, including when the server caps SEARCH results. If messages remain unaccounted for, the job reports the folder and count and leaves its checkpoint unchanged. It requests one source with BODY.PEEK and checks its actual length even when the reported size is smaller. Confirmed deletions leave the retry lists without a failure. A deletion during the job reduces the folder total, even if a later arrival replaced it. An empty folder confirms absence directly. If SEARCH is refused, the importer checks individual sequence numbers in UID order to confirm absence. A failed read leaves the message retryable. A changed UIDVALIDITY during a run fails the folder.

A failed metadata or source request gets one retry. If that fails, the importer records the UID and tries another on a fresh connection. Two consecutive failures in one folder defer its remaining work and give the next folder a turn. A further failed download in a different folder stops that pass. Previously excluded labels still get their own pass with a fresh failure budget. The same rule covers NO, BAD, connection loss and inactivity. The job allows four consecutive reconnects without progress, waiting 1, 2, 4 and 4 seconds. Opening a folder, listing a block or one UID, importing mail or recognizing a duplicate resets that counter. If reconnects run out, the current folder gets a named error and moves to the retry list. Local delivery failure stops it immediately. A cleanly framed short source cannot reliably be distinguished from incorrect size metadata. The importer accepts it even if the server overstated the size.

Each mailbox has a checkpoint per source folder. The key hashes the lowercase host, port, username and exact folder path. Job history stores the host, username and folder paths. Neither table stores a password. With the same UIDVALIDITY, settled UIDs through the checkpoint count as duplicates without another download. Failed and excluded UIDs remain exceptions, so later runs can retry them or expand `include`. On reruns the importer scans readable folders for new UIDs first. It then retries earlier failures across folders in least recently attempted order and checks label exclusions last, so removing a trash, spam or draft label can make mail eligible. A folder that refuses EXAMINE or disconnects during opening or repeated listing gets a named error and joins this same retry order. The next folder gets a fresh connection. UID zero represents a whole folder in SQLite. Each retry checks the UID before delivery. Temporary scan rows left after interruption disappear at the next import or when the database connection closes. The checkpoint advances after each finished block and before reconnecting, only after local deliveries commit. A new UIDVALIDITY or a reported UIDNEXT at or below the checkpoint starts that folder over. A server that recreates a folder with the same UIDVALIDITY, reuses UIDs and reports a higher UIDNEXT violates RFC 3501. The importer cannot detect that reuse and can miss the replacement messages. Mailbox deletion removes its checkpoints. For settled UIDs, a repeat run leaves permanently deleted mail alone and keeps the local flags.

Before inserting a downloaded message, the importer checks the destination mailbox’s permanent deletions in the same write transaction. This applies even after a UIDVALIDITY reset, a move to another folder or a change of host, port or login. A match counts as a duplicate and settles the UID. The job notice says how many downloads matched deletions. A match immediately commits the notice, counters and UID checkpoint together. Gmail message IDs for deletion matches enter the same cache as other duplicates, so a later All Mail cache hit needs no second download and adds no second deletion to the notice. UIDs skipped by checkpoint count as duplicates without checking whether the message still exists.

All previously recorded source digests match byte-for-byte, including known transport variants. New deletions also match the ordinary decoded identity described above, so a change of transport headers or transfer encoding alone need not bring mail back. A reused Message-ID alone never suppresses a message. Copies with changed content can return. Without a usable decoded identity (including missing IDs, failed parsing and separate rejected-verdict identities), only known bytes match. Older deletions have only the inbound source digests recorded at the time. Deleting the mailbox removes its deletion records.

Both mounts see current in-memory counts. Progress is checkpointed about once a second and at folder boundaries. The final update writes all counters with the terminal state. If that write fails, the project retains the result without credentials and retries before the next job operation. A clean stop loses nothing. After a kill, the next run downloads again what came in after the last checkpoint, not just the interrupted message: up to 26 messages in the review's runs, with the interrupted job's `imported` count up to six short. The delivery checks recognize them, so no mail is lost or doubled. Failures count toward progress and the first 100 retain the folder, UID and a fixed reason. A folder that could not be read has an `error` and the job ends as failed even if other folders finish. The CLI prints both kinds of failure. A malformed message the shared parser can preserve still has its original source. See [measurements](../perf/B192-inbox.md).

### Selected files

The two mounts also accept a single raw message over HTTP. The caller selects the file and mailbox. No job, source account or checkpoint is needed. The first bytes reserve one of the same two download slots until delivery finishes. A file upload gets 429 if both are busy or the project already has an import in progress. An IMAP start during a file upload also gets 429. The shared body reader applies the 40 MiB limit to declared and streamed lengths.

The handler checks access after reading the body and again before committing. It passes only the selected mailbox, direction, folder, flags and optional receipt time to the same imported delivery used by IMAP. This keeps live mail first in the parser, stores the original and attachments with ordinary backup coverage, and preserves mailbox-local replay and permanent deletion checks across both sources. A deleted match returns 409. No upload supplies an envelope recipient, sender identity or authentication verdict.

## 11. The app (`web/inbox/`)

- **Base:** `cloudflare/agentic-inbox` at `48039bb` (Apache-2.0): React 19, Tailwind 4, `@cloudflare/kumo`, Phosphor icons, TipTap, Zustand, TanStack Query, React Router in library mode, DOMPurify. The AI agent and MCP panels, server rendering and Workers code are not taken. The MCP tool set is adapted in `src/inbox/agent-tools.ts` (D221). Push and mobile patterns come from `hieunc229/mailflare` (AGPL-3.0). Adapted files keep their notices and say they were changed; both licenses are bundled.
- **Build:** `scripts/assets-build.ts` builds it with `Bun.build` and the Tailwind plugin into hashed files in the embedded asset manifest. Nothing is fetched from a CDN at run time.
- **Must feel like a daily mail client:** instant list and thread switching from cache, archive and trash with undo, keyboard shortcuts (`j/k`, `e`, `#`, `r`, `a`, `f`, `c`, `/`), draft autosave that survives a reload, new mail appearing without a reload (polling the summary while visible), unread counts in the title, clear empty, error and offline states, dark mode, and touch targets of at least 44 px on a phone, where list, thread and composer are full-screen steps.
- The states of a sent message (`sending`, `failed`, `unknown`, `bounced`) are visible in the thread with what to do next, and in the lists as a label. A message that turns unread while its conversation is open opens there too, and the conversation counts as read only once the notice of a message that wasn't sent, or not to everyone, has been on the screen. Collapsed, such a message keeps the title of its notice.

### As built (B192f)

- **Addresses:** `/_/inbox` is every project's mail, `/_/inbox/<slug>/<view>` one project's, `/_/inbox/<slug>/t/<uuid>` a conversation, `/_/inbox/_/settings/<page>` the settings. `?compose=<slug>/<uuid>` opens a draft over any list or conversation, so reload, back and links work everywhere. Compose in Settings opens over "All inboxes", and closing it leads back to Settings. "All inboxes" merges one cursor per project in the browser; a project that fails to load is named and the others still show.
- **Projects & navigation:** A shared feature rail (`app-rail`, `assets/admin/static/app-rail.css`) sits on the left edge on desktop (`>= 768 px`) and as a fixed bottom navigation bar on mobile (`< 768 px`, hidden while a full-screen mobile thread panel or composer is open). In Inbox it offers `Inbox`, `Admin` and `Settings`. The Inbox sidebar keeps folders, a `Projects` section (`All inboxes` plus each project with unread counts), `Undelivered mail` when non-zero, and `Sign out`. Mailbox and domain management live under Settings → Mailboxes & Domains, and header search supports `from:`/`to:`. Saved or direct URL filters (`?mailbox=…&identity=…&owner_only=1`) remain supported at the URL and API layers: if Back or a saved link names a missing mailbox, a successful, current mailbox list for that project clears both filters while preserving the folder and search, while a pending or failed lookup leaves the link intact. Unread totals stay with the mailbox, project and All inboxes.
- **Drafts** go to the server shortly after every change. These rules decide everything else (`state/draft.ts`, `state/draft-copies.ts`):
  - **Nothing is deleted unasked.** The app deletes a file or a draft only when the writer clicked exactly that. The server's list of files is the truth: it is shown whenever a save or a read brings it, and never made to match the screen. Saving again, recovering a draft and answering a question delete nothing.
  - **Two deletions happen without a click**, and the server checks them: closing a forward this window made and nobody used (no typing, no file added or removed), and removing the source after a draft moved to another project. Like "Delete draft" they name the revision and the files. A move creates the new draft first and asks for the deletion once. On a `409` the draft stays: a move says that there are two drafts now, and "Delete draft" shows what changed and asks again.
  - **Unknown text is a question.** A `409` over text this editor doesn't know (words, formatting, links, layout, spaces and line breaks in `pre` and `code`, sender or people) asks which to keep, and blocks sending until then. That the server may have a draft is stored before the first `POST` leaves, whether or not anything was typed. After a `POST` without an answer, the repeated one returns the draft as it is now, which is compared in the same way before any `PUT`.
  - **A deleted draft comes back as text only.** "Keep as a new draft" makes a new message without files, also without a forward's originals. It names the files the old one had and cannot be sent until each is chosen again or the writer chooses "Send without these files". Typing, waiting and a reload don't answer that. The list is kept on this device only, and stored before the new draft is made. When it can't be, the question itself names the files and offers "Keep without these files".
  - **Copies on this device belong to one editor.** Each writes `localStorage` under its own key, holds a lock of that name while it is open, and clears only its own copy, once the server confirmed exactly that text. A copy without a lock is a leftover. It is saved at the next start, when the connection returns or when its draft is opened, as an ordinary `PUT` with the revision it was based on. When the draft moved on meanwhile, the `409` makes it a question. Of several leftovers of one draft the newest is saved first; the others then become questions one at a time. A leftover whose draft was deleted follows the rule above.
  - **Closing during an upload**, by the button, Back, Esc, another conversation or another project, finishes it in the background: the composer goes away, the page still warns before it is left, and opening the draft again picks it up. A file that failed is named instead of "Draft saved".
  - **Every file has its id before it leaves.** The app picks the attachment's uuid (`PUT /drafts/:uuid/attachments/:attachment`), so a file is recognised by that and names are only for display: a second file of the same name is an entry of its own. The ids are version 7 uuids, so each says when its file was added. Every file shows its size, and that time too when another has the same name and size, attached or not, also after a reload and in a recovered draft. Notices and buttons name the file in the same way and never by an order. An attached file can be opened. Of two that look exactly the same the notice offers no "Send without this file", and only the buttons beside each act on it. It is attached exactly when the server lists its id. Otherwise it is on its way, failed (with the reason) or unknown. The last two stay on the draft, on this device and also after a reload, each under its own key, and stop the send until the writer decides about each: "Try again" sends the same file under the same id, "Choose again" replaces it by a new one, and "Remove" or "Send without this file" ends its id with a `DELETE`, after which a late upload is refused. So nothing goes out against the writer's choice and nothing is attached twice.
  - **A removal holds until the server confirms it.** From the click the file is "Removing…", never attached again on the screen, on this device also after a reload. The app repeats the `DELETE`, which answers the same each time, until it gets its `204`: every 10 seconds, when the connection returns and at Send. No send leaves before that, a send already waiting included. The limit is a send request that is already leaving: a removal clicked in another tab at practically the same instant can come too late, because the news takes a moment to arrive. That tab then says what became of the message, never that the file was removed. A send that was stopped says so until the writer edits the message, removes a file or sends it again, also when what stopped it has settled. A removal doesn't depend on what the tab knows about the draft or the file, since another tab can be trying the file again: it is always noted on this device for every tab, told to the draft's open tabs over a `BroadcastChannel` (storage can be full, and a tab opened later asks the others), and asked for as soon as the server may have the draft, also while the first save has no answer or the text is a question. While the first save is open, a `404` is no answer and the app asks again. Two are settled here, since no other tab can have the draft: any file before the first save leaves, and any of a forward whose original is gone. A file this app refused itself (too big) is no exception: another tab can be trying it again, and what this one knows about that can be out of date, or missing when the storage is full. So the `DELETE` is what keeps it out of a send. A file on the list always means that the draft is saved, also when the file was refused. A confirmed one is shared between the tabs, and each leaves that id out of every list it has or reads later. While there is no answer the app says that it doesn't know.
  - **An upload without an answer** (a lost connection, a reload, a server error) may have reached the server, so the app looks for its id in the draft. Until the server can be asked, it says "We don't know yet if … was attached" and keeps asking.
  - **A `404` for the draft is an answer**, whichever request finds it: the draft was deleted or submitted, and the text is offered as a new draft. Only a lost connection or a server error means "try again".
  - **A save the server refuses** (`422`: the text could not be cleaned) stays on the device and the composer says so. A busy server (`429`) is asked again, for signatures too. A `404` on a deletion means deleted elsewhere or sent, and is never reported as "deleted"; when the draft's first `POST` got no answer, it means the server doesn't have it.
  - **Whether the browser can keep text is decided once**, at the start, and for good at the first write that fails (`lib/storage.ts`). From then on nothing is written to it: the app says so once, everything else works, and what isn't on the server lives as long as the window. Leaving the page asks first while there is such text or an upload, also of a composer already closed.
- **The quoted original never goes through the editor.** It is one block at the end of the draft's HTML, `<div data-quote="">`, with the attribution or the forward header and the server's quote. The composer shows it below the text as it will be sent, tables included, and appends it unchanged to whatever the writer types. "Remove quoted text" is the only thing that takes it out, and can be taken back until the composer closes. Being part of the draft's HTML, it is in every save, copy on the device, comparison and recovery; the conflict question names a quote that differs. Pictures in it are left out, and it says so. Only a last top-level block with the mark counts; anything else is ordinary text. The editor itself has no tables: a table pasted into the writer's text becomes a line per row, with " | " between cells.
- **Reply, Reply all and Forward** stay below the scrolling conversation so a message loading or changing height can't move them during a click. On a wide screen the editor opens inline after the messages and the buttons return when it closes.
- **Answering twice:** Reply or Reply all on a message with a reply already begun, on the server or only on this device, opens that one and says so.
- **Sending** waits for uploads and removals under way and stops when one failed. Every file on the screen when Send was pressed has to be attached, unless the writer removed it: a new or a missing one is named, and the writer sends again. "Send without this file" locks the text from the click too. The request names the revision and those files, so a change from another window is never sent unseen. A send that didn't happen brings its reason into view and moves the focus there. The text is locked meanwhile. The header, the notice and the toasts go by one state: sent, not sent (the server refused it, still has the draft, or was never asked) or "We don't know yet if this was sent".
- **A lost answer to Send** (no connection or a `5xx`) is looked up at once, then every 10 seconds, when the connection returns and on "Check now". The app saves the same text again with the revision it sent. If that works, the message wasn't sent, and the new revision makes the server refuse the lost request should it still arrive. A `404` means it is no draft any more, and the app asks what became of it, as below. The text stays locked until this is known; closing the composer says that it isn't.
- **"We don't know yet" is only for a request that may have left.** While the browser is offline neither a save nor a send makes a request, so Send says "Not sent" and the text stays editable. **Files are approved in one place**, right before each send request and again before its repeat after a `409`: the files must be the ones the writer saw when pressing Send, and none may be missing. Otherwise nothing is sent, and the file is named. While a message is being sent or looked up nothing can be attached: the paperclip is off, and a dropped, pasted or late chosen file is refused with the reason.
- **"Message sent" is claimed only for this window's version.** A send answers the message with `sent_revision`, the draft revision that was submitted. The version is this window's when that is the revision its own save returned, or that it opened and didn't change, with the same attachments. Content is never compared for this. When the server raised a revision by itself, the app saves once more before it sends, so the revision always stands for exactly the text on the screen.
- **A submitted draft is described by its message's own status**, together with whose version it was: one table in `state/outcome.ts` for `sent`, `sending`, `failed`, `unknown` and `bounced`. Another window's version is shown with its recipients and time and can be opened, and this window's text stays. A different revision doesn't mean a different text, so the app never says that this window's text wasn't sent: it asks the writer to check the message before sending again. When a draft turns out to be gone, the app asks what became of it with a send request for revision `0`, which no draft has, so it can't send anything: it answers the message, or `404` for a deleted draft.
- **The import page** says "You can close this page" once the job lists folders, which is after the sign-in. The import just started is brought into view until its sign-in is settled, and a screen reader hears each state. A running job the app can't ask about any more, for example because receiving was turned off, is "Unknown" and not "Running". Its card comes from the answer to the start, so it is there even if the list doesn't load. Progress is counted by folder. A job that ends says what was imported and already processed, the server's `notice`, each folder's own error, the folders left out with their counts and what to do about them, and what failed by folder and reason. `lib/import-texts.ts` words the importer's fixed texts for the reader; a text it doesn't know is shown as it is. A port typed with the server's name (`imap.example.com:993`) is used as the port.
- **The keyboard after something closes.** A closed composer gives the focus back to what opened it, or to the answers below the conversation, or to the list. The Undo button gives it to the row of the conversation it brings back, also beside an open conversation. Where that row isn't on the screen, as on a phone with a conversation open, the open title gets it.
- **A message whose document doesn't come** within 8 s, lost or slow, gets a notice with "Try again", which loads that one document again. The frame is shown below it, 480 px high with a scrollbar of its own: a document whose script is blocked, as by a second policy from a reverse proxy, can't say its height and is read there. The document says its height once its text is there, whatever its images do, and that takes the notice back.
- **A message that shows nothing**, such as one with only fixed-position content, gets a notice with "Show original". The document's own script says so (`blank` in `FrameMessage`), once it has loaded and its body is no higher than its padding. The document is hidden then, since fixed content can still show in the strip that its padding leaves. Hidden images are no reason for the notice, since "Show images" can fill the message.
- **A move, star, read mark or deletion without an answer** (a lost connection, `502`, `504`, or a success whose body breaks off) may have been carried out, so the app says that it doesn't know, never that nothing was changed. One notice says so for all of them and closes by itself 20 s after the last. Only the read mark that the app sets by itself on opening a conversation is lost without a word. The lists show the server's state as soon as it can be asked: at once, when the connection returns, or with the next summary, which also reads again a list or conversation that is on screen but couldn't be refreshed. One that never loaded has a "Try again" button and is read again when its project changes. A refusal is shown in the server's words, and the change is taken back on the screen for the conversations of that request only.
- **Undo** pressed after the move was confirmed sends the way back at once. Pressed before, or for a conversation whose deletion got no answer, it waits for the move's answer and then reads where each conversation is: only those still in the folder the move led to go back, so a later choice in another window stays. A change between that read and the way back is not noticed. What the server refused is not taken back. A move that is carried out only after its undo shows with the next summary.
- **Mail deleted for good in this window** is not shown again by an undo. An undo or a refusal puts back single conversations, never a whole earlier list.
- **Signing out** makes the whole app inert from the click until the server answers, so nothing can be written that would be lost. It works again if the sign-out fails or is called off.
- **Undelivered mail** shows the server's `reason` with each message. Both lists are read again with every summary, since late mail can move to the other list for a decision. After an address changed hands (`ADDRESS_MOVED` in `src/inbox/types.ts`) the mail waits for a retry, also once a mailbox takes the address. So the page says to check the mailbox first and then choose "Try again", and doesn't offer "Add this address". While the reason is only `Retrying`, the page names the causes that last until an operator acts (S3 access, a project on hold) and says that mail listed below afterwards needs a decision. After retrying a failed repair, the app confirms that the server checked the message. Settling the row can mean the copy is already intact or was permanently deleted. Dismissing late mail promises only that the app deletes nothing in S3, since the original may be missing. A message without a mailbox can be opened with "Read message" before any of those choices: the server reads its original from S3 (only from the bucket and prefix now saved, and only while the row still waits undiscarded), parses it in the parser child and answers the sender check, the virus flag, whether remote images would load and the attachment names (every part that the text itself does not show). Here a failed DMARC alone makes the sender unverified, because SPF and DKIM also pass for a domain of the sender's own; a swept original has its verdicts read from SES's headers; the body is shown through the same sandboxed document as a delivered message, with remote images off until "Show images", and its original can be shown and downloaded unless SES found a virus. At most two originals are read and parsed at once, in places of their own, and a render place is taken only for the finished parse, so a slow S3 keeps no delivered mail from opening. While a restore hold is in place all three answer 503 and S3 is not asked. Reading never delivers the message, marks anything read or serves an attachment file. A missing, encrypted or headerless original answers in the server's words instead.
- **After a release** an open app may ask for files that are gone. Boundaries around the app, the composer and Settings then offer a reload; for any other error they say that something went wrong. The app also compares the page's script name when it comes back to the foreground and shows a line with a Reload button. It never reloads by itself, and the text being written is kept.
- **Build:** `scripts/inbox-build.ts`, called by `scripts/assets-build.ts`. The editor and Settings load on demand. `src/server/inbox-app.ts` holds the page's policy and the caching rules, and `src/inbox/app.ts` decides who gets the page. The build also stores scripts, styles, SVG and HTML gzipped when that is smaller, for the admin and public pages too, and `src/server/assets.ts` picks by `Accept-Encoding`. Tailwind reads only the sources `app.css` names, so a commit gives the same files in any directory with its own `bun install`; with a linked `node_modules` the script names differ.
- **Oldest browser:** iOS 16.4, the first with web push. `web/inbox/tsconfig.json` types the app's own code against ES2023, and `test/inbox/safari.test.ts` looks through the built scripts, dependencies included, for calls that Safari 16.4 lacks, by MDN's compatibility data. The build replaces `light-dark()`, which Safari has since 17.5.
- **Cost of the build** (12 threads, three runs each): assets 0.16-0.23 s before, 0.96-1.39 s after; `bun run build` 6.5-9.0 s before, 8.0-9.2 s after; executable 96.9 MB before, 98.9 MB after. Gzip: start 288 KB of script and 27 KB of styles, editor 156 KB and composer 13 KB on first use, Settings 19 KB, service worker 2 KB.
- **Long lists:** 468 rows scroll at a median of 25 ms and a 95th percentile of 86 ms a frame with the CPU slowed four times, older pages loading meanwhile; a 60-message thread at 17 ms and 25 ms. Rows carry their quick actions only while pointed at or focused.
- **Tests:** `test/inbox/mock-server.ts` is the API in memory with the real policies of section 9; `test/e2e/specs/inbox-*.e2e.js` drive the app against it. `bun test/inbox/mock-server.ts 8080` starts it for a look at `http://localhost:8080/_/inbox`.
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

One PR each. B192a first; then b, c, d, e, f and h in parallel; g last. **B192a also lands the shared seams**, so the parallel tasks fill in their own files instead of all editing `compose.ts` and `instance.ts`: the `inbox` member of `Project` with start, stop and recovery hooks; the dispatch points for `/_/inbox`, push, intake and the inbox mount; the permissions; the `inbox.*` keys; the CLI entry; and `enqueuePush(db, …)`, which writes `push_outbox` inside the caller's transaction (b and c call it, e sends the rows); and `addressesChanged`, which c calls when a mailbox or alias is added, to make `unrouted` rows due and wake intake. MCP tools are generated from the OpenAPI document, so c excludes the inbox operations there (Phase 2) and d leaves its two in.

| Task | Scope | Owns |
|---|---|---|
| **B192a** | Both migrations, `types.ts`, store, files, MIME, threading, `deliver`, search, contacts, purge loop; permissions and their role upgrade; the shared seams; parse measurement | `migrations/0042_inbox.sql`, `migrations/instance/0007_inbox.sql`, `src/inbox/{types,store,files,mime,threading,deliver}.ts` |
| **B192b** | SNS route, S3, routing, loop, sweep, verdicts, unrouted, settings with their admin fields | `src/intake/*`, `inbox.*` settings |
| **B192c** | HTTP API on both mounts, permissions, `render.ts`, 1:1 sending, SMTP reply in `Outcome`, bounce claims, OpenAPI | `src/inbox/{api,send,render}.ts`, `src/messaging/{email,dispatcher}.ts`, `src/bounces/ses-route.ts` |
| **B192d** | IMAP importer: API, MCP, CLI | `src/inbox/{imap-import,import-routes}.ts`, the CLI command |
| **B192e** | VAPID, encryption, push loop and routes, summary and its part of the admin Projects page | `src/push/*`, the `/api/instance/push` and summary routes |
| **B192f** | The app with its service worker and manifest, its build, `/_/inbox` serving and redirects, browser checks | `web/inbox/*`, `scripts/assets-build.ts` |
| **B192h** | `inbox/` in backup, verify, restore and the deleted-project archive | `src/backup/*`, `src/projects/deleted.ts` |
| **B192i** | Keeping delivered originals in S3 for a time, repair from them, ownership checks after a restore ([D211](09-decisions.md#d211-temporary-retention-of-delivered-originals-in-s3-owner-2026-12-22)) | `src/intake/*`, `src/inbox/store.ts` |
| **B192g** | Setup guide, compiled-binary end-to-end test, final documentation | `docs/operations.md`, `test/inbox/acceptance.test.ts` |

### As built (B192g)

- **Guide:** [Inbox: receiving mail and 1:1 email](../operations.md#inbox-receiving-mail-and-11-email). It starts with every change in AWS, in DNS, at the old host and here, numbered, each with its way back, so an owner can approve them before anyone starts. It never uses a backup to undo a move, because that would take back every project.
- **End to end:** `test/inbox/acceptance.test.ts` drives the compiled executable: mail arrives, a device is notified, an answer with a file goes out, the reply joins the conversation, and old mail is imported. S3, SNS, SMTP, IMAP and the push service are local stand-ins, and the test runs in a network namespace that has only loopback (`test/loopback-only.ts`).
- **Upgrade:** the release gate's [upgrade check](../briefs/B100.md#steps) fills three projects with the previous release. Two have mailboxes and one has none. It compares the inbox API answers and downloadable files, then exercises the inbox on the original directory and after releasing a restored backup's hold (`test/release/upgrade-check.ts`, `test/release/upgrade-inbox.ts`).
- **Not tested:** real AWS, DNS, mail hosts, push services and phones.

## Offline domain preflight

An instance operator with local read access to a complete backup can run
`iglo.email inbox domain-preflight --backup <whole-backup>`. Keep the backup stationary and private.
Use a matching project schema and an instance schema (7, 8 or 9) known to the executable.
Schema 9 requires an empty generation table and no instance mailboxes or messages. A marked
generation is outside this diagnostic even if legacy tables remain. The command runs before server startup, reads only the
given directory, and uses no API token, network, migration, or mapping table. It rejects live layouts,
single-project snapshots, journal companions, WAL headers, released holds, schema differences,
broken foreign keys and failures of whole-backup verification, including missing media and damaged
inbox files. Failure exits 1 with a generic error and no partial JSON. The operator supplies a trusted,
consistent backup. These checks cannot authenticate its origin or prove that separately captured
databases represent the same instant.

Success exits 0 and prints one JSON object. Treat the report as private. Project slugs identify
**where rows are stored**. A normalized ASCII domain may appear in several projects. Nothing assigns
ownership, chooses a default project, grants access or decides that a migration is safe.

- Each project lists current mailbox addresses, aliases and catch-all registrations as counts per
  domain. It also includes historical domains evidenced by messages. HTTP hosts and the primary
  project have no role. Only exact host names qualify. Rule prefixes such as `*.` fail the check.
- A native outbound row has the generated dedupe key `sent:<its own UUID>`. Its sender must be a
  valid local address still registered to that mailbox. Only independent messages with no source
  kind, source message, identity key or replay qualify. A reply, forward, resend or removed alias
  cannot establish a domain from its From alone. Legacy intake copies require a project slug.
- Project `intake` joins retained copies by project, mailbox UUID, message UUID and source digest.
  `tombstonedCopies` have a mailbox deletion marker for that digest. `missingCopies` lack a surviving
  mailbox or message. `sourceMismatches` have no corresponding replay. `linkedCopies` have a replay,
  with `distinctOriginals` counting distinct byte digests across those links. `duplicateCopies` are
  links to a later, different original deduplicated into the same message. Their domains never
  transfer to the stored original. The first mailbox replay identifies the stored bytes. Backup
  verification separately checks the compressed file. Top-level `unmatchedCopies` counts references
  to projects absent from this backup.
- Among linked copies, `signedRecipients` counts distinct served addresses per copy also present
  in the SNS envelope, including separate aliases and tagged recipients. `signedReceipts` counts
  distinct notices with such a match. `upgradedCopies` had a sweep before SNS. `sweepCopies` still
  have only sweep evidence. Only byte-exact links contribute to a domain's `signedMatches`, once
  per message per distinct matched domain, including ambiguous matches and late SNS notices.
  This measure overlaps unresolved mail. A received message counts toward a domain's message
  totals only with one matched domain, all served addresses matched, no sweep history and no
  failed copy repair on those exact links. The receipt must be delivered or kept, with known
  arrival, no discard, no remaining recipients or review and no pending scan. Every signed envelope
  recipient must appear among the served addresses across all copies, even when the remaining list
  is empty. No RFC Message-ID join, visible recipients, inbound
  sender, body, mailbox fallback or `delivered_to` supplies evidence.
- `unresolved.reasons` partitions unresolved messages in priority order. `importedSent` covers
  outbound imports. `unverifiedOutbound` covers other outbound rows without verified evidence. `noRetainedCopy` includes inbound imports and expired or cleared intake.
  The store has no durable inbound import marker. `sourceMismatch` means no byte-exact link.
  `multipleSignedDomains` preserves ambiguity even
  within one mailbox. `snsAfterSweep` means the notice replaced a sweep envelope. `sweep` includes
  sweep-only delivery. `unmatchedCopy` covers missing or unmatched served addresses and failed
  repairs. `incompleteReceipt` covers unfinished, discarded or uncertain routing.
  Project `imports` counts retained jobs and sums their reported imports, independent of surviving mail.
- Status, unread and attachment counts and attachment bytes follow each message. Thread counts,
  folders and stars count distinct conversations containing those messages in each bucket. A thread
  can occur in several buckets. `crossDomainThreads` counts conversations with at least two distinct
  compose or signed match domains, including a single multi-domain delivery. Unresolved mail can hide
  further overlap. The report inventories surviving rows only. It cannot reconstruct erased routing,
  deleted originals, historical ownership or receipt-time permissions.

### Offline generation boundary

`src/backup/generation.ts` takes a stopped legacy directory, a separate sealed
whole backup and a JSON plan. The dry run reads immutable snapshots. It
binds approval to the plan, source and backup fingerprints. A read-only
backup can leave a zero-length WAL and its shared-memory index. Only validated private pairs beside generation databases are excluded
from the fingerprint. Pending WAL frames and rollback journals block migration.
The existing instance lock excludes writers. A second lock in the sibling
`.inbox-migration` directory stays fixed across the exchange.

Preparation rehearses the backup, applies the explicit complete mapping
plan to a private copy, copies and verifies mail, cleans the staged projects
and returns a digest for separate approval. Any primary retirement needs its
own matching archive and external review. The runner checks the new whole
backup and calls the required smoke adapter on an isolated held copy.
A synchronized publication record precedes Linux `RENAME_EXCHANGE`.
The `.inbox-generation` sibling then contains the original. Startup under
the shared writer lock finishes interrupted exchanges using both digests
and records opening before permitting writes. Rollback requires the matching
previous binary and stops being available on opening. The operator must
start that binary after rollback. Hold release remains a separate stopped
operation. The [operator CLI](../inbox-migration.md) requires separate preparation
and publication approvals. No migration runs automatically.
See [storage measurements](../perf/inbox-generation.md).
