import type { Database, SQLQueryBindings } from "bun:sqlite";
import { addresses, downloadsBlocked, filterHits, refused, verdicts } from "@/inbox/columns";
import { evidenceRevision } from "@/inbox/evidence";
import { senderReport } from "@/inbox/sender";
import type { FilterBrand } from "@/inbox/brands";
import { visibleMessages } from "@/inbox/scope";
import type { InboxScope } from "@/inbox/scope";
import { badge, selection, summaries } from "@/inbox/scoped-search";
import type { Attribution, ScopedQuery, Snapshot } from "@/inbox/scoped-search";
import { normalize } from "@/inbox/mime";
import { listSpamSamples } from "@/inbox/spam-memory";
import { pageSize, senderTrust } from "@/inbox/search";
import type { Address, Attachment, Folder, Message, SenderTier, SenderTrust } from "@/inbox/types";
import { must } from "@/invariant";
import { domainRevision, resolveDomain } from "@/projects/domains";
import { HttpError } from "@/server/response";

interface Detail extends Attribution {
  uuid: string;
  mailbox_uuid: string;
  thread_uuid: string;
  folder: Folder;
  is_starred: bigint;
  direction: Message["direction"];
  status: Message["status"];
  status_detail: string;
  refused_json: string;
  is_read: bigint;
  from_name: string;
  from_address: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  reply_to_json: string;
  delivered_to: string;
  subject: string;
  snippet: string;
  message_at: string;
  has_remote_images: bigint;
  auth_json: string;
  filter_hits: string;
  resend_draft_uuid: string | null;
  source_uuid: string | null;
  source_kind: string | null;
  revision: bigint;
  parts: string;
}

function parts(json: string): Array<Attachment> {
  const values: unknown = JSON.parse(json);
  if (!Array.isArray(values)) {
    throw new Error("Invalid inbox attachments");
  }
  return values.map((value: unknown) => {
    if (
      !value ||
      typeof value !== "object" ||
      !("uuid" in value) ||
      typeof value.uuid !== "string" ||
      !("filename" in value) ||
      typeof value.filename !== "string" ||
      !("content_type" in value) ||
      typeof value.content_type !== "string" ||
      !("size" in value) ||
      typeof value.size !== "number"
    ) {
      throw new Error("Invalid inbox attachment");
    }
    return {
      uuid: value.uuid,
      filename: value.filename,
      content_type: value.content_type,
      size: value.size,
    };
  });
}

type Brands = () => ReadonlyArray<FilterBrand>;

function describe(m: Detail, brands?: ReadonlyArray<FilterBrand>) {
  const auth = verdicts(m.auth_json);
  const from = { name: m.from_name, address: m.from_address };
  const replyTo = addresses(m.reply_to_json);
  const message: Message = {
    uuid: m.uuid,
    thread_uuid: m.thread_uuid,
    mailbox_uuid: m.mailbox_uuid,
    direction: m.direction,
    status: m.status,
    status_detail: m.status_detail,
    refused: refused(m.refused_json),
    is_read: !!m.is_read,
    from,
    to: addresses(m.to_json),
    cc: addresses(m.cc_json),
    bcc: addresses(m.bcc_json),
    reply_to: replyTo,
    delivered_to: m.delivered_to,
    subject: m.subject,
    snippet: m.snippet,
    message_at: m.message_at,
    has_remote_images: !!m.has_remote_images,
    sender: senderReport({ from, reply_to: replyTo }, auth, brands),
    has_virus: auth.virus === "FAIL",
    has_dangerous_attachment: auth.dangerous_attachment === true,
    filter_hits: filterHits(m.filter_hits),
    attachments: parts(m.parts),
    resend_draft_uuid: m.resend_draft_uuid,
    sent_revision: m.direction === "outbound" && m.status !== "draft" ? Number(m.revision) : null,
  };
  return {
    ...message,
    folder: m.folder,
    is_starred: !!m.is_starred,
    project: badge(m),
    reply_to_message: m.source_kind === "reply" ? m.source_uuid : null,
    forward_message: m.source_kind === "forward" ? m.source_uuid : null,
  };
}

