// The request and response shapes of the inbox API (docs/design/16-inbox.md, sections 7 to 9),
// shared by the server and web/inbox. Types only, no imports.
//
// Answers are `{ "data": T }` (`Envelope`), errors `{ "message", "code" }` (`ApiFailure`). Times are
// ISO 8601 in UTC. Names, subjects and filenames are plain text, already without control and
// bidirectional override characters. Paths below are relative to the project mount
// (`/api/inbox` or `/api/instance/inbox/projects/:slug`) unless they start with `/api`.

export interface Envelope<T> {
  readonly data: T;
}

export interface ApiFailure {
  readonly message: string;
  readonly code: string;
}

export interface Address {
  /** Empty when the message gave none. */
  readonly name: string;
  readonly address: string;
}

// Mailboxes: GET, POST /mailboxes; PUT, DELETE /mailboxes/:uuid[?delete_mail=true]

export interface Mailbox {
  readonly uuid: string;
  readonly address: string;
  readonly display_name: string;
  readonly signature_html: string;
  readonly is_default: boolean;
  /** The mailbox takes mail to every other address at this domain. */
  readonly catch_all_domain: string | null;
  readonly aliases: ReadonlyArray<Alias>;
  /** Unread threads in the inbox. */
  readonly unread_count: number;
  /** All stored threads: deleting a mailbox that has any needs `delete_mail=true`, else 409. */
  readonly thread_count: number;
}

export interface Alias {
  readonly address: string;
  readonly display_name: string;
}

/**
 * The body of POST and PUT. A PUT changes only the fields it names; `aliases` replaces the list.
 * `address` is required by POST and cannot change. On the project mount POST, and a PUT that changes
 * `aliases` or `catch_all_domain`, are 403. An address another mailbox holds is 409.
 */
export interface MailboxInput {
  readonly address?: string;
  readonly display_name?: string;
  readonly signature_html?: string;
  readonly is_default?: boolean;
  readonly catch_all_domain?: string | null;
  readonly aliases?: ReadonlyArray<Alias>;
}

// Threads: GET /threads, GET /threads/:uuid, PATCH /threads, DELETE /threads

export type Folder = "inbox" | "archive" | "spam" | "trash";
export type View = Folder | "sent" | "drafts" | "starred";

/** The query of GET /threads. Every field is optional. */
export interface ThreadQuery {
  /** A mailbox uuid. Without it, every mailbox of the project. */
  readonly mailbox?: string;
  /** With mailbox: the delivery address or sender, or @domain for all its addresses. */
  readonly identity?: string;
  /** Default `inbox`; with `q` and no view, every folder but spam and trash. */
  readonly view?: View;
  readonly q?: string;
  /** `next` of the previous page. */
  readonly before?: string;
  /** 1 to 100, default 50. */
  readonly limit?: number;
}

export interface ThreadPage {
  /** Newest `last_message_at` first. */
  readonly threads: ReadonlyArray<ThreadSummary>;
  /** An opaque cursor; null on the last page. */
  readonly next: string | null;
}

export interface ThreadSummary {
  readonly uuid: string;
  readonly mailbox_uuid: string;
  readonly subject: string;
  readonly snippet: string;
  /** Who wrote, in order of their first message, at most 10, the mailbox itself included. */
  readonly participants: ReadonlyArray<Address>;
  /** Whom the newest sent message went to (`To`), at most 10; empty when none was sent. */
  readonly recipients: ReadonlyArray<Address>;
  readonly folder: Folder;
  readonly unread_count: number;
  readonly is_starred: boolean;
  /** Drafts are not counted. */
  readonly message_count: number;
  readonly has_attachments: boolean;
  readonly last_message_at: string;
  /**
   * The newest draft in the thread. The `drafts` view has one row per draft instead: there
   * `draft_uuid` is that draft, and `recipients`, `subject`, `snippet`, `has_attachments` and
   * `last_message_at` are its own.
   */
  readonly draft_uuid: string | null;
  /**
   * What is wrong with the thread's newest sent message. `refused`: it was sent, but the mail
   * server turned down some of its recipients.
   */
  readonly send_problem: "failed" | "unknown" | "bounced" | "refused" | null;
}

