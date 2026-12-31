import { asciiAddress, asciiDomain } from "@/validation/settings";
import type { RawChecks, StoredFile } from "@/inbox/files";
import { refuseWhileHeld } from "@/settings/hold";
import { hasReceipt } from "@/deliverability/reports";
import { verdicts, refused, references, addresses, downloadsBlocked } from "@/inbox/columns";
import { must } from "@/invariant";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { Clock } from "@/clock";
import { writeTransaction } from "@/db/transaction";
import { InboxFiles } from "@/inbox/files";
import { plain, normalize, untag, messageId, snippet, textOfClean, MAX_RAW } from "@/inbox/mime";
import type { ParsedMail, Part } from "@/inbox/mime";
import { Threading, MONTH, discarded, normalizedSubject, ref } from "@/inbox/threading";
import { contacts, listThreads, pageSize, senderTier, senderTrust } from "@/inbox/search";
import { draftEvidence, recordEvidence, replayEvidence } from "@/inbox/evidence";
import { spam } from "@/inbox/deliver";
import { senderCheck } from "@/inbox/filter";
import { dangerousAttachmentReason } from "@/inbox/dangerous-attachments";
import {
  deleteSpamSample,
  listSpamSamples,
  matchSpamSample,
  recordSpamSamples,
  spamFingerprint,
} from "@/inbox/spam-memory";
import type { SpamSampleMatch } from "@/inbox/types";
import type { DeliveryMeta, Delivery, Verdicts } from "@/inbox/deliver";
import type {
  Address,
  Mailbox,
  MailboxInput,
  Alias,
  Message,
  Thread,
  ThreadsPatch,
  ThreadQuery,
  Draft,
  DraftCreate,
  DraftUpdate,
  DraftSend,
  DraftFields,
  Attachment,
  FilterHit,
  RefusedRecipient,
  RetroSweepPreview,
  RetroSweepResult,
  SenderBlockKind,
  SenderBlockRetroactive,
  SenderBlockRetroactiveResult,
  SenderTier,
  SenderTrust,
  SenderTrustInput,
} from "@/inbox/types";
import type { FilterBrand } from "@/inbox/brands";
import {
  evaluateRetroCandidates,
  retroHits,
  retroSelection,
  retroSpamLookup,
} from "@/inbox/retro-sweep";
import type { RetroCandidate } from "@/inbox/retro-sweep";
import { senderMatch } from "@/intake/blocks";
import { HttpError } from "@/server/response";

interface Box {
  id: bigint;
  uuid: string;
  address: string;
  display_name: string;
  signature_html: string;
  is_default: bigint;
  catch_all_domain: string | null;
}
interface MessageRow {
  id: bigint;
  uuid: string;
  mailbox_id: bigint;
  thread_id: bigint;
  direction: Message["direction"];
  status: Message["status"];
  status_detail: string;
  refused_json: string;
  from_name: string;
  from_address: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  reply_to_json: string;
  is_read: bigint;
  subject: string;
  snippet: string;
  message_at: string;
  delivered_to: string;
  auth_json: string;
  has_remote_images: bigint;
  rfc_message_id: string;
  sent_message_id: string;
  ses_id: string;
  in_reply_to: string;
  references_json: string;
  raw_file: string | null;
  revision: bigint;
  updated_at: string;
  source_kind: string | null;
  source_message_id: bigint | null;
  resend_draft_id: bigint | null;
}
interface FileRow {
  message_id: bigint;
  uuid: string;
  filename: string;
  content_type: string;
  content_id: string;
  disposition: string;
  size: bigint;
  file: string;
  sha256: string;
}
export interface DraftGuard {
  check(): void;
  changed(): void;
}
export type DraftOrigin = Pick<DraftCreate, "uuid" | "reply_to_message" | "forward_message">;
/** Where an upload goes: the draft it started on, and not a later one with the same uuid. */
export interface UploadPlace {
  readonly draft: string;
  readonly row: bigint;
  readonly id: string;
  /** The attachment that already has this id. */
  readonly held: Attachment | null;
}
export interface Settlement {
  status: "sent" | "unknown" | "failed" | "bounced";
  detail?: string;
  /** What a later notice says about one recipient each. They add up, and a repeated one does not. */
  notes?: ReadonlyArray<string>;
  refused?: ReadonlyArray<RefusedRecipient>;
  sesId?: string;
  visibleId?: string;
}
function required<T>(row: T | null | undefined): T {
  if (!row) {
    throw new HttpError(404);
  }
  return row;
}
function batch(ids: ReadonlyArray<string>) {
  if (!ids.length || ids.length > 200) {
    throw new HttpError(400, "Expected 1 to 200 threads");
  }
  return new Set(ids);
}
/** A patch or delete refused because the conversation changed under it: count it skipped, not failed. */
function threadRefused(error: unknown) {
  return error instanceof HttpError && (error.status === 404 || error.status === 409);
}
function resolveMailbox(
  value: string,
  exact: (address: string) => string | undefined,
  catchAll: (domain: string) => string | undefined,
) {
  const address = asciiAddress(normalize(value));
  const base = untag(address);
  const direct = !address.includes('"') && exact(address);
  if (direct) {
    return { mailbox: direct, address, catchAll: false };
  }
  const tagged = base !== address && exact(base);
  if (tagged) {
    return { mailbox: tagged, address: base, catchAll: false };
  }
  // A quoted local part can itself contain an @.
  const at = address.lastIndexOf("@");
  const domain = at < 0 ? "" : address.slice(at + 1);
  const mailbox = domain && catchAll(domain);
  return mailbox ? { mailbox, address: base, catchAll: true } : null;
}