function details(
  snapshot: Snapshot,
  query: ScopedQuery,
  brands?: Brands,
  thread?: string,
  message?: string,
) {
  const watched = brands?.();
  const { sql, values } = selection(snapshot, query, thread, message);
  return snapshot.db
    .query<Detail, Array<SQLQueryBindings>>(`${sql}
    SELECT s.*,b.uuid mailbox_uuid,m.uuid,m.status,m.direction,m.status_detail,m.refused_json,m.is_read,
      m.from_name,m.from_address,m.to_json,m.cc_json,m.bcc_json,m.reply_to_json,m.subject,m.snippet,
      m.message_at,m.has_remote_images,m.auth_json,m.revision,m.source_kind,
      CASE WHEN ? OR EXISTS(SELECT 1 FROM inbox_matches WHERE message_id=m.id AND address=m.delivered_to)
        THEN m.delivered_to ELSE '' END delivered_to,
      (SELECT uuid FROM visible WHERE id=m.source_message_id) source_uuid,
      (SELECT uuid FROM visible WHERE id=m.resend_draft_id AND status='draft') resend_draft_uuid,
      (SELECT json_group_array(json_object('uuid',uuid,'filename',filename,'content_type',content_type,'size',size) ORDER BY id)
       FROM inbox_attachments WHERE message_id=m.id AND disposition!='embedded') parts,
      (SELECT json_group_array(json_object('rule',rule,'mode',mode,'action',action,'reason',reason,'at',created_at) ORDER BY id)
       FROM inbox_filter_hits WHERE message_id=m.id) filter_hits
    FROM selected s JOIN inbox_messages m ON m.id=s.id JOIN inbox_mailboxes b ON b.id=m.mailbox_id
    ORDER BY m.message_at,m.id`)
    .all(...values, snapshot.owner)
    .map((row) => describe(row, watched));
}

export class ScopedInboxReads {
  constructor(
    private db: Database,
    private scope: InboxScope,
    private brands?: Brands,
  ) {}