export interface Thread extends ThreadSummary {
  /** Oldest first, drafts included. */
  readonly messages: ReadonlyArray<Message>;
}

export type MessageStatus =
  | "received"
  | "draft"
  | "sending"
  | "sent"
  /** The server may have accepted it. Never sent again without the user asking. */
  | "unknown"
  | "failed"
  | "bounced";

/** A message without its body, which `GET /messages/:uuid/document` renders. */
export interface Message {
  readonly uuid: string;
  readonly thread_uuid: string;
  readonly mailbox_uuid: string;
  readonly direction: "inbound" | "outbound";
  readonly status: MessageStatus;
  /**
   * In words for the user: why a message `failed`, or one line (`\n`) for each recipient it
   * `bounced` for. A `sent` message has lines too when a recipient's server had a temporary problem
   * or a recipient reported it as spam.
   */
  readonly status_detail: string;
  /** Recipients the server refused one by one, with its reply, whatever became of the message. */
  readonly refused: ReadonlyArray<RefusedRecipient>;
  readonly is_read: boolean;
  readonly from: Address;
  readonly to: ReadonlyArray<Address>;
  readonly cc: ReadonlyArray<Address>;
  readonly bcc: ReadonlyArray<Address>;
  readonly reply_to: ReadonlyArray<Address>;
  /** Resolved delivery address or IMAP reply default. Empty for outbound mail. */
  readonly delivered_to: string;
  readonly subject: string;
  readonly snippet: string;
  readonly message_at: string;
  /** Whether "Show images" would load anything. */
  readonly has_remote_images: boolean;
  /** Who sent it, as far as that can be told. */
  readonly sender: SenderReport;
  /** SES found a virus: attachments and the raw source answer 403. */
  readonly has_virus: boolean;
  /**
   * An enforced dangerous-attachment hit (#407) filed this message in spam and blocks its
   * downloads: attachments and the raw source answer 403, as for a virus, under this separate
   * flag. A shadow hit alone leaves it false and downloads normal.
   */
  readonly has_dangerous_attachment: boolean;
  /** Antispam rule hits recorded at delivery, oldest first. Empty when no rule fired. */
  readonly filter_hits: ReadonlyArray<FilterHit>;
  /** Without the inline images the document embeds. */
  readonly attachments: ReadonlyArray<Attachment>;
  /** The draft "Send again" already made from this message and that is not sent yet. */
  readonly resend_draft_uuid: string | null;
  /**
   * The revision of the draft that was submitted, whatever became of the message: whoever asks again
   * or lost the answer can tell whether it was their version. Null for a draft and received mail.
   */
  readonly sent_revision: number | null;
}

/**
 * What the checks tell about the address a message shows as its sender.
 * - `forged`: DMARC failed, and the domain asks to refuse such mail or the server may not send for it.
 * - `suspicious`: the name shows a brand or an address that the real address does not belong to.
 * - `unverified`: a check failed, or none gave a result that counts.
 * - `unconfirmed`: nothing failed, but DMARC gave no result, so the address is not proven.
 * - `verified`: DMARC passed and the From field is exactly one address: the mail is from `domain`. That says nothing about its intentions.
 * - `unchecked`: no checks came with it, as for imported mail.
 */
export interface SenderReport {
  readonly level: "forged" | "suspicious" | "unverified" | "unconfirmed" | "verified" | "unchecked";
  /** The domain of the address shown, in ASCII; empty without one. */
  readonly domain: string;
  readonly spf: SenderCheckResult;
  readonly dkim: SenderCheckResult;
  readonly dmarc: SenderCheckResult;
  /** The brand or the address the name shows although the message is from elsewhere. */
  readonly claims: string | null;
  /** Its From field can't be read as exactly one address, so DMARC may have judged another. */
  readonly unclear_sender: boolean;
  /** Where answers go, when that is another site. */
  readonly reply_to: string | null;
}
export type SenderCheckResult = "pass" | "fail" | "none";

