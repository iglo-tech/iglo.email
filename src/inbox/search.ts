import { addresses } from "@/inbox/columns";
import { normalize } from "@/inbox/mime";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type {
  Address,
  SenderTier,
  SenderTrust,
  ThreadQuery,
  ThreadSummary,
  ThreadPage,
} from "@/inbox/types";
import { HttpError } from "@/server/response";

type Row = Omit<
  ThreadSummary,
  | "participants"
  | "recipients"
  | "is_starred"
  | "has_attachments"
  | "message_count"
  | "unread_count"
> & {
  id: bigint;
  participants_json: string;
  recipients_json: string;
  is_starred: bigint;
  has_attachments: bigint;
  message_count: bigint;
  unread_count: bigint;
};
function summary(row: Row): ThreadSummary {
  return {
    uuid: row.uuid,
    mailbox_uuid: row.mailbox_uuid,
    subject: row.subject,
    snippet: row.snippet,
    participants: addresses(row.participants_json),
    recipients: addresses(row.recipients_json).slice(0, 10),
    folder: row.folder,
    unread_count: Number(row.unread_count),
    is_starred: !!row.is_starred,
    message_count: Number(row.message_count),
    has_attachments: !!row.has_attachments,
    last_message_at: row.last_message_at,
    draft_uuid: row.draft_uuid,
    send_problem: row.send_problem,
  };
}
export function pageSize(limit = 50) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new HttpError(400, "Invalid list size");
  }
  return limit;
}
function cursor(before: string) {
  const [at, id] = Buffer.from(before, "base64url").toString().split("|");
  if (
    !at ||
    !Number.isFinite(Date.parse(at)) ||
    !id ||
    !/^\d{1,19}$/.test(id) ||
    BigInt(id) > 9_223_372_036_854_775_807n
  ) {
    throw new HttpError(400, "Invalid cursor");
  }
  return [at, BigInt(id)];
}
export function queryTerms(
  q: string,
  conditions: Array<string>,
  values: Array<SQLQueryBindings>,
  fields: { attachment: string; unread: string; at: string },
) {
  if (q.length > 2048) {
    throw new HttpError(400, "Query too long");
  }
  if (q.includes("\0")) {
    conditions.push("0");
    return "";
  }
  const terms: Array<string> = [];
  for (const [token] of q.matchAll(/(?:[^\s"]+|"[^"]*")+/gu)) {
    if (token === "has:attachment") {
      conditions.push(fields.attachment);
      continue;
    }
    if (token === "is:unread") {
      conditions.push(fields.unread);
      continue;
    }
    const date = /^(before|after):(.*)$/.exec(token);
    if (date) {
      const time = Date.parse(date[2] ?? "");
      if (!Number.isFinite(time)) {
        throw new HttpError(400, "Invalid date");
      }
      conditions.push(fields.at + " " + (date[1] === "before" ? "<" : ">=") + " ?");
      values.push(new Date(time).toISOString());
      continue;
    }
    const field = /^(from|to|subject):/.exec(token);
    const value = token
      .slice(field?.[0].length ?? 0)
      .replaceAll('"', "")
      .replaceAll(/[łŁ]/g, "l");
    if (value) {
      terms.push(
        (field
          ? { from: "sender", to: "recipients", subject: "subject" }[field[1] ?? ""] + ":"
          : "") +
          '"' +
          value +
          '"',
      );
    }
  }
  return terms.join(" AND ");
}
export function listQuery(
  db: Database,
  query: ThreadQuery = {},
  onlyUnread = false,
  threadId?: bigint,
) {
  const limit = pageSize(query.limit);
  const q = query.q?.trim() ?? "";
  const view = query.view ?? (q ? undefined : "inbox");
  const drafts = view === "drafts";
  const at = drafts ? "d.message_at" : "t.last_message_at",
    id = drafts ? "d.id" : "t.id";
  const conditions = ["t.merged_into IS NULL"];
  const values: Array<SQLQueryBindings> = [];
  if (threadId !== undefined) {
    conditions.push("t.id=?");
    values.push(threadId);
  } else {
    if (query.mailbox) {
      conditions.push(
        (drafts ? "d" : "t") + ".mailbox_id=(SELECT id FROM inbox_mailboxes WHERE uuid=?)",
      );
      values.push(query.mailbox);
    }
    if (query.identity) {
      // Filter the conversation before paging. Several deliveries can match the same identity.
      const sender = view === "sent";
      // Imported From keeps its original domain. Only non-ASCII senders need an IDNA lookup.
      const from = `CASE WHEN octet_length(m.from_address)=length(m.from_address)
        THEN m.from_address ELSE inbox_ascii_address(m.from_address) END`;
      const field = drafts
        ? "d.from_address"
        : sender
          ? from
          : `CASE m.direction WHEN 'inbound' THEN m.delivered_to ELSE ${from} END`;
      const domain = query.identity.startsWith("@");
      const match = domain ? `substr(${field}, -length(?))=?` : `${field}=?`;
      if (drafts) {
        conditions.push(match);
      } else {
        const sent = sender ? " AND m.direction='outbound'" : "";
        conditions.push(
          `EXISTS(SELECT 1 FROM inbox_messages m WHERE m.thread_id=t.id AND m.status!='draft'${sent} AND ${match})`,
        );
      }
      if (domain) {
        values.push(query.identity);
      }
      values.push(query.identity);
    }
    if (onlyUnread) {
      conditions.push("t.folder='inbox' AND t.unread_count>0");
    } else if (view === "sent") {
      conditions.push("t.has_sent=1");
    } else if (view === "starred") {
      conditions.push("t.is_starred=1");
    } else if (!view) {
      conditions.push("t.folder NOT IN ('trash','spam')");
    } else if (!drafts) {
      conditions.push("t.folder=?");
      values.push(view);
    }
    if (!drafts) {
      conditions.push("t.message_count>0");
    }
    const match = queryTerms(q, conditions, values, {
      attachment: drafts
        ? "EXISTS(SELECT 1 FROM inbox_attachments WHERE message_id=d.id)"
        : "t.has_attachments=1",
      unread: "t.unread_count>0",
      at,
    });
    if (match) {
      // For broad matches, walk threads in cursor order instead of sorting every hit.
      const hits = "SELECT rowid FROM inbox_messages_fts WHERE inbox_messages_fts MATCH ?";
      if (drafts) {
        conditions.push(`d.id IN (${hits})`);
      } else if (db.query(hits + " LIMIT 1 OFFSET 4096").get(match)) {
        conditions.push(
          `EXISTS(SELECT 1 FROM inbox_messages m INDEXED BY inbox_conversation WHERE m.thread_id=t.id AND m.id IN (${hits}))`,
        );
      } else {
        conditions.push(
          "t.id IN (SELECT m.thread_id FROM inbox_messages_fts CROSS JOIN inbox_messages m ON m.id=inbox_messages_fts.rowid WHERE inbox_messages_fts MATCH ?)",
        );
      }
      values.push(match);
    }
    if (query.before) {
      conditions.push(`(${at},${id}) < (?,?)`);
      values.push(...cursor(query.before));
    }
  }
  const fields = drafts
    ? `d.uuid draft_uuid,d.subject,d.snippet,d.to_json recipients_json,EXISTS(SELECT 1 FROM inbox_attachments WHERE message_id=d.id) has_attachments`
    : `(SELECT uuid FROM inbox_messages WHERE thread_id=t.id AND status='draft' ORDER BY message_at DESC,id DESC LIMIT 1) draft_uuid,t.subject,t.snippet,t.recipients_json,t.has_attachments`;
  const index = onlyUnread
    ? " INDEXED BY inbox_unread"
    : !view && conditions.includes("t.has_attachments=1")
      ? " INDEXED BY inbox_files_" + (query.mailbox ? "box" : "recent")
      : "";
  const sql = `SELECT ${id} id,t.uuid,(SELECT uuid FROM inbox_mailboxes WHERE id=t.mailbox_id) mailbox_uuid,t.participants_json,
 t.folder,t.unread_count,t.is_starred,t.message_count,t.send_problem,${at} last_message_at,${fields}
 FROM ${drafts ? "inbox_messages d JOIN inbox_threads t ON t.id=d.thread_id AND d.status='draft'" : "inbox_threads t" + index}
 WHERE ${conditions.join(" AND ")} ORDER BY ${at} DESC,${id} DESC LIMIT ?`;
  values.push(limit + 1);
  return { sql, values, limit };
}
export function listThreads(
  db: Database,
  query: ThreadQuery = {},
  onlyUnread = false,
  threadId?: bigint,
): ThreadPage {
  const { sql, values, limit } = listQuery(db, query, onlyUnread, threadId);
  const rows = db.query<Row, Array<SQLQueryBindings>>(sql).all(...values);
  const last = rows.length > limit ? rows[limit - 1] : null;
  return {
    threads: rows.slice(0, limit).map(summary),
    next: last ? Buffer.from(last.last_message_at + "|" + last.id).toString("base64url") : null,
  };
}
/**
 * The sender trust tier (#400) of one address in one mailbox: trusted when either mark is set,
 * seen when a contact row carries neither, unknown with no row. This is the one lookup the
 * antispam rules read (#408/#410); the address is folded as contacts are stored.
 */
export function senderTrust(db: Database, mailbox: string, address: string): SenderTrust {
  const folded = normalize(address);
  const row = db
    .query<{ trusted_manual: bigint; trusted_derived: bigint }, Array<SQLQueryBindings>>(
      `SELECT trusted_manual,trusted_derived FROM inbox_contacts
       WHERE mailbox_id=(SELECT id FROM inbox_mailboxes WHERE uuid=?) AND address=?`,
    )
    .get(mailbox, folded);
  const manual = !!row?.trusted_manual,
    derived = !!row?.trusted_derived;
  return {
    address: folded,
    tier: manual || derived ? "trusted" : row ? "seen" : "unknown",
    manual,
    derived,
  };
}

export function senderTier(db: Database, mailbox: string, address: string): SenderTier {
  return senderTrust(db, mailbox, address).tier;
}

export function contacts(db: Database, q: string, mailbox?: string, limit?: number) {
  const where = mailbox ? "mailbox_id=(SELECT id FROM inbox_mailboxes WHERE uuid=?) AND " : "";
  return db
    .query<Address, Array<SQLQueryBindings>>(`SELECT name,address FROM inbox_contacts WHERE ${where}
(instr(lower(address),lower(?)) OR instr(lower(name),lower(?))) ORDER BY last_at DESC LIMIT ?`)
    .all(...(mailbox ? [mailbox] : []), q, q, pageSize(limit));
}