  private tokens() {
    const current = () => {
      const state = must(
        this.db
          .query<{ access: bigint; version: bigint }, []>(
            "SELECT a.revision access,s.version FROM inbox_access_revision a JOIN inbox_state s USING(id) WHERE a.id=1",
          )
          .get(),
        "inbox revisions",
      );
      const revision = Bun.SHA256.hash(
        JSON.stringify([
          this.scope.kind,
          this.scope.kind === "project" ? this.scope.id : null,
          domainRevision(this.db),
          String(state.access),
        ]),
        "hex",
      );
      const version = Bun.SHA256.hash(
        JSON.stringify([revision, String(state.version), evidenceRevision(this.db)]),
        "hex",
      );
      return { revision, version };
    };
    return this.db.inTransaction ? current() : this.db.transaction(current)();
  }
  revision(): string {
    return this.tokens().revision;
  }
  version(): string {
    return this.tokens().version;
  }
  private read<T>(work: (snapshot: Snapshot) => T) {
    const run = () => {
      return work({
        db: this.db,
        ...this.tokens(),
        owner: this.scope.kind === "owner",
        ...visibleMessages(this.db, this.scope),
      });
    };
    return this.db.inTransaction ? run() : this.db.transaction(run)();
  }
  threads(query: ScopedQuery = {}) {
    return this.read((snapshot) => summaries(snapshot, query));
  }
  thread(uuid: string, query: Omit<ScopedQuery, "limit" | "before"> = {}) {
    return this.read((snapshot) => {
      const summary = summaries(snapshot, query, uuid).threads[0];
      if (!summary) {
        return null;
      }
      return {
        ...summary,
        revision: snapshot.revision,
        version: snapshot.version,
        messages: details(snapshot, query, this.brands, uuid),
      };
    });
  }
  message(uuid: string) {
    return this.read((snapshot) => details(snapshot, {}, this.brands, undefined, uuid)[0] ?? null);
  }
  unread(limit = 20) {
    return this.read((snapshot) => {
      const { sql, values } = selection(snapshot, { view: "inbox" });
      const count = this.db
        .query<{ n: bigint }, Array<SQLQueryBindings>>(
          `${sql} SELECT count(*) n FROM selected WHERE status!='draft' AND is_read=0`,
        )
        .get(...values);
      return {
        unread: Number(count?.n ?? 0),
        revision: snapshot.revision,
        version: snapshot.version,
        threads: limit === 0 ? [] : summaries(snapshot, { limit }, undefined, true).threads,
      };
    });
  }
  mailboxCounts() {
    return this.read(({ sql, params }) =>
      this.db
        .query<
          { mailbox_uuid: string; threads: bigint; unread: bigint; drafts: bigint },
          Array<string>
        >(
          `WITH visible AS NOT MATERIALIZED (${sql})
      SELECT b.uuid mailbox_uuid,count(DISTINCT m.thread_id) threads,
        count(*) FILTER(WHERE m.folder='inbox' AND m.status!='draft' AND m.is_read=0) unread,
        count(*) FILTER(WHERE m.status='draft') drafts
      FROM visible m JOIN inbox_mailboxes b ON b.id=m.mailbox_id
      JOIN inbox_threads t ON t.id=m.thread_id AND t.merged_into IS NULL
      GROUP BY b.uuid ORDER BY b.uuid`,
        )
        .all(...params)
        .map((row) => ({
          mailbox_uuid: row.mailbox_uuid,
          thread_count: Number(row.threads),
          unread_count: Number(row.unread),
          draft_count: Number(row.drafts),
        })),
    );
  }
  /**
   * The id of the mailbox `mailbox` names when this scope may act on it (#400): every mailbox
   * for the owner; for a project, one whose primary, an alias or its catch-all resolves to the
   * project, or that holds mail the project can see — the same reach `mailboxes` lists.
   */
  mailboxInScope(mailbox: string): bigint | null {
    return this.read(({ sql, params }) => {
      const box = this.db
        .query<{ id: bigint; address: string; catch_all_domain: string | null }, [string]>(
          "SELECT id,address,catch_all_domain FROM inbox_mailboxes WHERE uuid=?",
        )
        .get(mailbox);
      if (!box) {
        return null;
      }
      const scope = this.scope;
      if (scope.kind === "owner") {
        return box.id;
      }
      const eligible = (value: string) =>
        resolveDomain(this.db, value.slice(value.lastIndexOf("@") + 1))?.id === scope.id;
      if (eligible(box.address) || (box.catch_all_domain && eligible(box.catch_all_domain))) {
        return box.id;
      }
      const aliases = this.db
        .query<{ address: string }, [bigint]>(
          "SELECT address FROM inbox_addresses WHERE mailbox_id=? AND is_alias=1",
        )
        .all(box.id);
      if (aliases.some((alias) => eligible(alias.address))) {
        return box.id;
      }
      const seen = this.db
        .query<unknown, Array<SQLQueryBindings>>(
          `WITH visible AS NOT MATERIALIZED (${sql}) SELECT 1 FROM visible WHERE mailbox_id=? LIMIT 1`,
        )
        .get(...params, box.id);
      return seen ? box.id : null;
    });
  }
  /**
   * The mailbox id a trust answer may use (#400), or null outside this scope's reach. The
   * owner reaches every mailbox. A project reaches only addresses that appear — as sender or
   * recipient — in a message visible to it in that mailbox: a mailbox can serve several
   * projects, so mailbox reach alone would let one project read or mark tiers earned from
   * mail only another project can see.
   */
  trustBox(mailbox: string, address: string): bigint | null {
    const box = this.mailboxInScope(mailbox);
    if (box === null) {
      return null;
    }
    if (this.scope.kind === "owner") {
      return box;
    }
    const folded = normalize(address);
    if (!folded) {
      return null;
    }
    return this.read(({ sql, params }) => {
      const seen = this.db
        .query<unknown, Array<SQLQueryBindings>>(
          `WITH visible AS NOT MATERIALIZED (${sql})
SELECT 1 FROM visible m WHERE m.mailbox_id=? AND (lower(trim(m.from_address))=?
OR EXISTS(SELECT 1 FROM json_each(json_array(json(m.to_json),json(m.cc_json),json(m.bcc_json),json(m.reply_to_json))) a,
json_each(a.value) j WHERE lower(trim(j.value->>'address'))=?)) LIMIT 1`,
        )
        .get(...params, box, folded, folded);
      return seen ? box : null;
    });
  }
  /**
   * The sender trust tier (#400) in one mailbox, the shared answer to the legacy store's.
   * Outside a project's visible reach it answers 404, so the answer never tells whether the
   * address is known to the mailbox at all.
   */
  senderTrust(mailbox: string, address: string): SenderTrust {
    if (this.scope.kind === "project") {
      if (this.trustBox(mailbox, address) === null) {
        throw new HttpError(404);
      }
    } else if (this.mailboxInScope(mailbox) === null) {
      return { address: normalize(address), tier: "unknown", manual: false, derived: false };
    }
    return senderTrust(this.db, mailbox, address);
  }
  /** The tier without the 404: outside a project's reach it is simply unknown (#408/#410). */
  senderTier(mailbox: string, address: string): SenderTier {
    if (this.scope.kind === "project" && this.trustBox(mailbox, address) === null) {
      return "unknown";
    }
    return senderTrust(this.db, mailbox, address).tier;
  }
  /**
   * The instance-wide spam samples (#403): one table in shared mode, but listed only through
   * the owner mount (src/inbox/owner-spam-samples.ts, #403 review) — a project mount serves
   * no list route, so this answer is never exposed to one. Delivery matching against the
   * same table stays instance-wide by design.
   */
  spamSamples() {
    return listSpamSamples(this.db);
  }
  contacts(q = "", mailbox?: string, limit?: number) {
    return this.read(({ sql, params }) =>
      this.db
        .query<Address, Array<SQLQueryBindings>>(`WITH visible AS NOT MATERIALIZED (${sql}),
      people AS (SELECT m.message_at,m.id,lower(trim(j.value->>'address')) address,j.value->>'name' name
        FROM visible m, json_each(json_array(json_array(json_object('address',m.from_address,'name',m.from_name)),
          json(m.to_json),json(m.cc_json),json(m.bcc_json),json(m.reply_to_json))) a,
          json_each(a.value) j
        WHERE m.folder!='spam' AND m.spam_trash=0 AND m.status!='draft'
        ${mailbox === undefined ? "" : "AND m.mailbox_id=(SELECT id FROM inbox_mailboxes WHERE uuid=?)"}),
      ranked AS (SELECT address,message_at,id,
        first_value(name) OVER(PARTITION BY address ORDER BY name='' ASC,message_at DESC,id DESC) name,
        row_number() OVER(PARTITION BY address ORDER BY message_at DESC,id DESC) position
        FROM people WHERE address!='')
      SELECT name,address FROM ranked WHERE position=1 AND
        (instr(lower(address),lower(?)) OR instr(lower(name),lower(?)))
        ORDER BY message_at DESC,id DESC,address LIMIT ?`)
        .all(...params, ...(mailbox === undefined ? [] : [mailbox]), q, q, pageSize(limit)),
    );
  }
  attachment(uuid: string) {
    return this.read(({ sql, params }) => {
      const row = this.db
        .query<
          Omit<Attachment, "size"> & {
            size: bigint;
            auth_json: string;
            message_uuid: string;
            content_id: string;
            disposition: string;
          },
          Array<string>
        >(`WITH visible AS NOT MATERIALIZED (${sql})
        SELECT a.uuid,a.filename,a.size,a.content_type,a.content_id,a.disposition,m.uuid message_uuid,m.auth_json
        FROM inbox_attachments a JOIN visible m ON m.id=a.message_id WHERE a.uuid=?`)
        .get(...params, uuid);
      if (!row) {
        return null;
      }
      const { auth_json, size, ...part } = row;
      if (downloadsBlocked(verdicts(auth_json))) {
        throw new HttpError(403);
      }
      return { ...part, size: Number(size) };
    });
  }
}