/** GET /messages/:uuid/links: where the links of a message really lead. */
export interface MessageLinks {
  /** Every host, the most linked first. */
  readonly hosts: ReadonlyArray<{ readonly host: string; readonly count: number }>;
  /** Links whose words name one site while they lead to another. */
  readonly disguised: ReadonlyArray<{ readonly shown: string; readonly host: string }>;
}

export interface RefusedRecipient {
  readonly address: string;
  readonly reason: string;
}

/**
 * One antispam rule hit recorded on a received message (#401). `action` is what the rule would do:
 * `spam`, or `archive-no-push`. In `shadow` mode the hit changed nothing — the folder and push are
 * the message's own `folder` and unread state; in `enforce` mode `action` is what delivery did.
 */
export interface FilterHit {
  readonly rule: string;
  readonly mode: "shadow" | "enforce";
  readonly action: "spam" | "archive-no-push";
  readonly reason: string;
  readonly at: string;
}

/** One recorded hit with the message it is on: the owner's list for judging a rule (#401). */
export interface FilterHitEntry extends FilterHit {
  readonly id: number;
  readonly message_uuid: string;
  readonly thread_uuid: string;
  readonly folder: Folder;
  readonly from: Address;
  readonly subject: string;
}

/** How one rule has done: its hits by mode, and the hits whose mail is now in inbox or archive. */
export interface FilterRuleCount {
  readonly rule: string;
  readonly shadow: number;
  readonly enforce: number;
  readonly kept: number;
  readonly last_at: string;
}

/** GET /api/instance/inbox/filter-hits?rule=&before= : the newest hits first, a page at a time. */
export interface FilterHitPage {
  readonly rules: ReadonlyArray<FilterRuleCount>;
  readonly hits: ReadonlyArray<FilterHitEntry>;
  /** Pass as `before` for the next page; null on the last one. */
  readonly next: number | null;
}

export interface Attachment {
  readonly uuid: string;
  readonly filename: string;
  readonly content_type: string;
  readonly size: number;
}

/** A message as a page showed it. Whatever makes one unread again changes its status or `refused`. */
export interface SeenMessage {
  readonly uuid: string;
  readonly status: MessageStatus;
  /** How many recipients it said were refused. */
  readonly refused: number;
}

/** PATCH /threads, 1 to 200 uuids. "Report spam" is `spam`, "Not spam" and restore are `inbox`. */
export interface ThreadsPatch {
  readonly uuids: ReadonlyArray<string>;
  /** false marks the newest received message unread. */
  readonly read?: boolean;
  /** With `read: true`: marks only these messages, and only those that are still as they were seen. */
  readonly seen?: ReadonlyArray<SeenMessage>;
  readonly starred?: boolean;
  readonly folder?: Folder;
}

/** DELETE /threads, 1 to 200 uuids, each in trash or spam. */
export interface ThreadsDelete {
  readonly uuids: ReadonlyArray<string>;
}

/** Answer of PATCH and DELETE /threads. Unknown uuids are not an error. */
export interface ThreadsChanged {
  readonly changed: number;
}

/**
 * POST /threads/report-spam-sender (#404): move every visible inbox/archive conversation with an
 * inbound header From matching the sender — the exact `address`, or every address at the exact
 * `domain` (never a subdomain) — to spam, through the same patch a thread move takes, in batches
 * of 200. `mailbox` (a mailbox uuid) narrows the mount's scope to that mailbox. With
 * `preview: true` nothing moves and the answer counts the matching conversations instead.
 */
export interface ReportSpamFromSender {
  readonly kind: SenderBlockKind;
  readonly value: string;
  readonly mailbox?: string;
  readonly preview?: boolean;
}

/** Preview answer of POST /threads/report-spam-sender: conversations the action would move. */
export interface ReportSpamFromSenderPreview {
  readonly threads: number;
}

