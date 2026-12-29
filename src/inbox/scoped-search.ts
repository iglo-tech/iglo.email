import type { Database, SQLQueryBindings } from "bun:sqlite";
import { addresses } from "@/inbox/columns";
import { localAddress } from "@/inbox/native-sender";
import { pageSize, queryTerms } from "@/inbox/search";
import type { Address, ThreadQuery, ThreadSummary } from "@/inbox/types";
import { normalizeLocalDomain } from "@/projects/domains";
import { HttpError } from "@/server/response";

export interface ScopedQuery extends Omit<ThreadQuery, "identity"> {
  domain?: string;
  address?: string;
  ownerOnly?: boolean;
}

export interface Attribution {
  project_id: string | null;
  project_slug: string | null;
}

export function badge(row: Attribution) {
  return row.project_id && row.project_slug ? { id: row.project_id, slug: row.project_slug } : null;
}

type Badge = NonNullable<ReturnType<typeof badge>>;
export interface ScopedSummary extends ThreadSummary {
  projects: Array<Badge>;
  has_owner_only: boolean;
  draft_count: number;
}

export interface Snapshot {
  db: Database;
  sql: string;
  params: Array<string>;
  revision: string;
  version: string;
  owner: boolean;
}

const files =
  "EXISTS(SELECT 1 FROM inbox_attachments WHERE message_id=m.id AND disposition!='embedded')";
export function selection(
  snapshot: Pick<Snapshot, "sql" | "params">,
  query: ScopedQuery,
  detail?: string | { uuids: ReadonlyArray<string>; messages: ReadonlyArray<string> | undefined },
  message?: string,
) {
  const values: Array<SQLQueryBindings> = [...snapshot.params];
  const conditions = ["t.merged_into IS NULL"];
  const q = query.q?.trim() ?? "";
  const exact =
    typeof detail === "string" || detail?.messages !== undefined || message !== undefined;
  const view = query.view ?? (q || exact ? undefined : "inbox");
  if (message !== undefined) {
    conditions.push("m.uuid=?");
    values.push(message);
  }
  if (typeof detail === "string") {
    conditions.push(
      "m.thread_id=(SELECT coalesce(merged_into,id) FROM inbox_threads WHERE uuid=?)",
    );
    values.push(detail);
  } else if (detail !== undefined) {
    conditions.push(
      "m.thread_id IN (SELECT coalesce(merged_into,id) FROM inbox_threads WHERE uuid IN (SELECT value FROM json_each(?)))",
    );
    values.push(JSON.stringify(detail.uuids));
    if (detail.messages) {
      conditions.push("m.uuid IN (SELECT value FROM json_each(?))");
      values.push(JSON.stringify(detail.messages));
    }
  }
  if (query.mailbox !== undefined) {
    conditions.push("m.mailbox_id=(SELECT id FROM inbox_mailboxes WHERE uuid=?)");
    values.push(query.mailbox);
  }
  if (query.ownerOnly) {
    conditions.push("m.project_id IS NULL");
  }
  if (query.domain !== undefined || query.address !== undefined) {
    const match = ["message_id=m.id"];
    if (query.domain !== undefined) {
      match.push("domain=?");
      values.push(normalizeLocalDomain(query.domain) ?? null);
    }
    if (query.address !== undefined) {
      match.push("address=?");
      values.push(localAddress(query.address.trim())?.address ?? null);
    }
    conditions.push("EXISTS(SELECT 1 FROM inbox_matches WHERE " + match.join(" AND ") + ")");
  }
  if (view === "drafts") {
    conditions.push("m.status='draft'");
  } else if (view === "sent") {
    conditions.push("m.direction='outbound' AND m.status!='draft'");
  } else if (view === "starred") {
    conditions.push("m.is_starred=1");
  } else if (view) {
    conditions.push("m.folder=?");
    values.push(view);
  } else if (q) {
    conditions.push("m.folder NOT IN ('trash','spam')");
  }
  const terms = queryTerms(q, conditions, values, {
    attachment: files,
    unread: "m.is_read=0 AND m.status!='draft'",
    at: "m.message_at",
  });
  if (terms) {
    conditions.push(
      "m.id IN (SELECT rowid FROM inbox_messages_fts WHERE inbox_messages_fts MATCH ?)",
    );
    values.push(terms);
  }
  return {
    sql: `WITH visible AS NOT MATERIALIZED (${snapshot.sql}),
      selected AS (SELECT m.id,m.thread_id,m.message_at,m.status,m.is_read,m.folder,m.spam_trash,m.is_starred,
      m.project_id,m.project_slug,t.uuid thread_uuid FROM visible m JOIN inbox_threads t ON t.id=m.thread_id
      WHERE ${conditions.join(" AND ")})`,
    values,
  };
}

interface Row extends Attribution {
  thread_uuid: string;
  mailbox_uuid: string;
  uuid: string;
  folder: ThreadSummary["folder"];
  subject: string;
  snippet: string;
  message_at: string;
  from_name: string;
  from_address: string;
  to_json: string;
  status: string;
  direction: string;
  refused_json: string;
  is_read: bigint;
  is_starred: bigint;
  has_files: bigint;
  page_key: string;
}

