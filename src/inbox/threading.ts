import { references, addresses } from "@/inbox/columns";
import type { Database } from "bun:sqlite";
import type { Folder, Address } from "@/inbox/types";
import { messageId } from "@/inbox/mime";
import { must } from "@/invariant";

export const MONTH = 30 * 86_400_000;
export function ref(value: string) {
  const id = messageId(value).toLowerCase();
  const ses = /^([^@]+)@(?:[a-z0-9-]+\.)*amazonses\.com$/.exec(id);
  return ses ? "ses:" + ses[1] : id;
}
const prefix = /^(?:(?:re|odp|aw|sv|antw|res|ré|r)\s*(?:\[\d+\])?\s*:\s*)+/iu;
export function normalizedSubject(subject: string) {
  return subject.trim().replace(prefix, "").replaceAll(/\s+/gu, " ").toLowerCase();
}
export function discarded(folder: Folder) {
  return folder === "spam" || folder === "trash";
}
export function visible(a: Folder, b: Folder): Folder {
  if (a === "inbox" || b === "inbox") {
    return "inbox";
  }
  return a === "archive" || b === "archive" ? "archive" : "trash";
}
export interface ThreadRow {
  id: bigint;
  uuid: string;
  mailbox_id: bigint;
  folder: Folder;
  trashed_at: string | null;
  spam_trash: bigint;
  is_starred: bigint;
  message_count: bigint;
}
interface Link {
  scoped?: boolean;
  mailbox: bigint;
  ids: Array<string>;
  subject: string;
  correspondent: string;
  at: string;
  now: string;
  folder: Folder;
  starred: boolean;
  /**
   * A muted copy (#402): it never joins an inbox-folder thread — inbox matches and the subject
   * fallback are skipped (not merged), so the existing conversation stays put and muted replies
   * thread among themselves in the archive.
   */
  muted?: boolean;
}
export class Threading {
  constructor(private db: Database) {}
  /** The thread, or the one it was merged into. */
  get(id: bigint) {
    return must(
      this.db
        .query<ThreadRow, [bigint]>(
          "SELECT t.* FROM inbox_threads a JOIN inbox_threads t ON t.id=coalesce(a.merged_into,a.id) WHERE a.id=?",
        )
        .get(id),
      "inbox thread",
    );
  }
  find(uuid: string) {
    return this.db
      .query<ThreadRow, [string]>(
        "SELECT t.* FROM inbox_threads a JOIN inbox_threads t ON t.id=coalesce(a.merged_into,a.id) WHERE a.uuid=?",
      )
      .get(uuid);
  }
  create(link: Link) {
    return must(
      this.db
        .query<
          ThreadRow,
          [string, bigint, string, string, Folder, string | null, boolean, string, string, string]
        >(`INSERT INTO inbox_threads(uuid,mailbox_id,subject,normalized_subject,folder,trashed_at,is_starred,last_message_at,created_at,updated_at)
VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING *`)
        .get(
          crypto.randomUUID(),
          link.mailbox,
          link.subject,
          normalizedSubject(link.subject),
          link.folder,
          discarded(link.folder) ? link.now : null,
          link.starred,
          link.at,
          link.now,
          link.now,
        ),
      "inbox row",
    );
  }
  private fallback(link: Link) {
    if (!link.correspondent || !prefix.test(link.subject)) {
      return null;
    }
    const subject = normalizedSubject(link.subject);
    if (!subject) {
      return null;
    }
    const at = Date.parse(link.at);
    return this.db
      .query<
        ThreadRow,
        [bigint, string, string, string, string, string]
      >(`SELECT t.* FROM inbox_threads t
WHERE t.mailbox_id=? AND t.normalized_subject=? AND t.merged_into IS NULL AND t.folder!='spam' AND t.spam_trash=0
${link.muted ? "AND t.folder!='inbox'" : ""}
AND t.last_message_at BETWEEN ? AND ? AND EXISTS (
 SELECT 1 FROM inbox_messages m WHERE m.thread_id=t.id AND m.status!='draft' AND
 ${link.scoped ? "EXISTS(SELECT 1 FROM inbox_message_state s WHERE s.message_id=m.id AND s.folder!='spam' AND s.spam_trash=0) AND" : ""}
 ((m.direction='inbound' AND m.from_address=?) OR (m.direction='outbound' AND
 EXISTS(SELECT 1 FROM json_each(m.to_json) WHERE json_extract(value,'$.address')=? COLLATE NOCASE))))
ORDER BY t.last_message_at DESC,t.id DESC LIMIT 1`)
      .get(
        link.mailbox,
        subject,
        new Date(at - MONTH).toISOString(),
        new Date(at + MONTH).toISOString(),
        link.correspondent,
        link.correspondent,
      );
  }
  /**
   * Whether these references name an existing thread of the mailbox that is neither spam nor
   * spam-trashed (#408): the refs lookup `link` makes, minus the subject fallback, so only a
   * reply proven by `In-Reply-To`/`References` counts.
   */
  replyInThread(mailbox: bigint, ids: ReadonlyArray<string>) {
    const refs = [...new Set(ids.flatMap((id) => (id ? [ref(id)] : [])))];
    if (!refs.length) {
      return false;
    }
    return !!this.db
      .query<{ found: bigint }, [bigint, string]>(
        `SELECT 1 found FROM inbox_threads WHERE folder!='spam' AND spam_trash=0 AND id IN
(SELECT thread_id FROM inbox_refs WHERE mailbox_id=? AND ref IN (SELECT value FROM json_each(?))) LIMIT 1`,
      )
      .get(mailbox, JSON.stringify(refs));
  }
  link(link: Link, existing?: ThreadRow) {
    if (link.folder === "spam") {
      return this.create(link);
    }
    const refs = [...new Set(link.ids.filter(Boolean).map(ref))];
    let matches = this.db
      .query<ThreadRow, [bigint, string]>(`SELECT * FROM inbox_threads WHERE id IN
(SELECT thread_id FROM inbox_refs WHERE mailbox_id=? AND ref IN (SELECT value FROM json_each(?))) ORDER BY id`)
      .all(link.mailbox, JSON.stringify(refs));
    if (existing && !matches.some((row) => row.id === existing.id)) {
      matches.push(existing);
    }
    if (link.muted) {
      // Archive matches win and inbox threads are neither joined nor merged into the archive
      // thread: a muted reply to an inbox conversation starts its own archive thread, and later
      // muted replies find that thread by its own refs before the skipped inbox one.
      matches = matches.filter((row) => row.folder !== "inbox");
      matches.sort(
        (a, b) =>
          Number(a.folder !== "archive") - Number(b.folder !== "archive") || Number(a.id - b.id),
      );
    } else if (matches.length > 1) {
      matches.sort((a, b) => Number(a.id - b.id));
    }
    const target = matches[0] ?? this.fallback(link) ?? this.create(link);
    let folder = visible(target.folder, link.folder);
    let starred = link.starred || !!target.is_starred;
    for (const row of matches.slice(1)) {
      folder = visible(folder, row.folder);
      starred ||= !!row.is_starred;
      this.db.run("UPDATE inbox_messages SET thread_id=? WHERE thread_id=?", [target.id, row.id]);
      this.db.run("UPDATE inbox_refs SET thread_id=? WHERE thread_id=?", [target.id, row.id]);
      this.db.run("UPDATE inbox_threads SET merged_into=? WHERE id=? OR merged_into=?", [
        target.id,
        row.id,
        row.id,
      ]);
    }
    this.db.run("UPDATE inbox_threads SET folder=?,trashed_at=?,is_starred=? WHERE id=?", [
      folder,
      folder === "trash" ? target.trashed_at : null,
      starred,
      target.id,
    ]);
    for (const id of refs) {
      this.db
        .query("INSERT OR IGNORE INTO inbox_refs(mailbox_id,ref,thread_id) VALUES(?,?,?)")
        .run(link.mailbox, id, target.id);
    }
    return this.get(target.id);
  }
  register(thread: ThreadRow, now: string, message?: bigint) {
    if (thread.folder === "spam" || thread.spam_trash) {
      return thread;
    }
    const rows = this.db
      .query<
        {
          rfc_message_id: string;
          sent_message_id: string;
          ses_id: string;
          in_reply_to: string;
          references_json: string;
        },
        [bigint, bigint | null, bigint | null]
      >(
        `SELECT rfc_message_id,sent_message_id,ses_id,in_reply_to,references_json FROM inbox_messages WHERE thread_id=? AND status!='draft' AND (? IS NULL OR id=?)`,
      )
      .all(thread.id, message ?? null, message ?? null);
    let target = thread;
    for (const row of rows) {
      const ids = [
        row.rfc_message_id,
        row.sent_message_id,
        row.ses_id ? "ses:" + row.ses_id : "",
        row.in_reply_to,
        ...references(row.references_json),
      ];
      target = this.link(
        {
          mailbox: target.mailbox_id,
          ids,
          subject: "",
          correspondent: "",
          at: now,
          now,
          folder: target.folder,
          starred: false,
        },
        target,
      );
    }
    return target;
  }
  move(thread: ThreadRow, folder: Folder, now: string) {
    if (thread.folder === folder) {
      return thread;
    }
    const isolated = thread.folder === "spam" || !!thread.spam_trash;
    this.db.run("UPDATE inbox_threads SET folder=?,spam_trash=?,trashed_at=? WHERE id=?", [
      folder,
      isolated && folder === "trash",
      discarded(folder) ? now : null,
      thread.id,
    ]);
    if (folder === "spam") {
      this.db.run("DELETE FROM inbox_refs WHERE thread_id=?", [thread.id]);
    }
    const moved = this.get(thread.id);
    return isolated && !discarded(folder) ? this.register(moved, now) : moved;
  }
  refresh(id: bigint, now: string) {
    const participants: Array<Address> = [];
    for (const person of this.db
      .query<Address, [bigint]>(
        `SELECT from_address AS address,from_name AS name FROM inbox_messages WHERE thread_id=? AND status!='draft' ORDER BY message_at,id`,
      )
      .iterate(id)) {
      if (!participants.some((p) => p.address === person.address)) {
        participants.push(person);
      }
      if (participants.length === 10) {
        break;
      }
    }
    const sent = this.db
      .query<{ status: string; to_json: string; refused_json: string }, [bigint]>(
        `SELECT status,to_json,refused_json FROM inbox_messages WHERE thread_id=? AND direction='outbound' AND status!='draft' ORDER BY message_at DESC,id DESC LIMIT 1`,
      )
      .get(id);
    const latest = this.db
      .query<{ snippet: string; message_at: string; subject: string }, [bigint]>(
        `SELECT snippet,message_at,subject FROM inbox_messages WHERE thread_id=? ORDER BY status='draft',message_at DESC,id DESC LIMIT 1`,
      )
      .get(id);
    if (!latest) {
      this.db.run("DELETE FROM inbox_threads WHERE id=?", [id]);
      return;
    }
    const refused = sent?.status === "sent" && sent.refused_json !== "[]" ? "refused" : null;
    const problem =
      sent && ["unknown", "failed", "bounced"].includes(sent.status) ? sent.status : refused;
    this.db.run(
      `UPDATE inbox_threads SET (message_count,unread_count,has_attachments)=(
 SELECT count(*),coalesce(sum(1-is_read),0),coalesce(max(EXISTS(SELECT 1 FROM inbox_attachments WHERE message_id=m.id AND disposition!='embedded')),0)
 FROM inbox_messages m WHERE thread_id=? AND status!='draft'),
 participants_json=?,recipients_json=?,has_sent=?,send_problem=?,snippet=?,last_message_at=?,updated_at=? WHERE id=?`,
      [
        id,
        JSON.stringify(participants),
        sent ? JSON.stringify(addresses(sent.to_json).slice(0, 10)) : "[]",
        !!sent,
        problem,
        latest.snippet,
        latest.message_at,
        now,
        id,
      ],
    );
  }
}