/** Answer of POST /threads/report-spam-sender, in conversations. */
export interface ReportSpamFromSenderResult {
  /** Conversations moved to spam. */
  readonly moved: number;
  /** Matching conversations left in place because they changed under the action. */
  readonly skipped: number;
}

/**
 * POST /retro-sweep/preview and the `rules` of POST /retro-sweep/apply (#405): the antispam rule
 * ids to judge stored inbox/archive mail against, now. Absent means every rule that can be
 * evaluated on stored mail; the delivery mode in `inbox.filter.rules` does not gate the sweep —
 * choosing a rule here is the operator's explicit decision for history. Rules that cannot be
 * judged from stored data (`volume-address`, `volume-domain`, `bulk-archive`) are never
 * evaluated: preview answers them under `skipped_rules` with the reason, apply ignores them.
 * An unknown rule id is 400.
 */
export interface RetroSweepPreviewInput {
  readonly rules?: ReadonlyArray<string>;
}

/** POST /retro-sweep/apply (#405): re-judge these conversations now and move the still-matching ones to spam. */
export interface RetroSweepApplyInput {
  /** Conversation uuids, at most 10,000; they are moved in batches of 200. */
  readonly threads: ReadonlyArray<string>;
  readonly rules?: ReadonlyArray<string>;
}

/** One conversation a retro-sweep preview would move (#405), with the messages that match. */
export interface RetroSweepHit {
  readonly thread_uuid: string;
  /** The matching inbound messages, oldest first. In shared mode exactly these move. */
  readonly message_uuids: ReadonlyArray<string>;
  /** The sender of the oldest matching message. */
  readonly sender: Address;
  /** The subject of the oldest matching message. */
  readonly subject: string;
  /** The date of the oldest matching message. */
  readonly message_at: string;
  /** Every requested rule that fired on any of the matching messages, in registry order. */
  readonly rule_ids: ReadonlyArray<string>;
}

/** A rule a retro-sweep was asked for but cannot judge on stored mail (#405), with why. */
export interface RetroSweepSkippedRule {
  readonly rule: string;
  readonly reason: string;
}

/** Answer of POST /retro-sweep/preview (#405): hits newest first, and the rules it could not run. */
export interface RetroSweepPreview {
  readonly hits: ReadonlyArray<RetroSweepHit>;
  readonly skipped_rules: ReadonlyArray<RetroSweepSkippedRule>;
}

/** Answer of POST /retro-sweep/apply (#405), in conversations. */
export interface RetroSweepResult {
  /** Conversations moved to spam (in shared mode, conversations with at least one message moved). */
  readonly moved: number;
  /** Requested conversations left in place: no longer matching, draft-protected, out of scope, or mixed in legacy mode. */
  readonly skipped: number;
  /** The mixed legacy conversations inside `skipped`: only some inbound messages matched, so nothing moved. */
  readonly skipped_mixed: number;
}

// Messages: GET /messages/:uuid/{document,quote,raw}, GET /attachments/:uuid,
// POST /messages/:uuid/resend (answers a Draft)

/**
 * GET /messages/:uuid/quote: sanitized, without remote images, wrapper or attribution line, and
 * without `data-quote` and `data-signature`. The app puts it, unchanged, into a last
 * `<div data-quote="">` of the draft's `html`, which the server keeps, with `colspan` and `rowspan`.
 */
export interface Quote {
  readonly html: string;
}

/**
 * What the document's script posts to its parent, at load and whenever the height changes. The app
 * takes it only from that frame's window and bounds `height` (CSS pixels).
 */
export interface FrameMessage {
  readonly type: "iglo-inbox-height";
  readonly height: number;
  /** Loaded, and nothing in it takes up any height. */
  readonly blank: boolean;
}