// Accumulate only the returned page, in message order. The query never sorts bodies.
class Summary {
  participants: Array<Address> = [];
  recipients: Array<Address> = [];
  projects = new Map<string, Badge>();
  ownerOnly = false;
  drafts = 0;
  draft: string | null = null;
  count = 0;
  unread = 0;
  starred = false;
  attachments = false;
  problem: ThreadSummary["send_problem"] = null;
  constructor(public latest: Row) {}
  add(row: Row) {
    const project = badge(row);
    if (project) {
      this.projects.set(project.id, project);
    } else {
      this.ownerOnly = true;
    }
    this.starred ||= !!row.is_starred;
    if (row.status === "draft") {
      this.drafts++;
      this.draft = row.uuid;
      if (!this.count) {
        this.latest = row;
      }
      return;
    }
    this.latest = row;
    this.count++;
    if (!row.is_read) {
      this.unread++;
    }
    this.attachments ||= !!row.has_files;
    if (
      this.participants.length < 10 &&
      !this.participants.some((p) => p.address === row.from_address)
    ) {
      this.participants.push({ address: row.from_address, name: row.from_name });
    }
    if (row.direction === "outbound") {
      this.recipients = addresses(row.to_json).slice(0, 10);
      const status = row.status;
      this.problem =
        status === "unknown" || status === "bounced" || status === "failed"
          ? status
          : status === "sent" && row.refused_json !== "[]"
            ? "refused"
            : null;
    }
  }
  result(): ScopedSummary {
    const m = this.latest;
    return {
      uuid: m.thread_uuid,
      mailbox_uuid: m.mailbox_uuid,
      folder: m.folder,
      subject: m.subject,
      snippet: m.snippet,
      last_message_at: m.message_at,
      participants: this.participants,
      recipients: this.count ? this.recipients : addresses(m.to_json).slice(0, 10),
      is_starred: this.starred,
      has_attachments: this.count ? this.attachments : !!m.has_files,
      message_count: this.count,
      unread_count: this.unread,
      send_problem: this.problem,
      draft_uuid: this.draft,
      draft_count: this.drafts,
      projects: [...this.projects.values()],
      has_owner_only: this.ownerOnly,
    };
  }
}

export function summaries(snapshot: Snapshot, query: ScopedQuery, detail?: string, unread = false) {
  const limit = pageSize(query.limit);
  const { sql, values } = selection(snapshot, query, detail);
  const binding = Bun.SHA256.hash(
    JSON.stringify([
      snapshot.revision,
      query.view,
      query.mailbox,
      query.domain,
      query.address,
      query.ownerOnly,
      query.q,
    ]),
    "hex",
  );
  let before = "";
  if (query.before) {
    const [key, at, uuid, extra] = Buffer.from(query.before, "base64url").toString().split("|");
    if (
      key !== binding ||
      !at ||
      !Number.isFinite(Date.parse(at)) ||
      !uuid ||
      extra !== undefined
    ) {
      throw new HttpError(400, "Invalid or stale cursor");
    }
    before = "AND (latest,page_key)<(?,?)";
    values.push(at, uuid);
  }
  const drafts = query.view === "drafts" && detail === undefined;
  const eligible = unread ? "unread>0" : drafts || detail !== undefined ? "1" : "messages>0";
  const group = drafts ? "s.id" : "s.thread_id";
  const rows = snapshot.db
    .query<Row, Array<SQLQueryBindings>>(`${sql},
    grouped AS (SELECT ${group} group_id,${drafts ? "d.uuid" : "s.thread_uuid"} page_key,
      coalesce(max(s.message_at) FILTER(WHERE s.status!='draft'),max(s.message_at)) latest,
      count(*) FILTER(WHERE s.status!='draft') messages,
      count(*) FILTER(WHERE s.status!='draft' AND s.is_read=0) unread
      FROM selected s ${drafts ? "JOIN inbox_messages d ON d.id=s.id" : ""} GROUP BY ${group}),
    page AS (SELECT * FROM grouped WHERE ${eligible} ${before} ORDER BY latest DESC,page_key DESC LIMIT ?)
    SELECT s.*,p.page_key,b.uuid mailbox_uuid,m.uuid,m.subject,m.snippet,m.direction,
      m.from_address,m.from_name,m.to_json,m.refused_json,${files} has_files
    FROM page p JOIN selected s ON ${group}=p.group_id JOIN inbox_messages m ON m.id=s.id
    JOIN inbox_mailboxes b ON b.id=m.mailbox_id
    ORDER BY p.latest DESC,p.page_key DESC,s.message_at,s.id`)
    .iterate(...values, limit + 1);
  const groups = new Map<string, Summary>();
  for (const row of rows) {
    const summary = groups.get(row.page_key) ?? new Summary(row);
    summary.add(row);
    groups.set(row.page_key, summary);
  }
  const threads = [...groups.values()].slice(0, limit).map((s) => s.result());
  const last = groups.size > limit ? threads.at(-1) : null;
  const next = last
    ? Buffer.from(
        [binding, last.last_message_at, drafts ? last.draft_uuid : last.uuid].join("|"),
      ).toString("base64url")
    : null;
  return { threads, next, revision: snapshot.revision, version: snapshot.version };
}