function attachment(row: FileRow): Attachment {
  return {
    uuid: row.uuid,
    filename: row.filename,
    size: Number(row.size),
    content_type: row.content_type,
  };
}
function replyReferences(source: MessageRow, parent: string) {
  const refs = references(source.references_json);
  if (parent) {
    refs.push(parent);
  }
  return JSON.stringify(refs.length > 100 ? [refs[0], ...refs.slice(-99)] : refs);
}
function from(row: MessageRow) {
  return { name: row.from_name, address: row.from_address };
}
function remote(html: string) {
  return /(?:src\s*=\s*["']?|url\(\s*["']?)(?:https?:)?\/\//i.test(html);
}
function verdictText(value: unknown) {
  return typeof value === "string" ? value : undefined;
}
function rejectedByVerdicts(auth: ReturnType<typeof verdicts>) {
  const stored: Verdicts = {};
  for (const key of ["spam", "virus", "dmarc", "policy"] as const) {
    const value = verdictText(auth[key]);
    if (value !== undefined) {
      stored[key] = value;
    }
  }
  return spam(stored);
}
const fields = `id,uuid,mailbox_id,thread_id,direction,status,status_detail,refused_json,from_name,from_address,to_json,cc_json,bcc_json,reply_to_json,is_read,
subject,snippet,message_at,delivered_to,auth_json,has_remote_images,rfc_message_id,sent_message_id,ses_id,in_reply_to,references_json,raw_file,
revision,updated_at,source_kind,source_message_id,resend_draft_id`;

export const deletedImport = new Error("Permanently deleted import");

export class InboxStore {
  readonly files: InboxFiles;
  private readonly threading: Threading;
  private stopped = false;
  /** Whether this database already carries the trust flags (#400), asked once per store. */
  private trustFlags?: boolean;
  /**
   * Messages this process is handing to the mail server, whose record must stay. A `sending` row
   * is no proof of that: a crash or a failed write leaves one behind, and it can be deleted.
   */
  private readonly sending = new Set<string>();
  constructor(
    readonly db: Database,
    dir: string,
    readonly clock: Clock,
    private readonly heldElsewhere?: (address: string) => boolean,
  ) {
    this.files = new InboxFiles(dir);
    this.threading = new Threading(db);
    db.function("inbox_ascii_address", { deterministic: true, directOnly: true }, asciiAddress);
  }
  private one<T>(sql: string, ...args: Array<SQLQueryBindings>) {
    return this.db.query<T, Array<SQLQueryBindings>>(sql).get(...args);
  }
  private all<T>(sql: string, ...args: Array<SQLQueryBindings>) {
    return this.db.query<T, Array<SQLQueryBindings>>(sql).all(...args);
  }
  private now() {
    return this.clock.now().toISOString();
  }
  prepare() {
    return this.files.prepare((name) => referencesInboxFile(this.db, name));
  }
  stop() {
    this.stopped = true;
  }
  checkActive() {
    if (this.stopped) {
      throw new HttpError(503, "Project stopped");
    }
  }
  recover() {
    writeTransaction(this.db, () => {
      const now = this.now();
      const interrupted = this.all<{ thread_id: bigint }>(
        "UPDATE inbox_messages SET status='unknown',is_read=0,updated_at=? WHERE status='sending' RETURNING thread_id",
        now,
      ).map((row) => row.thread_id);
      for (const id of new Set(interrupted)) {
        const thread = this.threading.move(this.threading.get(id), "inbox", now);
        this.threading.refresh(thread.id, now);
      }
      this.db.run(
        "UPDATE inbox_import_jobs SET status='failed',error='interrupted; run it again',updated_at=?,finished_at=? WHERE status='running'",
        [now, now],
      );
    });
  }
  sendsMail() {
    return !!this.one<{ sends_mail: bigint }>("SELECT sends_mail FROM inbox_state")?.sends_mail;
  }
  private box(uuid: string) {
    return required(this.one<Box>("SELECT * FROM inbox_mailboxes WHERE uuid=?", uuid));
  }
  hasDomain(domain: string) {
    return !!this.one(
      "SELECT 1 FROM inbox_mailboxes WHERE catch_all_domain=?",
      asciiDomain(normalize(domain)),
    );
  }
  mailboxFor(value: string) {
    return resolveMailbox(
      value,
      (address) =>
        this.one<{ mailbox: string }>(
          "SELECT b.uuid mailbox FROM inbox_addresses a JOIN inbox_mailboxes b ON b.id=a.mailbox_id WHERE a.address=?",
          address,
        )?.mailbox,
      (domain) =>
        this.one<{ mailbox: string }>(
          "SELECT uuid mailbox FROM inbox_mailboxes WHERE catch_all_domain=?",
          domain,
        )?.mailbox,
    );
  }
  mailboxLookup() {
    const addresses = new Map<string, string>();
    const domains = new Map<string, string>();
    for (const row of this.all<{ address: string; mailbox: string; domain: string | null }>(
      "SELECT a.address,b.uuid mailbox,b.catch_all_domain domain FROM inbox_addresses a JOIN inbox_mailboxes b ON b.id=a.mailbox_id",
    )) {
      addresses.set(row.address, row.mailbox);
      if (row.domain) {
        domains.set(row.domain, row.mailbox);
      }
    }
    return (value: string) =>
      resolveMailbox(
        value,
        (address) => addresses.get(address),
        (domain) => domains.get(domain),
      );
  }
  private mailbox(row: Box): Mailbox {
    const count = must(
      this.one<{ total: bigint; unread: bigint }>(
        `SELECT count(*) total,count(*) FILTER(WHERE unread_count>0 AND folder='inbox') unread FROM inbox_threads WHERE mailbox_id=? AND merged_into IS NULL`,
        row.id,
      ),
      "inbox row",
    );
    return {
      uuid: row.uuid,
      address: row.address,
      display_name: row.display_name,
      signature_html: row.signature_html,
      is_default: !!row.is_default,
      catch_all_domain: row.catch_all_domain,
      aliases: this.all<Alias>(
        "SELECT address,display_name FROM inbox_addresses WHERE mailbox_id=? AND is_alias=1 ORDER BY address",
        row.id,
      ),
      thread_count: Number(count.total),
      unread_count: Number(count.unread),
    };
  }
  mailboxes() {
    return this.all<Box>("SELECT * FROM inbox_mailboxes ORDER BY address").map((row) =>
      this.mailbox(row),
    );
  }
  routingHistory(since: string, digests?: Array<string>) {
    return this.all<{ digest: string; assigned_at: string | null; released_at: string | null }>(
      `SELECT digest,assigned_at,released_at FROM inbox_address_changes
       WHERE ${digests ? "digest IN (SELECT value FROM json_each(?))" : "released_at>=? OR assigned_at IS NOT NULL"}`,
      digests ? JSON.stringify(digests) : since,
    );
  }
  private recordOwnership(old: Box | null, addresses: Array<string>, domain: string | null) {
    const before = new Set(
      old
        ? this.all<{ address: string }>(
            "SELECT address FROM inbox_addresses WHERE mailbox_id=?",
            old.id,
          ).map((row) => row.address)
        : [],
    );
    if (old?.catch_all_domain) {
      before.add(old.catch_all_domain);
    }
    const after = new Set(addresses);
    if (domain) {
      after.add(domain);
    }
    const now = this.now();
    for (const key of before.symmetricDifference(after)) {
      // Reassigning an address must not erase the release by its previous owner.
      this.db.run(
        `INSERT INTO inbox_address_changes(digest,assigned_at,released_at) VALUES(?,?,?)
         ON CONFLICT(digest) DO UPDATE SET assigned_at=excluded.assigned_at,
         released_at=coalesce(excluded.released_at,inbox_address_changes.released_at)`,
        [Bun.SHA256.hash(key, "hex"), after.has(key) ? now : null, before.has(key) ? now : null],
      );
    }
  }
  saveMailbox(input: MailboxInput, uuid?: string, guard?: () => void) {
    return writeTransaction(this.db, () => {
      guard?.();
      const old = uuid ? this.box(uuid) : null;
      const address = asciiAddress(normalize(input.address ?? old?.address ?? ""));
      if (!address || !address.includes("@") || (old && address !== old.address)) {
        throw new HttpError(400, "Invalid mailbox address");
      }
      const name = plain(input.display_name ?? old?.display_name ?? "");
      const signature = input.signature_html ?? old?.signature_html ?? "";
      const domain =
        input.catch_all_domain === undefined
          ? (old?.catch_all_domain ?? null)
          : asciiDomain(normalize(input.catch_all_domain ?? "")) || null;
      const aliases = input.aliases ?? (old ? this.mailbox(old).aliases : []);
      const entries = [
        { address, display_name: name },
        ...aliases.map((a) => ({
          address: asciiAddress(normalize(a.address)),
          display_name: plain(a.display_name),
        })),
      ];
      if (entries.some((a) => !a.address.includes("@")) || domain?.includes("@")) {
        throw new HttpError(400, "Invalid address");
      }
      if (
        new Set(entries.map((a) => a.address)).size !== entries.length ||
        entries.some((a) =>
          this.one(
            "SELECT 1 FROM inbox_addresses WHERE address=? AND mailbox_id!=?",
            a.address,
            old?.id ?? 0,
          ),
        ) ||
        this.one(
          "SELECT 1 FROM inbox_mailboxes WHERE catch_all_domain=? AND id!=?",
          domain,
          old?.id ?? 0,
        )
      ) {
        throw new HttpError(409, "Address already held");
      }
      const primary =
        input.is_default ??
        (old ? !!old.is_default : !this.one("SELECT 1 FROM inbox_mailboxes LIMIT 1"));
      if (primary) {
        this.db.run("UPDATE inbox_mailboxes SET is_default=0 WHERE is_default=1");
      }
      const now = this.now();
      const box = must(
        this.one<Box>(
          `INSERT INTO inbox_mailboxes(uuid,address,display_name,signature_html,is_default,catch_all_domain,created_at,updated_at)
VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(uuid) DO UPDATE SET display_name=excluded.display_name,signature_html=excluded.signature_html,is_default=excluded.is_default,catch_all_domain=excluded.catch_all_domain,updated_at=excluded.updated_at RETURNING *`,
          old?.uuid ?? crypto.randomUUID(),
          address,
          name,
          signature,
          primary,
          domain,
          now,
          now,
        ),
        "inbox row",
      );
      this.recordOwnership(
        old,
        entries.map((a) => a.address),
        domain,
      );
      this.db.run("DELETE FROM inbox_addresses WHERE mailbox_id=?", [box.id]);
      for (const a of entries) {
        this.db.run(
          "INSERT INTO inbox_addresses(address,mailbox_id,display_name,is_alias) VALUES(?,?,?,?)",
          [a.address, box.id, a.display_name, a.address !== address],
        );
      }
      return this.mailbox(box);
    });
  }
  async deleteMailbox(uuid: string, deleteMail = false, guard?: () => void) {
    const names = writeTransaction(this.db, () => {
      guard?.();
      const box = this.box(uuid);
      if (
        this.one(
          "SELECT 1 FROM inbox_import_jobs WHERE status='running' AND mailbox_id=?",
          box.id,
        ) ||
        (!deleteMail && this.one("SELECT 1 FROM inbox_threads WHERE mailbox_id=?", box.id))
      ) {
        throw new HttpError(409, "Mailbox in use");
      }
      if (this.busy("mailbox_id", box.id)) {
        throw new HttpError(
          409,
          "A message from this mailbox is still being sent. Try again in a minute.",
        );
      }
      const names = this.filenames("mailbox_id", box.id);
      this.recordOwnership(box, [], null);
      this.db.run("DELETE FROM inbox_mailboxes WHERE id=?", [box.id]);
      return names;
    });
    await this.files.discard(names);
  }
  private filenames(key: "mailbox_id" | "thread_id" | "id", id: bigint) {
    return this.all<{ file: string }>(
      `SELECT raw_file file FROM inbox_messages WHERE ${key}=? AND raw_file IS NOT NULL
UNION ALL SELECT file FROM inbox_attachments WHERE message_id IN (SELECT id FROM inbox_messages WHERE ${key}=?)`,
      id,
      id,
    ).map((a) => a.file);
  }
  private track(box: bigint, at: string, people: ReadonlyArray<Address>) {
    for (const p of people) {
      const address = normalize(p.address);
      if (address) {
        this.db
          .query(`INSERT INTO inbox_contacts(mailbox_id,address,name,last_at) VALUES(?,?,?,?)
ON CONFLICT(mailbox_id,address) DO UPDATE SET name=coalesce(nullif(excluded.name,''),name),last_at=excluded.last_at WHERE last_at<=excluded.last_at`)
          .run(box, address, p.name, at);
      }
    }
  }
  /**
   * Whether the contacts table has the trust flags yet. A store runs on a migrated database;
   * only fixtures built at an older schema ask, and there trust degrades to plain tracking
   * (seen, as that schema knows it) instead of failing on columns that do not exist yet.
   */
  private hasTrustFlags() {
    this.trustFlags ??=
      this.db
        .query("SELECT 1 FROM pragma_table_info('inbox_contacts') WHERE name='trusted_derived'")
        .get() !== null;
    return this.trustFlags;
  }
  /**
   * Marks people trusted from history (#400): the derived flag only, never clearing a manual
   * one. Unlike `track`, an older event still earns trust; only the name and time keep the
   * newest values.
   */
  trust(box: bigint, at: string, people: ReadonlyArray<Address>) {
    if (!this.hasTrustFlags()) {
      this.track(box, at, people);
      return;
    }
    for (const p of people) {
      const address = normalize(p.address);
      if (address) {
        this.db
          .query(`INSERT INTO inbox_contacts(mailbox_id,address,name,last_at,trusted_manual,trusted_derived)
VALUES(?,?,?,?,0,1)
ON CONFLICT(mailbox_id,address) DO UPDATE SET trusted_derived=1,
name=CASE WHEN excluded.last_at>=last_at THEN coalesce(nullif(excluded.name,''),name) ELSE name END,
last_at=max(last_at,excluded.last_at)`)
          .run(box, address, p.name, at);
      }
    }
  }
  /**
   * Sets or clears only the manual always-allow mark (#400). Clearing it leaves a sender with
   * history trusted; setting it never touches the derived flag. No transaction of its own: the
   * transactional callers wrap it.
   */
  manualTrustAt(box: bigint, at: string, person: Address, trusted: boolean) {
    const address = normalize(person.address);
    if (!address) {
      return;
    }
    if (!this.hasTrustFlags()) {
      if (trusted) {
        this.track(box, at, [person]);
      }
      return;
    }
    if (trusted) {
      this.db
        .query(`INSERT INTO inbox_contacts(mailbox_id,address,name,last_at,trusted_manual,trusted_derived)
VALUES(?,?,?,?,1,0)
ON CONFLICT(mailbox_id,address) DO UPDATE SET trusted_manual=1,
name=CASE WHEN excluded.last_at>=last_at THEN coalesce(nullif(excluded.name,''),name) ELSE name END,
last_at=max(last_at,excluded.last_at)`)
        .run(box, address, person.name, at);
    } else {
      this.db.run("UPDATE inbox_contacts SET trusted_manual=0 WHERE mailbox_id=? AND address=?", [
        box,
        address,
      ]);
    }
  }
  /** The tier of one sender in one mailbox (#400): the lookup the antispam rules read. */
  senderTier(mailbox: string, address: string): SenderTier {
    return senderTier(this.db, mailbox, address);
  }
  /**
   * The reported-spam sample this parsed copy replays (#403), counted on the sample it
   * matched: delivery calls it only for a judged copy while the spam-memory rule is on, so a
   * guard-exempt or switched-off copy neither matches nor spends a hit. The lookup is against
   * this store's own database — the instance-wide samples in shared mode, this project's in
   * legacy mode.
   */
  spamSampleMatch(mail: ParsedMail, at: string): SpamSampleMatch | null {
    const fingerprint = spamFingerprint(mail.from.address, mail.subject, mail.text);
    return fingerprint ? matchSpamSample(this.db, fingerprint, at) : null;
  }
  /** The stored spam samples (#403), newest first: this database's own memory. */
  spamSamples() {
    return listSpamSamples(this.db);
  }
  /** Forgets one spam sample (#403): later deliveries stop matching it; copies already filed stay filed. */
  deleteSpamSample(id: number) {
    return writeTransaction(this.db, () => {
      if (!deleteSpamSample(this.db, id)) {
        throw new HttpError(404);
      }
    });
  }
  /**
   * Whether these references name an existing non-spam thread in the mailbox (#408): references
   * only, never the subject fallback. The antispam rules read it at delivery time.
   */
  replyInThread(mailbox: string, ids: ReadonlyArray<string>): boolean {
    const box = this.one<{ id: bigint }>("SELECT id FROM inbox_mailboxes WHERE uuid=?", mailbox);
    return !!box && this.threading.replyInThread(box.id, ids);
  }
  senderTrust(mailbox: string, address: string): SenderTrust {
    return senderTrust(this.db, mailbox, address);
  }
  /** Sets or clears the manual always-allow mark, answering the resulting trust. */
  setSenderTrust(input: SenderTrustInput): SenderTrust {
    return writeTransaction(this.db, () => {
      const box = this.box(input.mailbox);
      this.manualTrustAt(
        box.id,
        this.now(),
        { name: input.name ?? "", address: input.address },
        input.trusted,
      );
      return senderTrust(this.db, input.mailbox, input.address);
    });
  }
  contacts(q = "", mailbox?: string, limit?: number) {
    return contacts(this.db, q, mailbox, limit);
  }
  threads(query?: ThreadQuery) {
    return listThreads(this.db, query);
  }
  unread(limit: number) {
    const state = must(
      this.one<{ version: bigint; unread: bigint }>(
        `SELECT version,(SELECT count(*) FROM inbox_threads INDEXED BY inbox_unread WHERE folder='inbox' AND unread_count>0 AND merged_into IS NULL) unread FROM inbox_state`,
      ),
      "inbox row",
    );
    return {
      unread: Number(state.unread),
      version: String(state.version),
      threads: limit === 0 ? [] : listThreads(this.db, { limit: pageSize(limit) }, true).threads,
    };
  }
  private row(uuid: string) {
    return this.one<MessageRow>(`SELECT ${fields} FROM inbox_messages WHERE uuid=?`, uuid);
  }
  private parts(id: bigint) {
    return this.all<FileRow>("SELECT * FROM inbox_attachments WHERE message_id=? ORDER BY id", id);
  }
  private hits(id: bigint): Array<FilterHit> {
    return this.all<{
      rule: string;
      mode: FilterHit["mode"];
      action: FilterHit["action"];
      reason: string;
      created_at: string;
    }>(
      "SELECT rule,mode,action,reason,created_at FROM inbox_filter_hits WHERE message_id=? ORDER BY id",
      id,
    ).map(({ created_at, ...hit }) => ({ ...hit, at: created_at }));
  }
  private describe(row: MessageRow): Message {
    const auth = verdicts(row.auth_json);
    return {
      uuid: row.uuid,
      thread_uuid: this.threading.get(row.thread_id).uuid,
      mailbox_uuid: must(
        this.one<Box>("SELECT uuid FROM inbox_mailboxes WHERE id=?", row.mailbox_id),
        "inbox row",
      ).uuid,
      direction: row.direction,
      status: row.status,
      status_detail: row.status_detail,
      refused: refused(row.refused_json),
      is_read: !!row.is_read,
      from: from(row),
      to: addresses(row.to_json),
      cc: addresses(row.cc_json),
      bcc: addresses(row.bcc_json),
      reply_to: addresses(row.reply_to_json),
      delivered_to: row.delivered_to,
      subject: row.subject,
      snippet: row.snippet,
      message_at: row.message_at,
      has_remote_images: !!row.has_remote_images,
      sender_check: senderCheck(auth),
      has_virus: auth.virus === "FAIL",
      has_dangerous_attachment: auth.dangerous_attachment === true,
      filter_hits: this.hits(row.id),
      attachments: this.parts(row.id)
        .filter((a) => a.disposition !== "embedded")
        .map(attachment),
      resend_draft_uuid: row.resend_draft_id
        ? (this.one<MessageRow>(
            "SELECT uuid FROM inbox_messages WHERE id=? AND status='draft'",
            row.resend_draft_id,
          )?.uuid ?? null)
        : null,
      // Only a draft's revision changes, so from the claim on this is the one that was submitted.
      sent_revision:
        row.direction === "outbound" && row.status !== "draft" ? Number(row.revision) : null,
    };
  }
  message(uuid: string) {
    const row = this.row(uuid);
    return row ? this.describe(row) : null;
  }
  thread(uuid: string): Thread | null {
    const t = this.threading.find(uuid);
    if (!t) {
      return null;
    }
    const summary = must(listThreads(this.db, {}, false, t.id).threads[0], "inbox row");
    return {
      ...summary,
      messages: this.all<MessageRow>(
        `SELECT ${fields} FROM inbox_messages WHERE thread_id=? ORDER BY message_at,id`,
        t.id,
      ).map((m) => this.describe(m)),
    };
  }
  body(uuid: string) {
    return required(
      this.one<{
        text_body: string;
        html_body: string;
        rfc_message_id: string;
        sent_message_id: string;
        in_reply_to: string;
        references_json: string;
        auth_json: string;
      }>(
        "SELECT text_body,html_body,rfc_message_id,sent_message_id,in_reply_to,references_json,auth_json FROM inbox_messages WHERE uuid=?",
        uuid,
      ),
    );
  }
  attachments(uuid: string) {
    return this.parts(required(this.row(uuid)).id).map((a) => ({
      ...attachment(a),
      disposition: a.disposition,
      content_id: a.content_id,
    }));
  }
  raw(uuid: string) {
    const row = required(this.row(uuid));
    if (downloadsBlocked(verdicts(row.auth_json))) {
      throw new HttpError(403);
    }
    return this.files.read(required(row.raw_file), true);
  }
  private file(uuid: string) {
    const row = required(
      this.one<FileRow & { auth_json: string }>(
        "SELECT a.*,m.auth_json FROM inbox_attachments a JOIN inbox_messages m ON m.id=a.message_id WHERE a.uuid=?",
        uuid,
      ),
    );
    if (downloadsBlocked(verdicts(row.auth_json))) {
      throw new HttpError(403);
    }
    return row;
  }
  attachment(uuid: string) {
    const row = this.file(uuid);
    return { ...attachment(row), stream: this.files.read(row.file) };
  }
  /** An attachment's bytes, which end in an error unless they are the ones that were stored. */
  intact(uuid: string) {
    return this.checked(this.file(uuid));
  }
  private async *checked(row: FileRow) {
    const damaged = () =>
      new HttpError(400, `The stored file "${row.filename}" is missing or damaged.`);
    if (!(await this.files.exists(row.file))) {
      throw damaged();
    }
    const digest = new Bun.SHA256();
    for await (const chunk of this.files.read(row.file)) {
      digest.update(chunk);
      yield chunk;
    }
    if (digest.digest("hex") !== row.sha256) {
      throw damaged();
    }
  }
  private addFile(
    id: bigint,
    part: Omit<Part, "bytes">,
    size: number,
    file: StoredFile,
    uuid: string = crypto.randomUUID(),
  ) {
    return attachment(
      must(
        this.one<FileRow>(
          `INSERT INTO inbox_attachments(uuid,message_id,filename,content_type,content_id,disposition,size,file,sha256)
VALUES(?,?,?,?,?,?,?,?,?) RETURNING *`,
          uuid,
          id,
          plain(part.filename),
          plain(part.content_type),
          part.content_id,
          part.disposition,
          size,
          file.name,
          file.sha256,
        ),
        "inbox row",
      ),
    );
  }
  copyState(
    checks: RawChecks,
    mailbox: string,
    digest: string,
    expected?: string,
    checkAttachments = false,
  ) {
    const box = this.one<{ id: bigint }>("SELECT id FROM inbox_mailboxes WHERE uuid=?", mailbox);
    if (!box) {
      return { kind: "mailbox_deleted", stored: true } as const;
    }
    if (this.one("SELECT 1 FROM inbox_deleted WHERE mailbox_id=? AND digest=?", box.id, digest)) {
      return { kind: "deleted", stored: true } as const;
    }
    if (hasReceipt(this.db, digest)) {
      return { kind: "report", uuid: "dmarc:" + digest, stored: true } as const;
    }
    const key = "sha256:" + digest;
    const row = this.one<{
      id: bigint;
      uuid: string;
      source: string;
      raw_file: string | null;
      raw_file_sha256: string | null;
    }>(
      `SELECT m.id,m.uuid,m.raw_file,m.raw_file_sha256,(SELECT source_key FROM inbox_replays WHERE message_id=m.id ORDER BY rowid LIMIT 1) source
       FROM inbox_replays r JOIN inbox_messages m ON m.id=r.message_id
       WHERE r.mailbox_id=? AND r.source_key IN (?,?) ORDER BY m.uuid=? DESC LIMIT 1`,
      box.id,
      key,
      "verdict:" + key,
      expected ?? "",
    );
    if (!row) {
      return { kind: "missing", stored: false } as const;
    }
    const kind = row.source === key || row.source === "verdict:" + key ? "present" : "duplicate";
    if (
      checkAttachments &&
      kind === "present" &&
      this.parts(row.id).some((part) => !this.files.present(part.file))
    ) {
      return { kind, uuid: row.uuid, stored: false } as const;
    }
    return {
      kind,
      uuid: row.uuid,
      ...this.files.rawCheck(row.raw_file, row.raw_file_sha256, checks),
    } as const;
  }
  duplicate(meta: DeliveryMeta, hash: string): Delivery | null {
    const replay = this.findReplay(meta, hash);
    if (!replay) {
      return null;
    }
    if (!meta.evidence) {
      meta.beforeCommit?.();
      return replay;
    }
    return writeTransaction(this.db, () => {
      meta.beforeCommit?.();
      return this.commitReplay(meta, hash);
    });
  }
  private commitReplay(meta: DeliveryMeta, hash: string) {
    const replay = this.findReplay(meta, hash);
    if (replay && meta.evidence) {
      meta.beforeReplay?.(replay.message);
      replayEvidence(this.db, replay.message, meta.evidence, hash.slice("sha256:".length));
    }
    return replay;
  }
  private findReplay(meta: DeliveryMeta, hash: string): Delivery | null {
    const find = (key: string) =>
      this.one<MessageRow>(
        `SELECT ${fields} FROM inbox_messages WHERE id=(
          SELECT message_id FROM inbox_replays WHERE mailbox_id=(SELECT id FROM inbox_mailboxes WHERE uuid=?) AND source_key=?)`,
        meta.mailbox,
        key,
      );
    const rejected = find("verdict:" + hash);
    const row = find(hash);
    if (spam(meta.verdicts ?? {}) || meta.filter?.action === "spam") {
      const found = rejected ?? row;
      if (found) {
        return this.delivery(found, meta, true);
      }
    }
    if (row) {
      return this.delivery(row, meta, true);
    }
    if (!rejected) {
      return null;
    }
    // A sweep lacks the signed policy that may have rejected these exact bytes.
    if (meta.swept) {
      return { ...this.delivery(rejected, meta, true), push: null };
    }
    // A verdict-rejected copy keeps its own identity when the same bytes later arrive clean, but
    // a copy an enforced filter rule sent to spam is that copy whatever the rule's mode now is:
    // its stored verdicts are not a rejection, which is how the two are told apart (#401).
    return rejectedByVerdicts(verdicts(rejected.auth_json))
      ? null
      : this.delivery(rejected, meta, true);
  }
  private remember(row: MessageRow, key: string) {
    this.db.run(
      "INSERT OR IGNORE INTO inbox_replays(mailbox_id,source_key,message_id) VALUES(?,?,?)",
      [row.mailbox_id, key, row.id],
    );
  }
  private delivery(row: MessageRow, meta: DeliveryMeta, duplicate: boolean): Delivery {
    const thread = this.threading.get(row.thread_id);
    return {
      message: row.uuid,
      thread: thread.uuid,
      duplicate,
      push:
        !meta.imported &&
        !meta.muted &&
        !spam(meta.verdicts ?? {}) &&
        (!meta.filter || meta.filter.action === "pass") &&
        thread.folder === "inbox" &&
        row.direction === "inbound"
          ? { from: from(row), subject: row.subject, snippet: row.snippet }
          : null,
    };
  }
  private addParts(id: bigint, mail: ParsedMail, files: Array<StoredFile>, blocked: boolean) {
    let budget = 10 * 1024 * 1024;
    const inlineIds = new Set(
      [...mail.html.matchAll(/cid:([^"'<>\s)]+)/gi)].map((match) => match[1]),
    );
    for (const [i, part] of mail.attachments.entries()) {
      const embed =
        !blocked &&
        part.content_id &&
        /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(part.content_type) &&
        part.bytes.length <= budget &&
        inlineIds.has(part.content_id);
      if (embed) {
        budget -= part.bytes.length;
      }
      this.addFile(
        id,
        { ...part, disposition: embed ? "embedded" : part.disposition },
        part.bytes.length,
        must(files[i + 1], "inbox row"),
      );
    }
  }
  repair(
    uuid: string,
    meta: DeliveryMeta,
    mail: ParsedMail,
    sourceKey: string,
    files: Array<StoredFile>,
    size: number,
  ) {
    return writeTransaction(this.db, () => {
      if (meta.evidence) {
        meta.beforeCommit?.();
      }
      const row = required(this.row(uuid));
      const box = this.box(meta.mailbox);
      if (row.mailbox_id !== box.id || row.direction !== "inbound") {
        throw new HttpError(409, "Cannot repair this copy");
      }
      // Later deliveries can share Message-ID, date, sender and subject
      // with the first while carrying different bodies or verdicts.
      const source = this.one<{ source_key: string }>(
        "SELECT source_key FROM inbox_replays WHERE message_id=? ORDER BY rowid LIMIT 1",
        row.id,
      );
      if (source?.source_key !== sourceKey && source?.source_key !== "verdict:" + sourceKey) {
        throw new HttpError(409, "This object is not the original copy");
      }
      const now = this.now();
      const original = must(files[0], "inbox source");
      if (meta.evidence) {
        replayEvidence(this.db, row.uuid, meta.evidence, sourceKey.slice("sha256:".length));
      }
      const auth = meta.verdicts ?? {};
      // Repair never re-judges (#407): no new hit and the folder stays, but the download-block
      // flag follows the attachments being replaced. It stands only when this copy already
      // carried an enforced dangerous-attachment block — a shadow hit, a trusted sender and a
      // verdict refusal stay exactly as downloadable as they were.
      const priorDangerous = verdicts(row.auth_json).dangerous_attachment === true;
      // The copy's live marker (#405) is its provenance, like the download block above: repair
      // replaces content from the same original, so the marker the copy was stored with stays.
      const priorLive = verdicts(row.auth_json).live === true;
      const thread = this.threading.get(row.thread_id);
      const delivery = { message: row.uuid, thread: thread.uuid, duplicate: false, push: null };
      if (mail.failed && row.status_detail !== "Unable to parse message") {
        // A transient parser failure must not replace good bodies or attachments.
        // The attachments stay, so the flag stays with them — and the live marker with the copy.
        const keptAuth = { ...auth };
        if (priorDangerous) {
          Object.assign(keptAuth, { dangerous_attachment: true });
        }
        if (priorLive) {
          Object.assign(keptAuth, { live: true });
        }
        this.db.run(
          "UPDATE inbox_messages SET raw_file=?,raw_file_sha256=?,raw_size=?,auth_json=?,updated_at=? WHERE id=?",
          [original.name, original.sha256, size, JSON.stringify(keptAuth), now, row.id],
        );
        return {
          delivery,
          obsolete: [...(row.raw_file ? [row.raw_file] : []), ...files.slice(1).map((f) => f.name)],
        };
      }
      const obsolete = this.filenames("id", row.id);
      const dangerous = priorDangerous && dangerousAttachmentReason(mail.attachments) !== null;
      const storedAuth = { ...auth };
      if (dangerous) {
        Object.assign(storedAuth, { dangerous_attachment: true });
      }
      if (priorLive) {
        Object.assign(storedAuth, { live: true });
      }
      this.db.run(
        `UPDATE inbox_messages SET status_detail=?,rfc_message_id=?,in_reply_to=?,references_json=?,
          from_address=?,from_name=?,to_json=?,cc_json=?,bcc_json=?,reply_to_json=?,subject=?,snippet=?,
          text_body=?,html_body=?,has_remote_images=?,raw_file=?,raw_file_sha256=?,raw_size=?,auth_json=?,updated_at=?
          WHERE id=?`,
        [
          mail.failed
            ? "Unable to parse message"
            : mail.truncated
              ? "Body truncated. Download original for full message."
              : "",
          mail.id,
          mail.inReplyTo,
          JSON.stringify(mail.references),
          mail.from.address,
          mail.from.name,
          JSON.stringify(mail.to),
          JSON.stringify(mail.cc),
          JSON.stringify(mail.bcc),
          JSON.stringify(mail.replyTo),
          mail.subject,
          snippet(mail.text),
          mail.text,
          mail.html,
          remote(mail.html),
          original.name,
          original.sha256,
          size,
          JSON.stringify(storedAuth),
          now,
          row.id,
        ],
      );
      this.db.run("DELETE FROM inbox_attachments WHERE message_id=?", [row.id]);
      this.addParts(row.id, mail, files, auth.virus === "FAIL" || dangerous);
      this.db.run(
        `UPDATE inbox_threads SET subject=?,normalized_subject=? WHERE id=?
        AND ?=(SELECT min(id) FROM inbox_messages WHERE thread_id=?)`,
        [mail.subject, normalizedSubject(mail.subject), thread.id, row.id, thread.id],
      );
      // Repair must never move replies by merging two existing conversations.
      if (thread.folder !== "spam" && !thread.spam_trash) {
        for (const id of [mail.id, mail.inReplyTo, ...mail.references]) {
          if (id) {
            this.db.run(
              "INSERT OR IGNORE INTO inbox_refs(mailbox_id,ref,thread_id) VALUES(?,?,?)",
              [box.id, ref(id), thread.id],
            );
          }
        }
      }
      this.threading.refresh(thread.id, now);
      return { obsolete, delivery };
    });
  }
  private deliveredTo(box: Box, meta: DeliveryMeta, mail: ParsedMail) {
    if (meta.direction === "outbound") {
      return "";
    }
    if (meta.deliveredTo !== undefined) {
      const destination = normalize(meta.deliveredTo);
      const exact = this.one(
        "SELECT 1 FROM inbox_addresses WHERE mailbox_id=? AND address=?",
        box.id,
        destination,
      );
      return exact ? destination : untag(destination);
    }
    if (!meta.imported || mail.failed || !mail.visibleRecipients?.length) {
      return box.address;
    }
    let identity: string | undefined;
    for (const recipient of mail.visibleRecipients) {
      const match = this.mailboxFor(recipient);
      if (match?.mailbox !== box.uuid || match.catchAll) {
        continue;
      }
      if (match.address !== recipient && this.heldElsewhere?.(recipient)) {
        continue;
      }
      if (identity && identity !== match.address) {
        return box.address;
      }
      identity = match.address;
    }
    return identity ?? box.address;
  }
  receive(
    mail: ParsedMail,
    meta: DeliveryMeta,
    identity: string,
    hash: string,
    files: Array<StoredFile>,
    size: number,
  ): Delivery {
    return writeTransaction(this.db, () => {
      if (meta.evidence) {
        meta.beforeCommit?.();
      }
      const replay = this.commitReplay(meta, hash);
      if (replay) {
        return replay;
      }
      const box = this.box(meta.mailbox);
      if (
        meta.imported &&
        this.one(
          "SELECT 1 FROM inbox_deleted WHERE mailbox_id=? AND digest IN (?,?)",
          box.id,
          hash.slice("sha256:".length),
          "identity:" + identity,
        )
      ) {
        throw deletedImport;
      }
      const now = this.clock.now();
      const received = meta.receivedAt ?? now;
      const date = Date.parse(mail.date);
      const at = (
        meta.imported && date >= 0 && date <= received.getTime() + 86_400_000
          ? new Date(date)
          : received
      ).toISOString();
      const outbound = meta.direction === "outbound";
      const auth = meta.verdicts ?? {};
      // Precedence (#402 over #401): a virus FAIL files spam with downloads refused, whatever else
      // matched. Next a muted sender (#402) files archive without push, ahead of an SES spam verdict
      // and an enforced filter action. Then SES verdicts keep the first word over the filter engine,
      // whose enforced spam is isolated under its own identity and archive-no-push files away; a
      // shadow decision (`pass` with hits) changes neither (#401).
      const muted = !!meta.muted && auth.virus !== "FAIL";
      const enforced =
        meta.filter?.action === "spam"
          ? "spam"
          : meta.filter?.action === "archive-no-push"
            ? "archive"
            : null;
      const folder = muted
        ? "archive"
        : spam(auth)
          ? "spam"
          : (enforced ?? meta.folder ?? (outbound ? "archive" : "inbox"));
      const rejected = !muted && (spam(auth) || meta.filter?.action === "spam");
      // An enforced dangerous-attachment hit (#407) blocks this copy's downloads beside the
      // verdicts in auth_json — a separate flag from a virus FAIL, set only in enforce, so a
      // shadow hit leaves the files downloadable. The flag follows the hit even when a mute
      // (#402) decided the folder instead.
      const dangerous = (meta.filter?.hits ?? []).some(
        (hit) => hit.rule === "dangerous-attachment" && hit.mode === "enforce",
      );
      // The durable live marker (#405): SES verdicts were supplied for this copy on the live
      // path — the same fact delivery judged with (`live: meta.verdicts !== undefined` at
      // deliver.ts, never for imports). It rides in auth_json beside the verdicts it describes,
      // so it is written atomically with them here and in repair, survives backup and the
      // generation transfer verbatim, and needs no schema change: a copy stored before the
      // marker existed carries no `live` key and the sweep infers it from non-empty verdicts.
      const storedAuth = { ...auth };
      if (dangerous) {
        Object.assign(storedAuth, { dangerous_attachment: true });
      }
      if (meta.verdicts !== undefined && !meta.imported) {
        Object.assign(storedAuth, { live: true });
      }
      const sourceKey = rejected ? "verdict:" + hash : hash;
      const identityKey = rejected ? "verdict:" + identity : identity;
      const find = (key: string) =>
        this.one<MessageRow>(
          `SELECT ${fields} FROM inbox_messages WHERE mailbox_id=? AND identity_key=?`,
          box.id,
          key,
        );
      const existing = find(identityKey) ?? (rejected && find(identity));
      if (existing) {
        if (meta.evidence) {
          meta.beforeReplay?.(existing.uuid);
          replayEvidence(this.db, existing.uuid, meta.evidence, hash.slice("sha256:".length));
        }
        this.remember(existing, sourceKey);
        return this.delivery(existing, meta, true);
      }
      // Colons distinguish generated keys and suffixes from sender-controlled ids.
      const id = mail.id.toLowerCase().replaceAll("%", "%25").replaceAll(":", "%3A");
      const key = rejected ? identityKey : id || hash;
      const used = this.one(
        "SELECT 1 FROM inbox_messages WHERE mailbox_id=? AND dedupe_key=?",
        box.id,
        key,
      );
      const thread = this.threading.link({
        mailbox: box.id,
        scoped: !!meta.evidence,
        ids: [mail.id, mail.inReplyTo, ...mail.references],
        subject: mail.subject,
        correspondent: outbound ? (mail.to[0]?.address ?? "") : mail.from.address,
        at,
        now: now.toISOString(),
        folder,
        starred: !!meta.starred,
        // A muted copy files in its own archive thread, never inside an inbox conversation (#402).
        muted,
      });
      const original = must(files[0], "inbox source");
      const row = must(
        this.one<MessageRow>(
          `INSERT INTO inbox_messages(uuid,thread_id,mailbox_id,direction,status,status_detail,is_read,rfc_message_id,in_reply_to,references_json,
from_address,from_name,to_json,cc_json,bcc_json,reply_to_json,subject,snippet,text_body,html_body,has_remote_images,raw_file,raw_file_sha256,raw_size,dedupe_key,identity_key,auth_json,delivered_to,message_at,created_at,updated_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING ${fields}`,
          crypto.randomUUID(),
          thread.id,
          box.id,
          outbound ? "outbound" : "inbound",
          outbound ? "sent" : "received",
          mail.failed
            ? "Unable to parse message"
            : mail.truncated
              ? "Body truncated. Download original for full message."
              : "",
          meta.read ?? outbound,
          mail.id,
          mail.inReplyTo,
          JSON.stringify(mail.references),
          mail.from.address,
          mail.from.name,
          JSON.stringify(mail.to),
          JSON.stringify(mail.cc),
          JSON.stringify(mail.bcc),
          JSON.stringify(mail.replyTo),
          mail.subject,
          snippet(mail.text),
          mail.text,
          mail.html,
          remote(mail.html),
          original.name,
          original.sha256,
          size,
          used ? key + "#" + hash : key,
          identityKey,
          JSON.stringify(storedAuth),
          this.deliveredTo(box, meta, mail),
          at,
          now.toISOString(),
          now.toISOString(),
        ),
        "inbox row",
      );
      this.remember(row, sourceKey);
      if (meta.evidence) {
        recordEvidence(this.db, row.uuid, meta.evidence);
        this.db.run(
          "UPDATE inbox_message_state SET folder=?,trashed_at=?,spam_trash=0,is_starred=? WHERE message_id=?",
          [folder, discarded(folder) ? now.toISOString() : null, !!meta.starred, row.id],
        );
      }
      for (const hit of meta.filter?.hits ?? []) {
        this.db.run(
          "INSERT INTO inbox_filter_hits(message_id,rule,mode,action,reason,created_at) VALUES(?,?,?,?,?,?)",
          [row.id, hit.rule, hit.mode, hit.action, hit.reason, hit.at],
        );
      }
      this.addParts(row.id, mail, files, auth.virus === "FAIL" || dangerous);
      if (folder !== "spam") {
        this.track(box.id, at, [mail.from, ...mail.to, ...mail.cc, ...mail.bcc, ...mail.replyTo]);
        // An outbound copy stored here was sent to its recipients (#400); a starred inbound
        // import was flagged in the mailbox it came from. Both earn derived trust. An inbound
        // sender otherwise only becomes seen, above.
        if (outbound) {
          this.trust(box.id, at, [...mail.to, ...mail.cc, ...mail.bcc]);
        } else if (meta.starred) {
          this.trust(box.id, at, [mail.from]);
        }
      }
      this.threading.refresh(thread.id, now.toISOString());
      return this.delivery(row, meta, false);
    });
  }
  patch(input: ThreadsPatch) {
    return writeTransaction(this.db, () => {
      let changed = 0;
      const now = this.now();
      for (const uuid of batch(input.uuids)) {
        let row = this.threading.find(uuid);
        if (!row) {
          continue;
        }
        if (input.folder) {
          // A manual move to spam teaches the inbox the templates it carries (#403): one
          // sample per inbound, non-draft message in the thread, recorded in this same
          // transaction. A thread already in spam (a verdict refusal, an enforced rule) is
          // not a manual report, and re-patching spam onto spam records nothing.
          if (input.folder === "spam" && row.folder !== "spam" && !row.spam_trash) {
            recordSpamSamples(
              this.db,
              this.all<{ address: string; subject: string; text: string }>(
                `SELECT from_address address,subject,text_body text FROM inbox_messages
WHERE thread_id=? AND direction='inbound' AND status!='draft'`,
                row.id,
              ),
              now,
            );
          }
          if ((row.folder === "spam" || row.spam_trash) && !discarded(input.folder)) {
            for (const sender of this.all<Address & { message_at: string }>(
              "SELECT from_address address,from_name name,message_at FROM inbox_messages WHERE thread_id=? AND direction='inbound'",
              row.id,
            )) {
              this.track(row.mailbox_id, sender.message_at, [sender]);
            }
          }
          row = this.threading.move(row, input.folder, now);
        }
        if (input.starred !== undefined) {
          this.db.run("UPDATE inbox_threads SET is_starred=? WHERE id=?", [input.starred, row.id]);
          if (input.starred) {
            // Starring a conversation trusts its senders from then on (#400); removing the
            // star trusts nobody new and revokes nothing already earned.
            for (const sender of this.all<Address>(
              "SELECT from_address address,from_name name FROM inbox_messages WHERE thread_id=? AND direction='inbound'",
              row.id,
            )) {
              this.trust(row.mailbox_id, now, [sender]);
            }
          }
        }
        if (input.read && input.seen) {
          this.db.run(
            `UPDATE inbox_messages SET is_read=1 WHERE thread_id=? AND is_read=0 AND EXISTS(
  SELECT 1 FROM json_each(?) seen WHERE seen.value->>'uuid'=inbox_messages.uuid
  AND seen.value->>'status'=inbox_messages.status AND seen.value->>'refused'=json_array_length(refused_json))`,
            [row.id, JSON.stringify(input.seen)],
          );
        } else if (input.read) {
          this.db.run("UPDATE inbox_messages SET is_read=1 WHERE thread_id=? AND is_read=0", [
            row.id,
          ]);
        } else if (input.read === false) {
          this.db.run(
            "UPDATE inbox_messages SET is_read=0 WHERE id=(SELECT id FROM inbox_messages WHERE thread_id=? AND direction='inbound' ORDER BY message_at DESC,id DESC LIMIT 1)",
            [row.id],
          );
        }
        this.threading.refresh(row.id, now);
        changed++;
      }
      return { changed };
    });
  }
  private drop(id: bigint) {
    const names = this.filenames("thread_id", id);
    const now = this.now();
    this.db.run(
      `INSERT OR IGNORE INTO inbox_deleted(mailbox_id,digest,deleted_at)
      SELECT r.mailbox_id,substr(r.source_key,-64),? FROM inbox_messages m
      JOIN inbox_replays r ON r.message_id=m.id WHERE m.thread_id=?
      UNION ALL
      SELECT mailbox_id,'identity:' || identity_key,? FROM inbox_messages
      WHERE thread_id=? AND length(identity_key)=64`,
      [now, id, now, id],
    );
    this.db.run("DELETE FROM inbox_threads WHERE id=?", [id]);
    return names;
  }
  async deleteThreads(uuids: ReadonlyArray<string>) {
    const files: Array<string> = [];
    const changed = writeTransaction(this.db, () => {
      let count = 0;
      for (const uuid of batch(uuids)) {
        const t = this.threading.find(uuid);
        if (!t) {
          continue;
        }
        if (!discarded(t.folder)) {
          throw new HttpError(409, "Move to trash first");
        }
        if (this.busy("thread_id", t.id)) {
          throw new HttpError(
            409,
            "A message in this conversation is still being sent. Try again in a minute.",
          );
        }
        for (const file of this.drop(t.id)) {
          files.push(file);
        }
        count++;
      }
      return count;
    });
    await this.files.discard(files);
    return { changed };
  }
  /**
   * The conversations a sender pass (#398, #404) matches in this store: inbox/archive threads
   * with an inbound, non-draft message whose header From matches, narrowed to one mailbox when
   * given. The one enumeration both the retroactive block and "Report spam from this sender"
   * count and move from.
   */
  private senderConversations(kind: SenderBlockKind, value: string, mailbox: string | undefined) {
    const match = senderMatch("m.from_address", kind, value);
    return this.all<{ id: bigint; uuid: string; has_draft: bigint }>(
      `SELECT t.id,t.uuid,EXISTS(SELECT 1 FROM inbox_messages d WHERE d.thread_id=t.id AND d.status='draft') has_draft
       FROM inbox_threads t
       WHERE t.merged_into IS NULL AND t.folder IN ('inbox','archive')
       AND (? IS NULL OR t.mailbox_id=(SELECT id FROM inbox_mailboxes WHERE uuid=?))
       AND EXISTS(SELECT 1 FROM inbox_messages m WHERE m.thread_id=t.id AND m.direction='inbound'
         AND m.status!='draft' AND ${match.condition})
       ORDER BY t.id`,
      mailbox ?? null,
      mailbox ?? "",
      ...match.params,
    );
  }

  /** How many conversations "Report spam from this sender" (#404) would move, before it runs. */
  countSpamFromSender(kind: SenderBlockKind, value: string, mailbox: string | undefined): number {
    return this.senderConversations(kind, value, mailbox).length;
  }

  /**
   * "Report spam from this sender" (#404): the retroactive pass with the spam target and no rule
   * behind it, so mail already in spam or trash is untouched and one conversation still comes
   * back alone with "Not spam". A conversation with a draft moves with its draft in it, as a
   * patch moves it; the draft stays listed under Drafts.
   */
  async spamFromSender(
    kind: SenderBlockKind,
    value: string,
    mailbox: string | undefined,
  ): Promise<{ moved: number; skipped: number }> {
    const { moved, skipped } = await this.retroactiveBlock(kind, value, mailbox, "spam");
    return { moved, skipped };
  }

  /**
   * A block's retroactive pass (#398) over this mailbox store, in patch-sized batches through
   * the same patch and delete paths a user move takes: a matching conversation is one with an
   * inbound, non-draft message from the rule's sender among its inbox/archive threads (stored
   * mail carries no envelope MAIL FROM, so the header From is what can match). The whole
   * conversation moves, as a patch moves it — replies of ours and other senders included — so
   * one can still be brought back with "Not spam". A `delete` target first parks the
   * conversation in trash, then deletes it; a conversation with a draft in it, or one still
   * being sent, is left in place and counted skipped, as the purge leaves it (#398). Mailbox
   * scope is the caller's to pass; an unknown mailbox uuid matches nothing.
   */
  async retroactiveBlock(
    kind: SenderBlockKind,
    value: string,
    mailbox: string | undefined,
    target: SenderBlockRetroactive,
  ): Promise<SenderBlockRetroactiveResult> {
    const rows = this.senderConversations(kind, value, mailbox);
    let skipped = 0;
    const uuids = rows.flatMap((row) => {
      if (target === "delete" && (row.has_draft || this.busy("thread_id", row.id))) {
        skipped++;
        return [];
      }
      return [row.uuid];
    });
    const folder = target === "delete" ? "trash" : target;
    const move = (batch: Array<string>) => {
      try {
        return { changed: this.patch({ uuids: batch, folder }).changed, parked: batch };
      } catch (error) {
        if (!threadRefused(error)) {
          throw error;
        }
        let changed = 0;
        const parked: Array<string> = [];
        for (const uuid of batch) {
          try {
            changed += this.patch({ uuids: [uuid], folder }).changed;
            parked.push(uuid);
          } catch (error_) {
            if (!threadRefused(error_)) {
              throw error_;
            }
            skipped++;
          }
        }
        return { changed, parked };
      }
    };
    let moved = 0;
    let deleted = 0;
    for (let at = 0; at < uuids.length; at += 200) {
      const batch = uuids.slice(at, at + 200);
      const result = move(batch);
      if (target !== "delete") {
        moved += result.changed;
        continue;
      }
      if (!result.parked.length) {
        continue;
      }
      try {
        deleted += (await this.deleteThreads(result.parked)).changed;
      } catch (error) {
        if (!threadRefused(error)) {
          throw error;
        }
        for (const uuid of result.parked) {
          try {
            deleted += (await this.deleteThreads([uuid])).changed;
          } catch (error_) {
            if (!threadRefused(error_)) {
              throw error_;
            }
            skipped++;
          }
        }
      }
    }
    return { moved, deleted, skipped };
  }

  /**
   * The stored inbound messages a retro-sweep (#405) may judge in this store: inbox/archive
   * conversations with no draft in them (a draft protects its conversation from the sweep),
   * narrowed to `only` conversations when given. The text body is selected only when the
   * spam-memory rule was asked for, and attachment metadata only for the dangerous-attachment
   * rule — the other rules judge verdicts, tier, references, subject and sender, all light.
   */
  private retroCandidates(
    rules: ReadonlyArray<{ readonly id: string }>,
    only?: ReadonlyArray<string>,
  ): Array<RetroCandidate> {
    const text = rules.some((rule) => rule.id === "spam-memory");
    const rows = this.all<RetroCandidate>(
      `SELECT t.id thread_id,t.uuid thread_uuid,m.id,m.uuid,m.mailbox_id,b.uuid mailbox_uuid,
       m.from_address,m.from_name,m.subject,${text ? "m.text_body" : "'' text_body"},m.auth_json,
       m.in_reply_to,m.references_json,m.message_at
       FROM inbox_threads t JOIN inbox_messages m ON m.thread_id=t.id
       JOIN inbox_mailboxes b ON b.id=m.mailbox_id
       WHERE t.merged_into IS NULL AND t.folder IN ('inbox','archive')
       AND m.direction='inbound' AND m.status!='draft'
       AND NOT EXISTS (SELECT 1 FROM inbox_messages d WHERE d.thread_id=t.id AND d.status='draft')
       ${only ? "AND t.uuid IN (SELECT value FROM json_each(?))" : ""}
       ORDER BY t.id,m.message_at,m.id`,
      ...(only ? [JSON.stringify(only)] : []),
    );
    if (!rules.some((rule) => rule.id === "dangerous-attachment") || !rows.length) {
      return rows;
    }
    const parts = this.all<{ message_id: bigint; filename: string; content_type: string }>(
      `SELECT message_id,filename,content_type FROM inbox_attachments
       WHERE message_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) ORDER BY id`,
      JSON.stringify(rows.map((row) => String(row.id))),
    );
    const byMessage = new Map<string, Array<{ filename: string; content_type: string }>>();
    for (const part of parts) {
      const key = String(part.message_id);
      const locked = byMessage.get(key) ?? [];
      locked.push(part);
      byMessage.set(key, locked);
    }
    return rows.map((row) => ({ ...row, attachments: byMessage.get(String(row.id)) ?? [] }));
  }

  /** The lookups a stored-message judgement reads in this store (#405): tier and references now. */
  private retroLookups(brands: ReadonlyArray<FilterBrand> | undefined) {
    return {
      tier: (mailbox: string, address: string) => this.senderTier(mailbox, address),
      replyInThread: (mailbox: bigint, ids: ReadonlyArray<string>) =>
        this.threading.replyInThread(mailbox, ids),
      brands,
    };
  }

  /**
   * Preview a retro-sweep (#405): the inbox/archive conversations whose stored inbound mail
   * the selected rules judge spam, with the matches per conversation. Nothing moves and
   * nothing is counted — the answer is the same enumeration apply re-runs.
   */
  retroPreview(
    requested: ReadonlyArray<string> | undefined,
    brands: ReadonlyArray<FilterBrand> | undefined,
  ): RetroSweepPreview {
    this.checkActive();
    // Preview refuses under a restore hold here too, as the scoped writes' check does
    // (#405 review): a held inbox answers 503 in both modes, never a stale judgement.
    refuseWhileHeld(this.db);
    const selection = retroSelection(requested);
    // Nothing evaluable was asked for: answer the skipped rules without enumerating
    // candidates or looking up tiers and references for a judgement nobody requested.
    if (!selection.rules.length) {
      return { hits: [], skipped_rules: selection.skipped };
    }
    const matches = evaluateRetroCandidates(
      this.retroCandidates(selection.rules),
      selection.rules,
      this.retroLookups(brands),
      retroSpamLookup(this.db),
      this.now(),
    );
    return { hits: retroHits(matches, selection.rules), skipped_rules: selection.skipped };
  }

  /**
   * Apply a retro-sweep (#405) to the named conversations: every one is re-judged now, so a
   * conversation that stopped matching since the preview (its sender trusted in the meantime,
   * say) is skipped, never moved on the preview's word. Legacy folders belong to the whole
   * conversation, so a mixed one — some inbound messages match, others do not — is skipped
   * whole and counted `skipped_mixed` rather than taking legitimate mail with it; a movable
   * conversation moves through the same patch a manual report takes, samples included (#403),
   * in batches of 200, and comes back alone with "Not spam".
   */
  retroApply(
    threads: ReadonlyArray<string>,
    requested: ReadonlyArray<string> | undefined,
    brands: ReadonlyArray<FilterBrand> | undefined,
  ): RetroSweepResult {
    this.checkActive();
    refuseWhileHeld(this.db);
    const selection = retroSelection(requested);
    const wanted = [...new Set(threads)];
    const rows = this.retroCandidates(selection.rules, wanted);
    const matches = evaluateRetroCandidates(
      rows,
      selection.rules,
      this.retroLookups(brands),
      retroSpamLookup(this.db),
      this.now(),
    );
    const matched = new Set(
      matches.filter((match) => match.ruleIds.length).map((match) => match.row.uuid),
    );
    const counts = new Map<string, { candidates: number; matched: number }>();
    for (const row of rows) {
      const entry = counts.get(row.thread_uuid) ?? { candidates: 0, matched: 0 };
      entry.candidates++;
      if (matched.has(row.uuid)) {
        entry.matched++;
      }
      counts.set(row.thread_uuid, entry);
    }
    let skipped = 0;
    let skippedMixed = 0;
    const movable: Array<string> = [];
    for (const uuid of wanted) {
      const entry = counts.get(uuid);
      if (!entry || entry.matched === 0) {
        skipped++;
      } else if (entry.matched < entry.candidates) {
        skipped++;
        skippedMixed++;
      } else {
        movable.push(uuid);
      }
    }
    let moved = 0;
    for (let at = 0; at < movable.length; at += 200) {
      const batch = movable.slice(at, at + 200);
      try {
        moved += this.patch({ uuids: batch, folder: "spam" }).changed;
      } catch (error) {
        if (!threadRefused(error)) {
          throw error;
        }
        for (const uuid of batch) {
          try {
            moved += this.patch({ uuids: [uuid], folder: "spam" }).changed;
          } catch (error_) {
            if (!threadRefused(error_)) {
              throw error_;
            }
            skipped++;
          }
        }
      }
    }
    return { moved, skipped, skipped_mixed: skippedMixed };
  }

  claimExpired(now: Date, limit: number) {
    return this.all<{ id: bigint }>(
      "SELECT id FROM inbox_threads t WHERE merged_into IS NULL AND trashed_at<=? AND NOT EXISTS (SELECT 1 FROM inbox_messages WHERE thread_id=t.id AND status='draft') ORDER BY trashed_at LIMIT ?",
      new Date(now.getTime() - MONTH).toISOString(),
      limit,
    )
      .filter((t) => !this.busy("thread_id", t.id))
      .map((t) => this.drop(t.id));
  }
  private draftRow(uuid: string) {
    const row = required(this.row(uuid));
    if (row.status !== "draft") {
      throw new HttpError(404);
    }
    return row;
  }
  /** Refuses to act on a draft that is not the one the user saw: its text and its set of files. */
  private checkSeen(row: MessageRow, { revision, attachments }: DraftSend) {
    const files = new Set(attachments);
    const parts = this.parts(row.id);
    if (
      Number(row.revision) !== revision ||
      parts.length !== files.size ||
      !parts.every((part) => files.has(part.uuid))
    ) {
      throw new HttpError(409, "The draft changed. Look at it again first.");
    }
  }
  draft(uuid: string, seen?: DraftSend): Draft {
    const row = this.draftRow(uuid);
    if (seen) {
      this.checkSeen(row, seen);
    }
    const message = this.describe(row);
    const source = row.source_message_id
      ? (this.one<MessageRow>("SELECT uuid FROM inbox_messages WHERE id=?", row.source_message_id)
          ?.uuid ?? null)
      : null;
    return {
      uuid,
      thread_uuid: message.thread_uuid,
      mailbox: message.mailbox_uuid,
      from: message.from.address,
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      subject: message.subject,
      html: this.body(uuid).html_body,
      revision: Number(row.revision),
      reply_to_message: row.source_kind === "reply" ? source : null,
      forward_message: row.source_kind === "forward" ? source : null,
      attachments: message.attachments,
      updated_at: row.updated_at,
    };
  }
  private nextRevision() {
    return must(
      this.one<{ draft_revision: bigint }>(
        "UPDATE inbox_state SET draft_revision=draft_revision+1 RETURNING draft_revision",
      ),
      "inbox state",
    ).draft_revision;
  }
  private draftValues(input: DraftFields, box: Box, guard?: DraftGuard) {
    const sender = normalize(input.from);
    const who = this.one<Alias>(
      "SELECT display_name FROM inbox_addresses WHERE address=? AND mailbox_id=?",
      sender,
      box.id,
    );
    if (!who && !(guard && !sender)) {
      throw new HttpError(400, "Unknown sending identity");
    }
    const text = textOfClean(input.html);
    return [
      sender,
      who?.display_name ?? "",
      ...[input.to, input.cc, input.bcc].map((list) =>
        JSON.stringify(list.map((a) => ({ name: plain(a.name), address: a.address }))),
      ),
      plain(input.subject),
      snippet(text),
      text,
      input.html,
      remote(input.html),
    ];
  }
  /** The message a new draft answers or forwards. Looked up before slow work, it stays that one. */
  draftSource({ reply_to_message, forward_message }: DraftOrigin) {
    const uuid = reply_to_message ?? forward_message;
    return uuid ? this.row(uuid) : null;
  }
  async createDraft(input: DraftCreate, source = this.draftSource(input), guard?: DraftGuard) {
    if (input.reply_to_message && input.forward_message) {
      throw new HttpError(400);
    }
    const uuid = input.uuid ?? crypto.randomUUID();
    if (this.row(uuid)) {
      return this.draft(uuid);
    }
    if (!source && (input.reply_to_message || input.forward_message)) {
      throw new HttpError(404);
    }
    return this.copyDraft(input, uuid, source && this.living(source), false, guard);
  }
  /** The message as it is now; 404 when it is gone, also when a new one has its uuid. */
  private living(message: MessageRow) {
    const current = this.row(message.uuid);
    if (current?.id !== message.id) {
      throw new HttpError(404);
    }
    return current;
  }
  private async copyDraft(
    input: DraftCreate,
    uuid: string,
    source: MessageRow | null,
    resend: boolean,
    guard?: DraftGuard,
  ) {
    const files: Array<StoredFile> = [];
    const parts =
      source && (resend || input.forward_message)
        ? this.parts(source.id).filter((a) => a.disposition !== "embedded")
        : [];
    if (parts.reduce((sum, part) => sum + Number(part.size), 0) > 25 * 1024 * 1024) {
      throw new HttpError(413);
    }
    if (parts.length && source && downloadsBlocked(verdicts(source.auth_json))) {
      throw new HttpError(403);
    }
    try {
      for (const part of parts) {
        this.checkActive();
        const copied = this.files.put(this.checked(part)).catch((error: unknown) => {
          this.checkActive();
          if (source) {
            this.living(source);
          }
          throw error;
        });
        files.push(await copied);
        guard?.check();
      }
      this.checkActive();
      let created = false;
      const result = writeTransaction(this.db, () => {
        guard?.check();
        if (this.row(uuid)) {
          return this.draft(uuid);
        }
        if (source) {
          const current = this.living(source);
          if (guard && current.status === "draft" && input.forward_message) {
            const latest = this.parts(current.id).filter((a) => a.disposition !== "embedded");
            if (
              latest.length !== parts.length ||
              parts.some((a, i) => a.uuid !== latest[i]?.uuid)
            ) {
              throw new HttpError(409, "The forwarded files changed");
            }
          }
          if (resend && current.resend_draft_id) {
            return this.existingResend(current.resend_draft_id);
          }
          source = current;
        }
        const box = this.box(input.mailbox);
        const now = this.now();
        const reply = !!input.reply_to_message;
        if ((reply || resend) && source?.mailbox_id !== box.id) {
          throw new HttpError(400, "Different mailbox");
        }
        const thread =
          source && (reply || resend)
            ? this.threading.get(source.thread_id)
            : this.threading.create({
                mailbox: box.id,
                ids: [],
                subject: plain(input.subject),
                correspondent: "",
                at: now,
                now,
                folder: "archive",
                starred: false,
              });
        const parent = reply
          ? (source?.rfc_message_id ?? "")
          : resend
            ? (source?.in_reply_to ?? "")
            : "";
        const row = must(
          this.one<MessageRow>(
            `INSERT INTO inbox_messages(uuid,thread_id,mailbox_id,direction,status,is_read,from_address,from_name,to_json,cc_json,bcc_json,
subject,snippet,text_body,html_body,has_remote_images,dedupe_key,message_at,created_at,updated_at,source_message_id,source_kind,in_reply_to,references_json,revision)
VALUES(?,?,?,'outbound','draft',1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING ${fields}`,
            uuid,
            thread.id,
            box.id,
            ...this.draftValues(input, box, guard),
            "sent:" + uuid,
            now,
            now,
            now,
            source?.id ?? null,
            resend ? "resend" : reply ? "reply" : source ? "forward" : null,
            parent,
            source && (reply || resend) ? replyReferences(source, reply ? parent : "") : "[]",
            this.nextRevision(),
          ),
          "inbox row",
        );
        for (const [i, part] of parts.entries()) {
          this.addFile(row.id, part, Number(part.size), must(files[i], "inbox row"));
        }
        if (resend && source) {
          this.db.run("UPDATE inbox_messages SET resend_draft_id=? WHERE id=?", [
            row.id,
            source.id,
          ]);
        }
        if (guard) {
          draftEvidence(this.db, uuid, true);
          guard.changed();
        }
        created = true;
        return this.draft(uuid);
      });
      if (created) {
        files.length = 0;
      }
      return result;
    } finally {
      await this.files.discard(files.map((f) => f.name));
    }
  }
  private existingResend(id: bigint) {
    const target = required(
      this.one<MessageRow>("SELECT uuid,status FROM inbox_messages WHERE id=?", id),
    );
    if (target.status !== "draft") {
      throw new HttpError(409, "Already resent");
    }
    return this.draft(target.uuid);
  }
  async resend(uuid: string, guard?: DraftGuard) {
    const row = required(this.row(uuid));
    if (row.resend_draft_id) {
      return this.existingResend(row.resend_draft_id);
    }
    if (!["failed", "unknown", "bounced"].includes(row.status)) {
      throw new HttpError(409);
    }
    const m = this.describe(row);
    return this.copyDraft(
      {
        mailbox: m.mailbox_uuid,
        from: m.from.address,
        to: m.to,
        cc: m.cc,
        bcc: m.bcc,
        subject: m.subject,
        html: this.body(uuid).html_body,
      },
      crypto.randomUUID(),
      row,
      true,
      guard,
    );
  }
  updateDraft(uuid: string, input: DraftUpdate, guard?: DraftGuard) {
    return writeTransaction(this.db, () => {
      guard?.check();
      const row = this.draftRow(uuid);
      const box = this.box(input.mailbox);
      if (input.revision !== Number(row.revision)) {
        throw new HttpError(409, "Draft changed");
      }
      const now = this.now();
      let thread = row.thread_id;
      if (box.id !== row.mailbox_id) {
        if (row.source_kind === "reply") {
          throw new HttpError(409, "Different mailbox");
        }
        thread = this.threading.create({
          mailbox: box.id,
          ids: [],
          subject: plain(input.subject),
          correspondent: "",
          at: now,
          now,
          folder: "archive",
          starred: false,
        }).id;
      }
      this.db.run(
        `UPDATE inbox_messages SET thread_id=?,mailbox_id=?,from_address=?,from_name=?,to_json=?,cc_json=?,bcc_json=?,subject=?,snippet=?,text_body=?,html_body=?,has_remote_images=?,revision=?,message_at=?,updated_at=? WHERE id=?`,
        [
          thread,
          box.id,
          ...this.draftValues(input, box, guard),
          this.nextRevision(),
          now,
          now,
          row.id,
        ],
      );
      if (row.thread_id !== thread) {
        this.threading.refresh(row.thread_id, now);
      }
      this.db.run(
        "UPDATE inbox_threads SET subject=?,normalized_subject=?,last_message_at=? WHERE id=? AND message_count=0",
        [plain(input.subject), normalizedSubject(input.subject), now, thread],
      );
      if (guard) {
        if (row.from_address !== normalize(input.from)) {
          draftEvidence(this.db, uuid, false);
        }
        guard.changed();
      }
      return this.draft(uuid);
    });
  }
  async deleteDraft(uuid: string, seen: DraftSend, guard?: DraftGuard) {
    const files = writeTransaction(this.db, () => {
      guard?.check();
      const row = this.draftRow(uuid);
      this.checkSeen(row, seen);
      const files = this.filenames("id", row.id);
      this.db.run("DELETE FROM inbox_messages WHERE id=?", [row.id]);
      this.threading.refresh(row.thread_id, this.now());
      guard?.changed();
      return files;
    });
    await this.files.discard(files);
  }
  /** The place for an upload with the attachment id `id`, on the draft row it `began` on. */
  uploadPlace(draft: string, id: string, began?: bigint): UploadPlace {
    const { id: row } = this.draftRow(draft);
    if (began !== undefined && began !== row) {
      throw new HttpError(404);
    }
    const held = this.one<FileRow>("SELECT * FROM inbox_attachments WHERE uuid=?", id);
    if (held && held.message_id !== row) {
      throw new HttpError(409, "This attachment id is used by another message");
    }
    if (
      this.one("SELECT 1 FROM inbox_removed_attachments WHERE message_id=? AND uuid=?", row, id)
    ) {
      throw new HttpError(409, "This attachment was removed");
    }
    return { draft, row, id, held: held && attachment(held) };
  }
  private held({ draft, id, row }: UploadPlace) {
    return this.uploadPlace(draft, id, row).held;
  }
  async addAttachment(
    place: UploadPlace,
    filename: string,
    type: string,
    bytes: Uint8Array,
    guard?: DraftGuard,
  ) {
    const earlier = this.held(place);
    if (earlier) {
      return earlier;
    }
    if (bytes.length > 25 * 1024 * 1024) {
      throw new HttpError(413);
    }
    const file = await this.files.put(bytes);
    let stored = false;
    try {
      this.checkActive();
      const saved = writeTransaction(this.db, () => {
        guard?.check();
        const held = this.held(place);
        if (held) {
          return { file: held, stored: false };
        }
        const parts = this.parts(place.row);
        if (
          parts.length >= 512 ||
          parts.reduce((sum, a) => sum + Number(a.size), bytes.length) > 25 * 1024 * 1024
        ) {
          throw new HttpError(413);
        }
        const added = this.addFile(
          place.row,
          { filename, content_type: type, disposition: "attachment", content_id: "" },
          bytes.length,
          file,
          place.id,
        );
        guard?.changed();
        return { file: added, stored: true };
      });
      stored = saved.stored;
      return saved.file;
    } finally {
      if (!stored) {
        await this.files.remove(file.name);
      }
    }
  }
  /** Also ends an id the draft does not have: its upload may still be on the way. */
  async deleteAttachment(uuid: string, part: string, guard?: DraftGuard) {
    const deleted = writeTransaction(this.db, () => {
      guard?.check();
      const { id } = this.draftRow(uuid);
      this.db.run("INSERT OR IGNORE INTO inbox_removed_attachments(message_id,uuid) VALUES(?,?)", [
        id,
        part,
      ]);
      const file = this.one<FileRow>(
        "DELETE FROM inbox_attachments WHERE uuid=? AND message_id=? RETURNING file",
        part,
        id,
      );
      guard?.changed();
      return file;
    });
    if (deleted) {
      await this.files.remove(deleted.file);
    }
  }
  async beginSend(
    uuid: string,
    seen: DraftSend,
    localId: string,
    raw: Uint8Array | AsyncIterable<Uint8Array>,
    /** The display name the message carries: the mailbox's may have changed since the draft. */
    name?: string,
    guard?: DraftGuard,
  ) {
    if (required(this.row(uuid)).status !== "draft") {
      return false;
    }
    let size = 0;
    async function* counted() {
      for await (const chunk of "byteLength" in raw ? [raw] : raw) {
        size += chunk.length;
        if (size > MAX_RAW) {
          throw new HttpError(413, "The message is over 40 MB with its attachments encoded.");
        }
        yield chunk;
      }
    }
    const file = await this.files.put(counted(), true).catch((error: unknown) => {
      this.checkActive();
      const row = required(this.row(uuid));
      if (row.status === "draft") {
        this.checkSeen(row, seen);
      }
      throw error;
    });
    let claimed = false;
    try {
      this.checkActive();
      claimed = writeTransaction(this.db, () => {
        guard?.check();
        const row = required(this.row(uuid));
        if (row.status !== "draft") {
          return false;
        }
        this.checkSeen(row, seen);
        if (
          !this.one(
            "SELECT 1 FROM inbox_addresses WHERE mailbox_id=? AND address=?",
            row.mailbox_id,
            row.from_address,
          )
        ) {
          throw new HttpError(409, "Unknown sending identity");
        }
        const now = this.now();
        refuseWhileHeld(this.db);
        this.db.run("UPDATE inbox_state SET sends_mail=1 WHERE sends_mail=0");
        this.db.run(
          "UPDATE inbox_messages SET status='sending',from_name=?,rfc_message_id=?,raw_file=?,raw_file_sha256=?,raw_size=?,message_at=?,updated_at=? WHERE id=?",
          [
            name ?? row.from_name,
            messageId(localId),
            file.name,
            file.sha256,
            size,
            now,
            now,
            row.id,
          ],
        );

        let t = this.threading.get(row.thread_id);
        if (discarded(t.folder)) {
          t = this.threading.move(t, "archive", now);
        }
        t = this.threading.register(t, now, row.id);
        this.threading.refresh(t.id, now);
        this.track(row.mailbox_id, now, [
          ...addresses(row.to_json),
          ...addresses(row.cc_json),
          ...addresses(row.bcc_json),
        ]);
        guard?.changed();
        return true;
      });
      if (claimed) {
        this.sending.add(uuid);
      }
      return claimed;
    } finally {
      if (!claimed) {
        await this.files.remove(file.name);
      }
    }
  }
  /** The mail server is done with a message `beginSend` claimed, whatever came of it. */
  endSend(uuid: string) {
    this.sending.delete(uuid);
  }
  isSending(uuid: string) {
    return this.sending.has(uuid);
  }
  /** Whether a message of this mailbox or thread is on its way to the mail server. */
  private busy(key: "mailbox_id" | "thread_id", id: bigint) {
    return [...this.sending].some(
      (uuid) => !!this.one(`SELECT 1 FROM inbox_messages WHERE uuid=? AND ${key}=?`, uuid, id),
    );
  }
  outbound(id: string) {
    const key = messageId(id);
    if (!key) {
      return null;
    }
    const row = this.one<MessageRow>(
      `SELECT uuid FROM inbox_messages WHERE direction='outbound' AND status!='draft' AND identity_key IS NULL AND (rfc_message_id=? OR sent_message_id=? OR ses_id=?) LIMIT 1`,
      key,
      key,
      key,
    );
    return row ? this.message(row.uuid) : null;
  }
  settle(
    uuid: string,
    outcome: Settlement,
    feedback?: {
      check(): void;
      bounced(message: Message): void;
    },
  ) {
    return writeTransaction(this.db, () => {
      feedback?.check();
      const row = required(this.row(uuid));
      if (row.direction !== "outbound" || row.status === "draft") {
        throw new HttpError(409);
      }
      const now = this.now();
      const order = ["sending", "unknown", "failed", "sent", "bounced"];
      const advance = order.indexOf(outcome.status) > order.indexOf(row.status);
      const status = advance ? outcome.status : row.status;
      const noted = ["sent", "bounced"].includes(row.status) ? row.status_detail : "";
      const detail = outcome.notes
        ? [...new Set([...noted.split("\n"), ...outcome.notes.map(plain)])]
            .filter(Boolean)
            .join("\n")
        : advance || (status === outcome.status && !row.status_detail)
          ? plain(outcome.detail ?? "")
          : row.status_detail;
      const recipients = refused(row.refused_json);
      const known = new Set(recipients.map((r) => normalize(r.address)));
      for (const recipient of outcome.refused ?? []) {
        const address = normalize(recipient.address);
        if (!known.has(address)) {
          recipients.push(recipient);
          known.add(address);
        }
      }
      const refusals = JSON.stringify(recipients);
      const firstRefusals = row.refused_json === "[]" && recipients.length > 0;
      const trouble = status === "sent" ? firstRefusals : advance;
      const sesId = row.ses_id || messageId(outcome.sesId);
      const visible = row.sent_message_id
        ? row.rfc_message_id
        : messageId(outcome.visibleId) || row.rfc_message_id;
      const replaced = visible !== row.rfc_message_id;
      const local = replaced ? row.rfc_message_id : row.sent_message_id;
      if (
        !advance &&
        !replaced &&
        sesId === row.ses_id &&
        detail === row.status_detail &&
        refusals === row.refused_json
      ) {
        return this.describe(row);
      }
      this.db.run(
        `UPDATE inbox_messages SET status=?,status_detail=?,refused_json=?,rfc_message_id=?,sent_message_id=?,ses_id=?,updated_at=?,is_read=? WHERE id=?`,
        [status, detail, refusals, visible, local, sesId, now, trouble ? 0 : row.is_read, row.id],
      );
      if (replaced) {
        this.db.run(
          `UPDATE inbox_messages SET in_reply_to=?,references_json=?,revision=?,updated_at=?
          WHERE source_message_id=? AND source_kind='reply' AND status='draft'`,
          [visible, replyReferences(row, visible), this.nextRevision(), now, row.id],
        );
      }
      let t = this.threading.get(row.thread_id);
      if (trouble) {
        t = this.threading.move(t, "inbox", now);
      }
      if (replaced || sesId !== row.ses_id) {
        t = this.threading.register(t, now, row.id);
      }
      this.threading.refresh(t.id, now);
      if (advance && (status === "sent" || status === "bounced")) {
        // The message went out (#400): its recipients earn derived trust, except the ones the
        // mail server refused one by one. `beginSend` already made them seen; a send that
        // failed or is still unknown earns nothing until a later notice settles it sent.
        const refusedTo = new Set(recipients.map((r) => normalize(r.address)));
        this.trust(
          row.mailbox_id,
          now,
          [...addresses(row.to_json), ...addresses(row.cc_json), ...addresses(row.bcc_json)].filter(
            (person) => !refusedTo.has(normalize(person.address)),
          ),
        );
      }
      const message = required(this.message(uuid));
      if (advance && status === "bounced") {
        feedback?.bounced(message);
      }
      return message;
    });
  }
}

export function referencesInboxFile(db: Database, name: string) {
  return !!db
    .query(
      "SELECT 1 FROM inbox_messages WHERE raw_file=? UNION ALL SELECT 1 FROM inbox_attachments WHERE file=?",
    )
    .get(name, name);
}

export function hasInboxData(db: Database) {
  return !!db
    .query(`SELECT 1 FROM inbox_mailboxes
    UNION ALL SELECT 1 FROM inbox_messages
    UNION ALL SELECT 1 FROM inbox_attachments
    UNION ALL SELECT 1 FROM inbox_address_changes
    UNION ALL SELECT 1 FROM inbox_state WHERE sends_mail != 0 OR version != 0 OR draft_revision != 0 LIMIT 1`)
    .get();
}

export function instanceMailGeneration(db: Database) {
  if (
    Number(db.query<{ user_version: bigint }, []>("PRAGMA user_version").get()?.user_version) < 9
  ) {
    if (
      db
        .query("SELECT 1 FROM sqlite_schema WHERE name IN ('inbox_generation','inbox_mailboxes')")
        .get()
    ) {
      throw new Error("Instance inbox schema version mismatch");
    }
    return null;
  }
  const marker = db
    .query<{ generation: string }, []>("SELECT generation FROM inbox_generation WHERE id=1")
    .get();
  if (!marker) {
    if (hasInboxData(db)) {
      throw new Error("Instance mail without an inbox generation");
    }
    return null;
  }
  if (typeof marker.generation !== "string" || !marker.generation.trim()) {
    throw new Error("Invalid inbox generation");
  }
  return marker.generation;
}

export function checkInstanceInbox(db: Database) {
  if (
    !db.query("SELECT 1 FROM inbox_state WHERE id=1").get() ||
    !db.query("SELECT 1 FROM inbox_evidence_revision WHERE id=1").get() ||
    db
      .query(`SELECT 1 FROM inbox_messages m LEFT JOIN inbox_message_state s ON s.message_id=m.id
        WHERE s.message_id IS NULL OR (m.status!='draft' AND m.raw_file IS NULL)
        OR (s.evidence='complete' AND (
          NOT EXISTS (SELECT 1 FROM inbox_matches WHERE message_id=m.id) OR
          NOT EXISTS (SELECT 1 FROM inbox_evidence_sources WHERE message_id=m.id AND state='complete')
        )) LIMIT 1`)
      .get()
  ) {
    throw new Error("Incomplete instance inbox state");
  }
}

export interface InboxFileRow {
  size: bigint;
  id: bigint;
  file: string;
  thread: string;
  hash: string;
  kind: "message" | "attachment";
}

export function* inboxFiles(db: Database, instance: boolean) {
  if (
    Number(db.query<{ user_version: bigint }, []>("PRAGMA user_version").get()?.user_version) <
    (instance ? 9 : 42)
  ) {
    return;
  }
  yield* db
    .query<
      InboxFileRow,
      []
    >(`SELECT m.id, m.raw_file file, t.uuid thread, 'message' kind, m.raw_file_sha256 hash,m.raw_size size
    FROM inbox_messages m LEFT JOIN inbox_threads t ON t.id=m.thread_id WHERE m.raw_file IS NOT NULL
    UNION ALL SELECT a.id,a.file,t.uuid,'attachment',a.sha256,a.size FROM inbox_attachments a
    LEFT JOIN inbox_messages m ON m.id=a.message_id LEFT JOIN inbox_threads t ON t.id=m.thread_id`)
    .iterate();
}