// Drafts: POST /drafts; GET, PUT, DELETE /drafts/:uuid; PUT, DELETE /drafts/:uuid/attachments/:uuid.
// The app chooses an attachment's uuid. PUT (multipart, field `file`) answers the Attachment, also when
// repeated: the first file stays. DELETE ends the uuid for this draft, even when nothing was uploaded
// yet. PUT with a removed uuid, or one of another message, is 409.
// POST /drafts/:uuid/send (answers the Message, in whatever state it reached)

export interface DraftFields {
  /** The mailbox's uuid. */
  readonly mailbox: string;
  /** The mailbox's own address or one of its aliases; the server adds the display name. */
  readonly from: string;
  /** Unfinished addresses are kept as typed; only sending refuses them. */
  readonly to: ReadonlyArray<Address>;
  readonly cc: ReadonlyArray<Address>;
  readonly bcc: ReadonlyArray<Address>;
  readonly subject: string;
  readonly html: string;
}

/** At most one of the two message fields. A forward copies the original's attachments. */
export interface DraftCreate extends DraftFields {
  /**
   * A uuid the client picks, so a POST repeated after a lost answer returns the draft it already
   * made, unchanged, instead of a second one. The server picks one when it is absent.
   */
  readonly uuid?: string;
  readonly reply_to_message?: string;
  readonly forward_message?: string;
}

/** PUT /drafts/:uuid. `revision` is the one last read; a stale one is 409 and changes nothing. */
export interface DraftUpdate extends DraftFields {
  readonly revision: number;
}

/**
 * POST /drafts/:uuid/send and DELETE /drafts/:uuid: exactly what the user saw. 409 and nothing sent
 * or deleted when the draft's revision or its set of attachments differs. A draft that is gone or no
 * longer a draft cannot be deleted (404). For sending, once the draft is no longer a draft, a repeated call answers
 * the message in its current state, whatever the body says, and never sends again.
 */
export interface DraftSend {
  readonly revision: number;
  /** The uuids of the draft's attachments, in any order. */
  readonly attachments: ReadonlyArray<string>;
}

/** 404 once the draft is sent or deleted. */
export interface Draft extends DraftFields {
  readonly uuid: string;
  readonly thread_uuid: string;
  /** Goes up with every PUT. Attachment calls leave it alone. */
  readonly revision: number;
  readonly reply_to_message: string | null;
  readonly forward_message: string | null;
  readonly attachments: ReadonlyArray<Attachment>;
  readonly updated_at: string;
}

// GET /contacts?q=&mailbox=&limit= answers Address[], most recent first: seen and trusted alike.
//
// Sender trust tiers (#400), per mailbox and address: `trusted` when the user marked the sender
// always-allow (`manual`) or history earns it (`derived`: mail sent to the address, an answer in
// a thread from them, or a starred thread from them), `seen` when they only ever wrote to us,
// `unknown` when there is no contact row at all. GET /contacts/trust?mailbox=&address= answers a
// SenderTrust; POST /contacts/trust sets or clears only the manual mark, so clearing it leaves a
// sender with history trusted and one without back at `seen`.
export type SenderTier = "trusted" | "seen" | "unknown";

export interface SenderTrust {
  readonly address: string;
  readonly tier: SenderTier;
  /** The user marked this sender always-allow themselves. */
  readonly manual: boolean;
  /** Sent mail, an answered thread or a starred thread from this sender makes it true. */
  readonly derived: boolean;
}

export interface SenderTrustInput {
  /** The mailbox uuid the mark belongs to. */
  readonly mailbox: string;
  readonly address: string;
  readonly trusted: boolean;
  /** The sender's display name, when the caller knows one (a thread's sender). */
  readonly name?: string;
}

// Import: POST /import/imap (answers an ImportJob), GET /import/jobs (ImportJob[], newest 20 first),
// GET /import/jobs/:uuid, DELETE /import/jobs/:uuid (cancels, answers the job)

export interface ImapImportInput {
  /** The mailbox's uuid. */
  readonly mailbox: string;
  readonly host: string;
  /** Default 993. Always TLS. */
  readonly port?: number;
  readonly username: string;
  readonly password: string;
  /** Folders that are skipped by default. */
  readonly include?: ReadonlyArray<"drafts">;
}

