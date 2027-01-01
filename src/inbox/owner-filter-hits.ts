// What the antispam rules recorded (#401), for the owner who decides which rule to enforce. The hits
// cover every project's mail, so like the spam samples they are served on the owner mount alone.
import type { Database } from "bun:sqlite";
import type { InboxScope } from "@/inbox/scope";
import type { FilterHit, FilterHitPage, Folder } from "@/inbox/types";
import { HttpError, ok } from "@/server/response";

const PAGE = 50;

interface Call {
  query: URLSearchParams;
  scope: InboxScope;
  revision: string;
  revalidate(): void;
}

interface HitRow {
  id: bigint;
  rule: string;
  mode: FilterHit["mode"];
  action: FilterHit["action"];
  reason: string;
  created_at: string;
  message_uuid: string;
  thread_uuid: string;
  folder: Folder;
  from_address: string;
  from_name: string;
  subject: string;
}

function filterHitPage(db: Database, rule: string | null, before: number | null): FilterHitPage {
  const rules = db
    .query<{ rule: string; shadow: bigint; enforce: bigint; kept: bigint; last_at: string }, []>(
      `SELECT h.rule,sum(h.mode='shadow') shadow,sum(h.mode='enforce') enforce,
       sum(s.folder IN ('inbox','archive')) kept,max(h.created_at) last_at
       FROM inbox_filter_hits h JOIN inbox_message_state s ON s.message_id=h.message_id
       GROUP BY h.rule ORDER BY h.rule`,
    )
    .all()
    .map((row) => ({
      rule: row.rule,
      shadow: Number(row.shadow),
      enforce: Number(row.enforce),
      kept: Number(row.kept),
      last_at: row.last_at,
    }));
  const rows = db
    .query<HitRow, [string | null, string | null, number | null, number | null, number]>(
      `SELECT h.id,h.rule,h.mode,h.action,h.reason,h.created_at,m.uuid message_uuid,t.uuid thread_uuid,
       s.folder,m.from_address,m.from_name,m.subject
       FROM inbox_filter_hits h JOIN inbox_messages m ON m.id=h.message_id
       JOIN inbox_message_state s ON s.message_id=m.id
       JOIN inbox_threads t ON t.id=m.thread_id
       WHERE (? IS NULL OR h.rule=?) AND (? IS NULL OR h.id<?) ORDER BY h.id DESC LIMIT ?`,
    )
    .all(rule, rule, before, before, PAGE + 1);
  const page = rows.slice(0, PAGE);
  return {
    rules,
    hits: page.map((row) => ({
      id: Number(row.id),
      rule: row.rule,
      mode: row.mode,
      action: row.action,
      reason: row.reason,
      at: row.created_at,
      message_uuid: row.message_uuid,
      thread_uuid: row.thread_uuid,
      folder: row.folder,
      from: { name: row.from_name, address: row.from_address },
      subject: row.subject,
    })),
    next: rows.length > PAGE ? Number(page.at(-1)?.id) : null,
  };
}

export function ownerFilterHitRoutes(db: Database) {
  return [
    {
      method: "GET" as const,
      path: "/filter-hits",
      permission: "inbox:get" as const,
      handler(call: Call) {
        const { query, revision } = call;
        if (call.scope.kind !== "owner") {
          throw new HttpError(403);
        }
        call.revalidate();
        const before = query.get("before");
        if (before !== null && !/^[1-9]\d{0,14}$/.test(before)) {
          throw new HttpError(400, "Invalid before");
        }
        const response = ok(
          filterHitPage(db, query.get("rule"), before === null ? null : Number(before)),
        );
        response.headers.set("X-Inbox-Revision", revision);
        return response;
      },
    },
  ];
}
