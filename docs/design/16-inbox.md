# Inbox and 1:1 email

**Status: planned** ([D208](09-decisions.md#d208-business-inbox-11-mail-pwa-web-push-and-react-spa-shell-owner-2026-12-21)). Each task adds an "As built" note to the section it implements.

This document specifies how `iglo.email` adds receiving mail, per-project mailboxes, 1:1 sending, central instance notifications with PWA Web Push, a one-off IMAP importer (API + MCP + CLI), and an embedded React SPA mail client — while keeping one compiled Bun + SQLite executable and strict project isolation ([D142](09-decisions.md#d142-one-instance-serves-several-projects-owner-2026-11-23)).

## 1. Goal and phases

Replace external business mailbox providers (Zoho Mail, Gmail "Send mail as" — deprecated January 2027) with a self-hosted, zero-mailbox-subscription inbox integrated into `iglo.email`.

### Phase 1 (MVP — replace Gmail "Send as" + Zoho)
- **SES Inbound:** receive mail via AWS SES Receipt Rules (S3 temporary buffer up to 40 MB + SNS notification, plus inline SNS ≤150 KB), parse MIME, store attachments on disk, group into threads.
- **Per-project mailboxes & aliases + 1:1 sending:** compose, reply, reply-all, forward, drafts, attachments, `From` identity picker, sent folder, routed through the instance's SES configuration at transactional priority.
- **Embedded React SPA (`/inbox/*`):** adapted from `cloudflare/agentic-inbox` (Apache-2.0), built by `Bun.build` into the single executable: thread list, safe HTML viewer (sandboxed iframe + blocked remote images), TipTap composer, FTS5 search, read/unread, archive, trash, mobile-responsive layout.
- **Instance notifications + PWA Web Push:** central unread overview across projects on the instance host, plus W3C Web Push (VAPID + Service Worker + `manifest.json`) for native background notifications on Android and iOS (installed PWA) with zero third-party relays.
- **One-off IMAP importer:** exposed through HTTP API, **MCP** and CLI to migrate historical mail into a project without storing IMAP credentials.

### Phase 2 (Q1 2027 — unified email platform)
- **Subscriber context in inbox:** show matching project subscriber, lists, campaigns and sequence enrollments alongside any thread (local join in the same project DB).
- **Reply-aware automation:** replies to campaigns/sequences land in the project inbox and can stop active sequences automatically.
- **AI & MCP inbox tools:** `inbox_search`, `inbox_read_thread`, `inbox_draft_reply`, auto-draft on inbound with human-in-the-loop approval.
- **Rules & labels:** routing/filtering rules, custom labels/folders, snooze.

### Phase 3 (later)
- **Additional transport adapters:** Cloudflare Email Routing / Email Sending (once Cloudflare supports general outbound mail), or a thin local SMTP receiver posting to the same internal intake boundary.
- **Domain warming & DMARC:** ramp-up schedules in the dispatcher and DMARC aggregate report parsing.

### Non-goals (Phase 1)
- Continuous two-way IMAP sync or Zoho Mail API integration.
- Running a public port-25 SMTP MTA inside `iglo.email`.
- Calendar, CalDAV/CardDAV, Drive or booking pages.
- Multi-tenant customer billing or cross-project shared mailboxes.

## 2. Architecture and module layout

```text
src/
  inbox/
    adapter.ts        InboundMessage / OutboundMessage interfaces (SES now, Cloudflare later)
    ses-inbound.ts    SNS intake handler (reuses src/bounces/ses.ts verification) + Bun.s3 fetch & delete
    mime.ts           postal-mime wrapper, address normalization, safe preview text, attachment extraction
    threading.ts      RFC 5322 Message-ID / In-Reply-To / References + normalized subject threading
    store.ts          project DB store (mailboxes, aliases, threads, messages, attachments, FTS5)
    send.ts           1:1 MIME assembly + high-priority send through instance SES + Sent recording
    imap-import.ts    one-off imapflow importer (dedupe by Message-ID, bounded memory, no stored creds)
    routes.ts         project HTTP API (/api/inbox/*) + SPA static mount (/inbox/*)
    mcp.ts            MCP tools (Phase 1: inbox_import_imap, inbox_import_status; Phase 2: read/search/draft)
  push/
    vapid.ts          ECDSA P-256 VAPID keypair generation & JWT signing (Web Crypto)
    encrypt.ts        RFC 8291 aes128gcm payload encryption (Web Crypto)
    client.ts         direct HTTPS POST to browser push endpoints (APNs / FCM / Mozilla)
    store.ts          instance DB store (push_subscriptions, vapid_keys)
    routes.ts         instance API (/api/instance/push/*, /api/instance/inbox/summary) + sw.js / manifest.json

web/
  inbox/              React 19 + Tailwind + TipTap SPA (adapted from cloudflare/agentic-inbox)
```

- **No shared database handles** ([14-projects.md](14-projects.md#3-instance-store-and-composition)): `src/inbox/store.ts` touches only the project DB; `src/push/store.ts` touches only `instance.db`.
- **Instance → Project bridge:** the instance holds a narrow function per project (`unreadSummary(limit)` and `deliverInbound(rawMime, meta)`) — never a project `Database` handle.
- **Network calls never run inside a SQLite transaction:** S3 download, S3 delete, SES send, IMAP reads and Web Push HTTP POSTs all run outside transactions.

## 3. Data model

### 3.1 Project database (`migrations/0042_inbox.sql`)

All migrations are idempotent (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`).

- **`inbox_mailboxes`**: `id`, `uuid`, `address` (lowercased, unique), `display_name`, `signature`, `is_default`, `created_at`, `updated_at`.
- **`inbox_aliases`**: `id`, `mailbox_id` (FK), `address` (lowercased, unique), `display_name`, `created_at`.
- **`inbox_threads`**: `id`, `uuid`, `mailbox_id` (FK), `subject`, `normalized_subject`, `snippet`, `participants_json`, `folder` (`inbox` | `sent` | `archive` | `trash`), `is_unread` (0/1), `is_starred` (0/1), `message_count`, `has_attachments` (0/1), `last_message_at`, `created_at`, `updated_at`.
- **`inbox_messages`**: `id`, `uuid`, `thread_id` (FK), `mailbox_id` (FK), `direction` (`inbound` | `outbound`), `folder` (`inbox` | `sent` | `draft` | `archive` | `trash`), `rfc_message_id` (indexed, unique per mailbox when non-null for dedupe), `in_reply_to`, `references_json`, `from_address`, `from_name`, `to_json`, `cc_json`, `bcc_json`, `reply_to`, `subject`, `text_body`, `html_body`, `raw_size`, `ses_message_id`, `received_at`, `sent_at`, `created_at`.
- **`inbox_attachments`**: `id`, `uuid`, `message_id` (FK), `filename`, `content_type`, `content_id` (for inline `cid:` images), `disposition` (`attachment` | `inline`), `size`, `storage_key` (relative path under `data/projects/<slug>/inbox/`), `created_at`.
- **`inbox_messages_fts`**: SQLite FTS5 virtual table indexing `subject`, `from_address`, `from_name`, `to_json`, `text_body`, kept in sync via triggers.
- **`inbox_import_jobs`**: `id`, `uuid`, `status` (`running` | `completed` | `failed`), `host`, `folders_json`, `imported_count`, `skipped_count`, `failed_count`, `error`, `started_at`, `finished_at`. Never stores password/token.

### 3.2 Disk layout for attachments

```text
data/projects/<slug>/
  iglo-email.db
  uploads/
  stage/
  inbox/
    <message-uuid>/
      <attachment-uuid>
```

Storing attachment binaries on disk (with size caps and streaming download) keeps SQLite WAL small and fast. `iglo.email backup` includes project directories as today.

### 3.3 Instance database (`migrations/instance/0007_inbox_notifications.sql`)

- **`push_vapid_keys`**: singleton row (`id = 1`), `public_key` (base64url uncompressed P-256), `private_key_jwk` (encrypted/protected with instance secret), `subject` (`mailto:...` or instance URL), `created_at`. Auto-generated on first boot if absent.
- **`push_subscriptions`**: `id`, `uuid`, `user_id` (admin/user), `endpoint` (unique), `p256dh`, `auth`, `user_agent`, `created_at`, `last_success_at`, `failure_count`. Subscriptions returning `404` or `410` from APNs/FCM are automatically pruned.

## 4. SES Inbound pipeline

### 4.1 Route and verification
- **Route:** `POST /webhooks/service/ses/inbound` on the instance host (and unclaimed hosts, matching `/webhooks/service/ses`).
- **Settings (instance keys):**
  - `inbox.ses_inbound_enabled` (boolean, default `false`),
  - `inbox.ses_topic_arns` (list of allowed SNS topic ARNs; empty accepts nothing, matching D75),
  - `inbox.ses_s3_bucket`, `inbox.ses_s3_region`, `inbox.ses_s3_access_key`, `inbox.ses_s3_secret_key` (masked), `inbox.ses_s3_delete_after_ingest` (boolean, default `true`),
  - `inbox.max_message_bytes` (default 25 MiB, max 40 MiB).
- **SNS verification:** reuses `createSnsClient`, `parseSns`, `topicAllowed` from `src/bounces/ses.ts` (certificate signature, 1-hour max age, topic ARN allowlist, `SubscriptionConfirmation` handling).
- **Deduplication:** SNS `MessageId` is recorded in a receipt table with expiry (same at-least-once guard as `src/bounces/`), so SNS redeliveries never duplicate a message.

### 4.2 Payload retrieval (S3 buffer + inline fallback)
1. Parse the SES `Received` notification JSON (`receipt.recipients`, `receipt.action`, `mail.messageId`, `content`).
2. **Recipient routing:** match `receipt.recipients` (lowercased) against all projects' configured mailboxes and aliases (plus optional per-project catch-all domain). Each matching project receives its own independent copy. Unmatched recipients return `200` without storing (with one attention log line).
3. **Raw MIME fetch (outside any DB transaction):**
   - If `receipt.action.type === "S3"`: fetch object from S3 using `Bun.s3` (bounded by `inbox.max_message_bytes`).
   - Else if `content` is present inline (SES SNS action, ≤150 KB): decode directly.
4. **Parse & commit:** parse with `postal-mime`, write attachments to `data/projects/<slug>/inbox/<uuid>/` via staging rename, then commit thread + message + attachments + receipt key in one SQLite write transaction.
5. **Cleanup & push (after commit, outside transaction):**
   - If `inbox.ses_s3_delete_after_ingest` is enabled, delete the temporary S3 object (errors logged as attention, never fail the already-committed message; S3 bucket lifecycle rule acts as backstop).
   - Trigger Web Push notification to registered instance devices (best-effort, async, bounded timeout).

## 5. Outbound 1:1 sending

- **Identity:** user picks any `inbox_mailboxes` or `inbox_aliases` address belonging to the project.
- **Address validation:** every `To`, `Cc`, `Bcc` recipient passes `src/validation/policy.ts` ([D206](09-decisions.md#d206-address-validation-one-policy-for-every-project-instance-wide-rules-b186-owner-request-2026-12-13)).
- **Headers & threading:** sets a proper RFC 5322 `Message-ID` on the project's domain, `In-Reply-To`, and `References` when replying; supports multipart `text/plain` + `text/html` + file attachments.
- **Transport:** sent through the instance's SES SMTP pool / dispatcher with high priority (same lane as transactional mail, never delayed behind bulk campaigns).
- **Sent recording:** on successful SMTP acceptance, commit the outbound message (`folder = 'sent'`, `direction = 'outbound'`) into the existing thread (for replies/forwards) or a new thread (for compose). Drafts are saved in `inbox_messages` with `folder = 'draft'` and converted on send.
- **Deliverability hygiene:** operators should send newsletters from a subdomain (e.g. `news.example.com`) and 1:1 mail from the root domain (`example.com`), so marketing campaigns never affect personal business mail reputation.

## 6. Central instance notifications and PWA Web Push

### 6.1 Central unread overview
- `GET /api/instance/inbox/summary` (instance admin session): queries each project's narrow `unreadSummary()` service and returns:
  - total unread count,
  - per-project unread counts and project host URLs,
  - newest N unread threads across all projects (project slug, mailbox, sender, subject, snippet, timestamp, direct link to `https://<project-host>/inbox/threads/<uuid>`).
- Surfaced on the instance admin dashboard (`/admin/instance/projects`) and a dedicated `/admin/instance/inbox` view.

### 6.2 PWA & W3C Web Push (RFC 8030 / RFC 8291 / VAPID)
- **Zero third-party relays:** `iglo.email` generates an ECDSA P-256 VAPID keypair in `instance.db` and sends encrypted `aes128gcm` HTTP POSTs directly to the browser's push endpoint (`web.push.apple.com` on iOS, `fcm.googleapis.com` on Android/Chrome, Mozilla autopush on Firefox).
- **Manifest & Service Worker:**
  - `GET /inbox/manifest.webmanifest` (app name, Kropka icon, `display: "standalone"`, `start_url: "/inbox"`).
  - `GET /inbox/sw.js` (served with `Service-Worker-Allowed: /inbox`, handles `push` to show OS notification with sender/subject/project badge, and `notificationclick` to focus/open the exact thread URL).
- **Subscription API:**
  - `GET /api/instance/push/vapid-public-key`
  - `POST /api/instance/push/subscriptions`
  - `DELETE /api/instance/push/subscriptions/:uuid`
  - `POST /api/instance/push/test` (send a test notification to verify setup on phone)
- **Payload privacy:** encrypted end-to-end with the device's `p256dh` + `auth` keys; push payload contains only `{ title, body, url, project, unreadCount }` (no full message bodies).
- **Delivery:** runs in-process on a bounded concurrency queue (or lightweight loop on injected clock) with retry on transient 5xx/429 and automatic cleanup on `404`/`410`.

## 7. One-off IMAP importer (API + MCP + CLI)

- **Purpose:** migrate existing mail from Zoho Mail (or any standard IMAP server) into a project mailbox once, then turn Zoho off.
- **Entry points:**
  - HTTP API: `POST /api/inbox/import/imap` (`inbox:manage`), `GET /api/inbox/import/jobs/:uuid`
  - **MCP tools:** `inbox_import_imap`, `inbox_import_status` (registered in `src/mcp/` and OpenAPI, project-scoped)
  - CLI: `iglo.email inbox import-imap --project <slug> --mailbox <addr> --host <host> --user <user>` (password via env `IMAP_PASSWORD` or stdin prompt, never CLI args)
- **Behavior:**
  - Uses `imapflow` over TLS (`port 993`, respecting `webhooks.block_private_addresses` / private-host guard when invoked over HTTP/MCP).
  - Maps standard IMAP folders (`INBOX` → `inbox`, `\Sent` → `sent`, `\Archive` → `archive`, `\Trash` → `trash`; optional folder filter).
  - Streams messages one by one (bounded memory), parses with the exact same `mime.ts` + `threading.ts` pipeline as SES Inbound, deduplicates by `(mailbox_id, rfc_message_id)` so re-running an interrupted import is idempotent.
  - Preserves original `Date` header as `received_at`/`sent_at` and `\Seen` / `\Flagged` flags.
  - Credentials exist only in memory for the duration of the job and are never written to SQLite or logs.

## 8. Embedded React SPA UI (`web/inbox/`)

- **Base:** adapted from `cloudflare/agentic-inbox` (Apache-2.0) — React 19, Tailwind CSS, TipTap rich-text composer, Zustand, `@tanstack/react-query`, DOMPurify — with mobile responsive navigation and PWA install/push prompt inspired by `hieunc229/mailflare` (AGPL-3.0).
- **Build & embedding:** `scripts/assets-build.ts` compiles `web/inbox/src/main.tsx` + Tailwind CSS via `Bun.build` into `dist/assets/inbox/`, included in the asset manifest and embedded into the compiled executable. Zero Node.js or Next.js at runtime.
- **Routing & auth:** served at `/inbox` and `/inbox/*` on every project host. Uses the existing project admin session cookie (unauthenticated requests redirect to `/admin/login?next=/inbox`).
- **Email HTML security:**
  - HTML bodies are sanitized with DOMPurify and rendered inside a **sandboxed `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" csp="...">`** (no scripts, no same-origin access to session cookies).
  - Remote images (`http:` / `https:` in `src` and CSS `url()`) are stripped/blocked by default to prevent tracking pixels, with an explicit per-message "Load remote images" button.
  - Inline `cid:` attachments are rewritten to authenticated `/api/inbox/attachments/:uuid` URLs.
  - Attachment downloads send `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.

## 9. Security invariants

1. **No project-authored or email-authored script in any origin** (extends D200/D201): email HTML never runs in the app origin; sandboxed iframe only, strict CSP.
2. **Project isolation (D142):** a project's API/MCP token can only access mailboxes, threads, messages and attachments of its own project.
3. **Outbound policy (D206):** every 1:1 send validates all recipients through `src/validation/policy.ts`.
4. **No credentials at rest for IMAP import:** IMAP passwords/tokens are never persisted or logged.
5. **SNS authenticity (D75):** inbound SNS messages are rejected unless signature, timestamp, and `inbox.ses_topic_arns` all pass.
6. **Bounded memory & disk:** inbound message size, attachment size, IMAP stream buffers, and FTS search limits are strictly bounded.

## 10. Phase 1 task breakdown

Ordered so each slice is independently testable and reviewable under the repo's normal PR + council review workflow:

| Task | Scope | Key deliverables |
|---|---|---|
| **B192a** | Inbox schema, store, MIME parser & threading | `migrations/0042_inbox.sql`, `src/inbox/store.ts`, `src/inbox/mime.ts`, `src/inbox/threading.ts`, attachment disk storage, FTS5 search, unit & store tests |
| **B192b** | SES Inbound intake (SNS + S3 buffer) | `src/inbox/adapter.ts`, `src/inbox/ses-inbound.ts`, instance settings (`inbox.ses_*`), recipient routing across projects, `Bun.s3` fetch + auto-delete, signed SNS fixture tests |
| **B192c** | Project inbox HTTP API & 1:1 SES sending | `src/inbox/send.ts`, `src/inbox/routes.ts` (mailboxes, aliases, threads, messages, drafts, send/reply/forward, search, attachments), D206 address policy, OpenAPI entries, API contract tests |
| **B192d** | One-off IMAP importer (API + MCP + CLI) | `src/inbox/imap-import.ts`, `src/inbox/mcp.ts`, `iglo.email inbox import-imap` CLI, idempotent `Message-ID` dedupe, fake/local IMAP server tests |
| **B192e** | Instance notifications & PWA Web Push | `migrations/instance/0007_inbox_notifications.sql`, `src/push/*` (VAPID, RFC 8291 encryption, direct push client), `/api/instance/inbox/summary`, `/api/instance/push/*`, instance dashboard unread widget, `manifest.webmanifest` + `sw.js`, tests |
| **B192f** | Embedded React SPA UI (`web/inbox/`) | Adapt `cloudflare/agentic-inbox` into `web/inbox/`, wire `scripts/assets-build.ts` + licenses, sandboxed HTML viewer + tracking-pixel block, TipTap composer, mobile responsive layout + PWA push opt-in, Playwright / `agent-browser` verification |
| **B192g** | Docs, operations guide & end-to-end verification | `docs/operations.md` (AWS SES Receipt Rule + S3 lifecycle + SNS setup, VAPID/HTTPS notes, subdomain hygiene), `docs/design/07-api-and-ui.md` updates, full `scripts/verify` + e2e pass |