export interface ImportJob {
  readonly notice?: string;
  readonly uuid: string;
  readonly mailbox_uuid: string;
  readonly status: "running" | "completed" | "failed" | "cancelled";
  readonly host: string;
  readonly username: string;
  readonly folders: ReadonlyArray<ImportFolder>;
  /** Selectable folders excluded by the import options. */
  readonly skipped_folders: ReadonlyArray<string>;
  /** Excluded messages in scanned folders, counted in processed. */
  readonly skipped: number;
  readonly imported: number;
  /** Previously processed, including copies permanently deleted here. */
  readonly duplicates: number;
  readonly failed: number;
  /** The first 100 messages that failed. */
  readonly failures: ReadonlyArray<{
    readonly folder: string;
    readonly uid: number;
    readonly reason: string;
  }>;
  /** Why the job `failed`, one of a fixed set of texts. */
  readonly error: string;
  readonly created_at: string;
  readonly finished_at: string | null;
}

export interface ImportFolder {
  readonly skipped?: number;
  readonly skip_reason?: string;
  readonly error?: string;
  readonly name: string;
  /** Null until the folder is opened. */
  readonly total: number | null;
  /** Imported, duplicate, skipped and failed together. */
  readonly processed: number;
}

// Instance only: GET /api/instance/inbox/summary

export interface InboxSummary {
  /** `inbox.enabled` with a topic and a bucket: mail can arrive. */
  readonly receiving: boolean;
  /** Unread threads in every project's inboxes: the app badge. */
  readonly unread: number;
  /** Every project, also one without a mailbox. */
  readonly projects: ReadonlyArray<ProjectSummary>;
  /** The newest unread inbox threads across projects, at most 20. */
  readonly threads: ReadonlyArray<ProjectThread>;
  /** Pending for at least ten minutes, retried or failed, including missing and unsafe objects. */
  readonly waiting: number;
  readonly unrouted: number;
  readonly kept: number;
}

export interface ProjectSummary {
  readonly slug: string;
  readonly name: string;
  readonly unread: number;
  /** Changes whenever a thread or message of the project does, so the app knows to refetch. */
  readonly version: string;
}

export interface ProjectThread extends ThreadSummary {
  readonly project: string;
}

// Instance only: GET /api/instance/inbox/unrouted (UnroutedMessage[], newest first),
// POST …/unrouted/:id (route it again, answers UnroutedRetry), DELETE …/unrouted/:id (discard, 204)

/**
 * In `reason` when an address changed hands after the message arrived: it waits
 * until a mailbox takes the address and someone retries. Adding the address doesn't release it.
 */
export const ADDRESS_MOVED =
  "Address ownership may have changed since this message arrived. Check the recipients before retrying.";

export interface UnroutedMessage {
  /** From the checks alone: the original is not read for the list. `unchecked` for swept mail. */
  readonly sender: SenderReport;
  readonly id: number;
  readonly from: Address;
  readonly subject: string;
  readonly reason?: string;
  /** Recipients without a mailbox or awaiting operator review. */
  readonly recipients: ReadonlyArray<string>;
  readonly received_at: string;
}

// GET /api/instance/inbox/waiting, DELETE …/waiting/:id (stop trying, 204).
export interface WaitingMessage {
  readonly id: number;
  readonly ses_id: string;
  readonly recipients: ReadonlyArray<string>;
  readonly received_at: string;
  readonly reason: string;
  /** POST …/unrouted/:id retries a failed repair of a retained original. */
  readonly retry_repair: boolean;
  /** True only when dismissal explicitly discards a headerless object from S3. */
  readonly delete_from_s3: boolean;
  readonly dismiss_label: "Delete original from S3" | "Dismiss";
}

export interface UnroutedRetry {
  readonly delivered: boolean;
}

// Instance only: GET, POST /api/instance/inbox/sender-blocks, DELETE …/sender-blocks/:id (#399, #402, retroaction #398).
// A block drops matching inbound copies in intake, before delivery: the message never reaches a
// mailbox, so nothing is shown, pushed or filtered. A mute (#402) instead delivers the copy to the
// archive folder with no push, whatever the SES spam verdict said (a virus FAIL still files spam).
// `scope_id` is the project slug for a project rule, the mailbox uuid for a mailbox rule and empty
// for an instance rule. A `domain` rule matches that exact domain only, never a subdomain. A block
// and a mute for the same sender at the same scope coexist; the block wins. `hits` counts journal
// entries still kept (90 days); the journal itself is metadata only.

export type SenderBlockScope = "instance" | "project" | "mailbox";
export type SenderBlockKind = "address" | "domain";
/** `block` drops the copy in intake (#399); `mute` archives it without push (#402). Defaults to `block`. */
export type SenderBlockAction = "block" | "mute";

export interface SenderBlock {
  readonly id: number;
  readonly scope_kind: SenderBlockScope;
  readonly scope_id: string;
  readonly kind: SenderBlockKind;
  /** Normalized: a lowercased address, or a lowercased domain for a domain rule. */
  readonly value: string;
  readonly action: SenderBlockAction;
  /** UUID of the message the rule was created from, when known. */
  readonly source_message: string;
  readonly expires_at: string | null;
  readonly created_at: string;
  readonly hits: number;
}

/**
 * Where a block's retroactive pass (#398) puts existing conversations from the sender: `spam`
 * (the app's default when retroaction is chosen), `trash`, or `delete` (delete forever).
 * Blocks only — a mute with a retroactive target is refused (400).
 */
export type SenderBlockRetroactive = "spam" | "trash" | "delete";

/** What a retroactive pass did, in conversations. `skipped` counts matching conversations left
 * in place (a draft protects one from `delete`; a conversation still being sent is left too). */
export interface SenderBlockRetroactiveResult {
  /** Conversations moved to spam or trash. Zero for `delete`, whose count is `deleted`. */
  readonly moved: number;
  /** Conversations deleted forever. Zero unless the target was `delete`. */
  readonly deleted: number;
  readonly skipped: number;
}

// Spam samples (#403): what a manual "Report spam" taught the inbox. One row per distinct
// template — the sender address and its domain, the normalized subject (the threading
// normalization, reply prefixes stripped) and the hash of the normalized body text (empty when
// the message had no text). `hits` and `last_hit_at` count later deliveries the
// `spam-memory` rule matched. GET /spam-samples answers SpamSample[] (newest first, at most
// 500); DELETE /spam-samples/:id (204) removes one. In shared mode the table is the instance
// database's and matching is instance-wide, but listing and forgetting are the owner mount's
// alone (#403 review, like sender-blocks) — no project mount serves them there. In legacy
// mode the table is the project's own database and its mounts list and forget its samples.

export interface SpamSample {
  readonly id: number;
  /** The reported sender's normalized address, its domain in ASCII form. */
  readonly address: string;
  readonly domain: string;
  /** The normalized subject: reply prefixes stripped, whitespace folded, lowercased. */
  readonly subject: string;
  /** SHA-256 hex of the normalized text (trimmed, whitespace folded, lowercased, capped); empty when the message had no text. */
  readonly body_hash: string;
  /** Later deliveries matched against this sample. */
  readonly hits: number;
  readonly last_hit_at: string | null;
  readonly created_at: string;
}

/** One delivery matched a stored sample (#403): what matched, and the rule's reason for it. */
export interface SpamSampleMatch {
  readonly sample: SpamSample;
  /** The sender address itself matched; otherwise only its domain did. */
  readonly address: boolean;
  /** The body hash matched; otherwise the subject did. */
  readonly body: boolean;
  readonly reason: string;
}

/** POST /api/instance/inbox/sender-blocks answers the rule plus what retroaction did, when asked. */
export interface SenderBlockCreated extends SenderBlock {
  readonly retroactive_result: SenderBlockRetroactiveResult | null;
}

export interface SenderBlockInput {
  readonly kind: SenderBlockKind;
  readonly value: string;
  /** `block` (default) drops matching copies; `mute` archives them without push. */
  readonly action?: SenderBlockAction;
  /** Defaults to `instance`. */
  readonly scope_kind?: SenderBlockScope;
  /** Project slug or mailbox uuid; required unless the scope is `instance`. */
  readonly scope_id?: string;
  readonly source_message?: string;
  readonly expires_at?: string | null;
  /**
   * Also apply this block to existing inbox/archive conversations from the sender (#398).
   * Absent (or `none`, accepted by the API) leaves history untouched, as before #398.
   * Re-posting an existing rule with a target runs the same pass again.
   */
  readonly retroactive?: SenderBlockRetroactive;
}

// Instance only: GET /api/instance/inbox/unrouted/:id (UnroutedPreview), so undelivered mail can be
// read before it is routed or discarded. The document and the raw source are at
// …/unrouted/:id/document and …/unrouted/:id/raw, its links (MessageLinks) at …/unrouted/:id/links, as for a delivered message.

export interface UnroutedAttachment {
  readonly filename: string;
  readonly content_type: string;
  readonly size: number;
}

/** What reading an undelivered message warns about, and what it carries. Attachments are named, not served. */
export interface UnroutedPreview {
  readonly sender: SenderReport;
  /** SES found a virus: the raw source answers 403, as for a delivered message. */
  readonly has_virus: boolean;
  /** Whether "Show images" would load anything. */
  readonly has_remote_images: boolean;
  readonly attachments: ReadonlyArray<UnroutedAttachment>;
}

// Instance only: GET /api/instance/push/key, GET and POST /api/instance/push/subscriptions,
// DELETE …/subscriptions/:uuid (204), POST …/subscriptions/:uuid/test (answers PushTest)

export interface PushKey {
  /** The VAPID public key, base64url, as `applicationServerKey` takes it. */
  readonly public_key: string;
}

/**
 * POST answers the PushSubscriptionRecord. It is an upsert by `endpoint`, unless `refresh` is set:
 * the app sends its subscription at each start, which also tells it which record is this device.
 */
export interface PushSubscriptionInput {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
  /** "Safari on iPhone". */
  readonly label: string;
  /** The endpoint the browser replaced: its record is updated instead of adding one. */
  readonly old_endpoint?: string;
  /**
   * Set by the sync at start: refresh a record the server still has. 404, with nothing added or
   * changed, when it knows neither endpoint or a record under either was made with another server
   * key. Absent when the person turns notifications on.
   */
  readonly refresh?: true;
}

/** POST /api/instance/logout. */
export interface SignOutInput {
  /** The uuid of the push record of the device that signs out. */
  readonly push_subscription: string;
}

export interface PushSubscriptionRecord {
  readonly uuid: string;
  readonly label: string;
  readonly created_at: string;
  readonly last_success_at: string | null;
  readonly last_error: string | null;
}

export interface PushTest {
  /** Whether the browser's push service accepted it. */
  readonly accepted: boolean;
  readonly error: string | null;
}

/** The decrypted push message the service worker receives. */
export interface PushPayload {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  /** A path on the instance host: `/_/inbox/<slug>/t/<thread uuid>`. */
  readonly url: string;
  /** The message uuid: a repeat replaces the notification. */
  readonly tag: string;
  /** `InboxSummary.unread` when the message was queued. */
  readonly badge: number;
}

// Instance only, on a shared inbox: GET and POST /api/instance/inbox/agent-tokens (`{ name }`),
// DELETE …/agent-tokens/:uuid (204). A token opens POST /api/instance/inbox/mcp and nothing else.

export interface AgentToken {
  readonly uuid: string;
  readonly name: string;
  readonly created_at: string;
  /** To the hour. */
  readonly last_used_at: string | null;
}

/** POST's answer: the token is shown this once and not stored. */
export interface AgentTokenCreated extends AgentToken {
  readonly token: string;
}
