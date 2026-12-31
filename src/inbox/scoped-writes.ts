import type { SQLQueryBindings } from "bun:sqlite";
import { writeTransaction } from "@/db/transaction";
import { references } from "@/inbox/columns";
import { visibleMessages } from "@/inbox/scope";
import type { InboxScope } from "@/inbox/scope";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { selection } from "@/inbox/scoped-search";
import type { ScopedQuery } from "@/inbox/scoped-search";
import type { InboxStore } from "@/inbox/store";
import { discarded, MONTH, normalizedSubject, ref, Threading } from "@/inbox/threading";
import type {
  Folder,
  RetroSweepPreview,
  RetroSweepResult,
  SenderBlockKind,
  SenderBlockRetroactive,
  SenderBlockRetroactiveResult,
  SenderTrust,
  SenderTrustInput,
  ThreadsPatch,
} from "@/inbox/types";
import type { FilterBrand } from "@/inbox/brands";
import {
  evaluateRetroCandidates,
  retroHits,
  retroSelection,
  retroSpamLookup,
} from "@/inbox/retro-sweep";
import type { RetroCandidate } from "@/inbox/retro-sweep";
import { deleteSpamSample, recordSpamSamples } from "@/inbox/spam-memory";
import { senderMatch } from "@/intake/blocks";
import { HttpError } from "@/server/response";
import { refuseWhileHeld } from "@/settings/hold";

interface Guard {
  revision: string;
  version?: string | null;
}

interface Target {
  id: bigint;
  thread_id: bigint;
  uuid: string;
  project_id: string | null;
  folder: Folder;
  status: string;
  spam_trash: bigint;
}

/** A patch or delete refused because the conversation changed under it: count it skipped, not failed. */
function threadRefused(error: unknown) {
  return error instanceof HttpError && (error.status === 404 || error.status === 409);
}

export class ScopedInboxWrites {
  constructor(
    private store: InboxStore,
    private scope: InboxScope,
    private assertWritable: () => void,
    private canChange: (uuid: string, projectId: string | null) => boolean,
  ) {}

  private check() {
    this.store.checkActive();
    this.assertWritable();
    refuseWhileHeld(this.store.db);
  }

  private targets(
    uuids: ReadonlyArray<string>,
    guard: Guard,
    query: ScopedQuery,
    messages?: ReadonlyArray<string>,
  ) {
    this.check();
    const { db } = this.store;
    if (!uuids.length || uuids.length > 200) {
      throw new HttpError(400, "Expected 1 to 200 threads");
    }
    const reads = new ScopedInboxReads(db, this.scope);
    if (reads.revision() !== guard.revision || (!messages && reads.version() !== guard.version)) {
      throw new HttpError(409, "Reload the conversation");
    }
    const { sql, values } = selection(visibleMessages(db, this.scope), query, { uuids, messages });
    const rows = db
      .query<Target & { requested: string; thread_uuid: string }, Array<SQLQueryBindings>>(`${sql}
      SELECT s.id,s.thread_id,s.thread_uuid,m.uuid,s.project_id,s.folder,s.status,s.spam_trash,t.uuid requested
      FROM selected s JOIN inbox_messages m ON m.id=s.id
      JOIN inbox_threads t ON coalesce(t.merged_into,t.id)=s.thread_id
      WHERE t.uuid IN (SELECT value FROM json_each(?))`)
      .all(...values, JSON.stringify(uuids));
    if (new Set(rows.map((r) => r.requested)).size !== new Set(uuids).size) {
      throw new HttpError(404);
    }
    const selected = [...new Map(rows.map((row) => [row.id, row])).values()];
    if (messages && selected.length !== new Set(messages).size) {
      throw new HttpError(404);
    }
    if (selected.some((row) => !this.canChange(row.uuid, row.project_id))) {
      throw new HttpError(503, "Inbox changes are held");
    }
    return selected;
  }

  patch(
    input: ThreadsPatch,
    guard: Guard,
    query: ScopedQuery = {},
    messages?: ReadonlyArray<string>,
  ) {
    this.check();
    const { db, clock } = this.store;
    return writeTransaction(db, () => {
      const rows = this.targets(input.uuids, guard, query, messages);
      const now = clock.now().toISOString();
      const ids = JSON.stringify(rows.map((row) => String(row.id)));
      const threads = new Set(rows.map((row) => row.thread_id));
      if (input.read === true) {
        db.run(
          `UPDATE inbox_messages SET is_read=1 WHERE id IN (SELECT value FROM json_each(?)) AND is_read=0
          AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(?) seen WHERE seen.value->>'uuid'=inbox_messages.uuid
          AND seen.value->>'status'=inbox_messages.status AND seen.value->>'refused'=json_array_length(refused_json)))`,
          [ids, input.seen ? 1 : null, JSON.stringify(input.seen ?? [])],
        );
      } else if (input.read === false) {
        db.run(
          `UPDATE inbox_messages SET is_read=0 WHERE id IN (
          SELECT id FROM (SELECT id,row_number() OVER(PARTITION BY thread_id ORDER BY message_at DESC,id DESC) pos
            FROM inbox_messages WHERE direction='inbound' AND id IN (SELECT value FROM json_each(?))) WHERE pos=1)`,
          [ids],
        );
      }
      if (input.starred !== undefined) {
        db.run(
          "UPDATE inbox_message_state SET is_starred=? WHERE message_id IN (SELECT value FROM json_each(?))",
          [input.starred, ids],
        );
        if (input.starred) {
          // Starring trusts the visible senders of these conversations from then on (#400),
          // as the legacy patch does; un-starring revokes nothing.
          const { sql, params } = visibleMessages(db, this.scope);
          const senders = db
            .query<{ mailbox_id: bigint; address: string; name: string }, Array<SQLQueryBindings>>(
              `WITH visible AS NOT MATERIALIZED (${sql})
SELECT DISTINCT m.mailbox_id,m.from_address address,m.from_name name FROM visible m
WHERE m.direction='inbound' AND m.thread_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
AND trim(m.from_address)<>''`,
            )
            .all(...params, JSON.stringify([...threads].map(String)));
          for (const sender of senders) {
            this.store.trust(sender.mailbox_id, now, [sender]);
          }
        }
      }
      if (input.folder) {
        // A manual move to spam teaches the instance-wide memory (#403), as the legacy patch
        // does: one sample per visible inbound, non-draft message this patch moves out of a
        // non-spam folder, in this transaction. Messages already in spam or spam-trashed are
        // not a manual report and teach nothing.
        if (input.folder === "spam") {
          recordSpamSamples(
            db,
            db
              .query<{ address: string; subject: string; text: string }, [string]>(
                `SELECT m.from_address address,m.subject,m.text_body text FROM inbox_messages m
JOIN inbox_message_state s ON s.message_id=m.id
WHERE m.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
AND m.direction='inbound' AND m.status!='draft' AND s.folder!='spam' AND s.spam_trash=0`,
              )
              .all(ids),
            now,
          );
        }
        db.run(
          `UPDATE inbox_message_state SET folder=?,trashed_at=?,spam_trash=(?='trash' AND (folder='spam' OR spam_trash=1))
          WHERE message_id IN (SELECT value FROM json_each(?)) AND folder!=?`,
          [input.folder, discarded(input.folder) ? now : null, input.folder, ids, input.folder],
        );
        const isolated = rows.filter((row) => row.folder === "spam" || row.spam_trash);
        if (input.folder === "spam" || isolated.length) {
          for (const thread of threads) {
            this.rebuild(thread, now);
          }
          if (!discarded(input.folder)) {
            const threading = new Threading(db);
            for (const row of isolated) {
              const thread = threading.register(threading.get(row.thread_id), now, row.id);
              threading.refresh(thread.id, now);
            }
          }
        }
      }
      db.run("UPDATE inbox_state SET version=version+1");
      const affected = rows.filter((row) => !input.folder || row.folder !== input.folder);
      return {
        changed: threads.size,
        messages: affected.map((row) => row.uuid),
        previous: input.folder
          ? affected.map(({ uuid, thread_uuid, folder }) => ({ uuid, thread_uuid, folder }))
          : [],
        revision: new ScopedInboxReads(db, this.scope).revision(),
        version: new ScopedInboxReads(db, this.scope).version(),
      };
    });
  }

  /**
   * Sets or clears the manual always-allow mark for one sender in one mailbox (#400), in this
   * scope: the owner may mark any mailbox; a project only an address appearing in mail visible
   * to it in that mailbox, else 404. Only the manual flag moves; history-derived trust stays.
   */
  setSenderTrust(input: SenderTrustInput): SenderTrust {
    this.check();
    const { db, clock } = this.store;
    return writeTransaction(db, () => {
      const reads = new ScopedInboxReads(db, this.scope);
      const box = reads.trustBox(input.mailbox, input.address);
      if (box === null) {
        throw new HttpError(404);
      }
      this.store.manualTrustAt(
        box,
        clock.now().toISOString(),
        { name: input.name ?? "", address: input.address },
        input.trusted,
      );
      return reads.senderTrust(input.mailbox, input.address);
    });
  }

  /**
   * Forgets one spam sample (#403) from the instance memory. The HTTP caller is the owner
   * mount only (src/inbox/owner-spam-samples.ts, #403 review): no project mount reaches
   * this in shared mode, like sender-blocks. Copies already filed in spam stay filed; only
   * later matching stops. An unknown id is 404.
   */
  deleteSpamSample(id: number): void {
    this.check();
    const { db } = this.store;
    writeTransaction(db, () => {
      if (!deleteSpamSample(db, id)) {
        throw new HttpError(404);
      }
    });
  }

  async deleteThreads(
    uuids: ReadonlyArray<string>,
    guard: Guard,
    query: ScopedQuery = {},
    messages?: ReadonlyArray<string>,
  ) {
    this.check();
    const { db, clock } = this.store;
    const result = writeTransaction(db, () => {
      const rows = this.targets(uuids, guard, query, messages);
      if (rows.some((row) => !discarded(row.folder) || this.busy(row))) {
        throw new HttpError(409, "Move to trash and finish sending first");
      }
      return {
        ...this.drop(rows, clock.now().toISOString()),
        revision: new ScopedInboxReads(db, this.scope).revision(),
        version: new ScopedInboxReads(db, this.scope).version(),
      };
    });
    for (const files of result.files) {
      await this.store.files.discard(files);
    }
    return { changed: result.changed, revision: result.revision, version: result.version };
  }

  /**
   * The visible messages of the conversations a sender pass (#398, #404) matches in this scope,
   * with the threads that hold a draft anywhere in them. The one enumeration the retroactive
   * block and "Report spam from this sender" count and move from.
   */
  private senderThreads(kind: SenderBlockKind, value: string, mailbox: string | undefined) {
    const { db } = this.store;
    const run = () => {
      const { sql, params } = visibleMessages(db, this.scope);
      const match = senderMatch("m.from_address", kind, value);
      const rows = db
        .query<
          { thread_id: bigint; thread_uuid: string; uuid: string; status: string },
          Array<string | null>
        >(`WITH visible AS NOT MATERIALIZED (${sql}),
        matched AS (SELECT DISTINCT m.thread_id FROM visible m
          WHERE m.direction='inbound' AND m.status!='draft' AND m.folder IN ('inbox','archive')
          AND (? IS NULL OR m.mailbox_id=(SELECT id FROM inbox_mailboxes WHERE uuid=?))
          AND ${match.condition})
        SELECT m.thread_id,t.uuid thread_uuid,m.uuid,m.status
        FROM visible m JOIN matched ct ON ct.thread_id=m.thread_id
        JOIN inbox_threads t ON t.id=m.thread_id
        WHERE t.merged_into IS NULL AND m.folder IN ('inbox','archive')
        ORDER BY m.thread_id,m.id`)
        .all(...params, mailbox ?? null, mailbox ?? "", ...match.params);
      const ids = [...new Set(rows.map((row) => row.thread_id))];
      const drafts = new Set(
        db
          .query<{ thread_id: bigint }, [string]>(
            `SELECT DISTINCT thread_id FROM inbox_messages WHERE status='draft'
             AND thread_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
          )
          .all(JSON.stringify(ids.map(String)))
          .map((row) => row.thread_id),
      );
      return { rows, drafts };
    };
    return db.inTransaction ? run() : db.transaction(run)();
  }

  /** How many conversations "Report spam from this sender" (#404) would move, before it runs. */
  countSpamFromSender(kind: SenderBlockKind, value: string, mailbox: string | undefined): number {
    this.check();
    const { rows } = this.senderThreads(kind, value, mailbox);
    return new Set(rows.map((row) => row.thread_uuid)).size;
  }

  /**
   * "Report spam from this sender" (#404): the retroactive pass with the spam target and no rule
   * behind it, so messages already in spam or trash stay isolated and one conversation still
   * comes back alone with "Not spam". A conversation with a draft moves with its draft in it, as
   * a patch moves it; the draft stays listed under Drafts.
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
   * The stored inbound messages a retro-sweep (#405) may judge in this scope: visible
   * inbox/archive messages of conversations with no draft anywhere in them (a draft protects
   * its conversation from the sweep), narrowed to `only` conversations when given. The text
   * body is selected only when the spam-memory rule was asked for, and attachment metadata
   * only for the dangerous-attachment rule — the other rules judge verdicts, tier, references,
   * subject and sender, all light. One snapshot transaction, like the sender passes'.
   */
  private retroCandidates(
    rules: ReadonlyArray<{ readonly id: string }>,
    only?: ReadonlyArray<string>,
  ): Array<RetroCandidate> {
    const { db } = this.store;
    const run = () => {
      const { sql, params } = visibleMessages(db, this.scope);
      const text = rules.some((rule) => rule.id === "spam-memory");
      const rows = db
        .query<RetroCandidate, Array<string>>(
          `WITH visible AS NOT MATERIALIZED (${sql})
        SELECT m.id,m.thread_id,t.uuid thread_uuid,m.uuid,m.mailbox_id,b.uuid mailbox_uuid,
        m.from_address,m.from_name,m.subject,${text ? "m.text_body" : "'' text_body"},m.auth_json,
        m.in_reply_to,m.references_json,m.message_at
        FROM visible m JOIN inbox_threads t ON t.id=m.thread_id
        JOIN inbox_mailboxes b ON b.id=m.mailbox_id
        WHERE t.merged_into IS NULL AND m.direction='inbound' AND m.status!='draft'
        AND m.folder IN ('inbox','archive')
        AND NOT EXISTS (SELECT 1 FROM inbox_messages d WHERE d.thread_id=m.thread_id AND d.status='draft')
        ${only ? "AND t.uuid IN (SELECT value FROM json_each(?))" : ""}
        ORDER BY m.thread_id,m.message_at,m.id`,
        )
        .all(...params, ...(only ? [JSON.stringify(only)] : []));
      if (!rules.some((rule) => rule.id === "dangerous-attachment") || !rows.length) {
        return rows;
      }
      const parts = db
        .query<{ message_id: bigint; filename: string; content_type: string }, [string]>(
          `SELECT message_id,filename,content_type FROM inbox_attachments
           WHERE message_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) ORDER BY id`,
        )
        .all(JSON.stringify(rows.map((row) => String(row.id))));
      const byMessage = new Map<string, Array<{ filename: string; content_type: string }>>();
      for (const part of parts) {
        const key = String(part.message_id);
        const locked = byMessage.get(key) ?? [];
        locked.push(part);
        byMessage.set(key, locked);
      }
      return rows.map((row) => ({ ...row, attachments: byMessage.get(String(row.id)) ?? [] }));
    };
    return db.inTransaction ? run() : db.transaction(run)();
  }

  /** The lookups a stored-message judgement reads in this scope (#405): tier scope-checked (#400). */
  private retroLookups(brands: ReadonlyArray<FilterBrand> | undefined) {
    const reads = new ScopedInboxReads(this.store.db, this.scope);
    const threading = new Threading(this.store.db);
    return {
      tier: (mailbox: string, address: string) => reads.senderTier(mailbox, address),
      replyInThread: (mailbox: bigint, ids: ReadonlyArray<string>) =>
        threading.replyInThread(mailbox, ids),
      brands,
    };
  }

  /**
   * Preview a retro-sweep (#405) in this scope: the visible inbox/archive conversations whose
   * stored inbound mail the selected rules judge spam. Nothing moves and nothing is counted —
   * the answer is the same enumeration apply re-runs. A project scope sees only its own
   * copies, so a match in another project's mail is never previewed here.
   */
  retroPreview(
    requested: ReadonlyArray<string> | undefined,
    brands: ReadonlyArray<FilterBrand> | undefined,
  ): RetroSweepPreview {
    this.check();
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
      retroSpamLookup(this.store.db),
      this.store.clock.now().toISOString(),
    );
    return { hits: retroHits(matches, selection.rules), skipped_rules: selection.skipped };
  }

  /**
   * Apply a retro-sweep (#405) to the named conversations in this scope: every one is
   * re-judged now, so a conversation that stopped matching since the preview (its sender
   * trusted in the meantime, say) is skipped, never moved on the preview's word. Shared
   * folders are per message, so only the still-matching visible messages move — through the
   * scoped patch's explicit-messages path, samples included (#403) — and the rest of a mixed
   * conversation stays where it was. Moves run in batches of 200 conversations; a
   * conversation changed under the action is counted skipped. There is no mixed skip in
   * shared mode, so `skipped_mixed` is 0.
   */
  retroApply(
    threads: ReadonlyArray<string>,
    requested: ReadonlyArray<string> | undefined,
    brands: ReadonlyArray<FilterBrand> | undefined,
  ): RetroSweepResult {
    this.check();
    const { db } = this.store;
    const selection = retroSelection(requested);
    const wanted = [...new Set(threads)];
    const matches = evaluateRetroCandidates(
      this.retroCandidates(selection.rules, wanted),
      selection.rules,
      this.retroLookups(brands),
      retroSpamLookup(db),
      this.store.clock.now().toISOString(),
    );
    const movable = new Map<string, Array<string>>();
    for (const match of matches) {
      if (!match.ruleIds.length) {
        continue;
      }
      const locked = movable.get(match.row.thread_uuid) ?? [];
      locked.push(match.row.uuid);
      movable.set(match.row.thread_uuid, locked);
    }
    const candidates = [...movable].map(([uuid, messages]) => ({ uuid, messages }));
    let skipped = wanted.length - candidates.length;
    let moved = 0;
    const move = (batch: Array<{ uuid: string; messages: Array<string> }>) => {
      const guard = () => ({ revision: new ScopedInboxReads(db, this.scope).revision() });
      try {
        return this.patch(
          { uuids: batch.map((one) => one.uuid), folder: "spam" },
          guard(),
          {},
          batch.flatMap((one) => one.messages),
        ).changed;
      } catch (error) {
        if (!threadRefused(error)) {
          throw error;
        }
        let changed = 0;
        for (const one of batch) {
          try {
            changed += this.patch(
              { uuids: [one.uuid], folder: "spam" },
              guard(),
              {},
              one.messages,
            ).changed;
          } catch (error_) {
            if (!threadRefused(error_)) {
              throw error_;
            }
            skipped++;
          }
        }
        return changed;
      }
    };
    for (let at = 0; at < candidates.length; at += 200) {
      moved += move(candidates.slice(at, at + 200));
    }
    return { moved, skipped, skipped_mixed: 0 };
  }

  /**
   * A block's retroactive pass (#398) over this scope, through this scope's own patch and
   * delete paths: a matching conversation is one with a visible inbound, non-draft message
   * from the rule's sender in inbox or archive (stored mail carries no envelope MAIL FROM, so
   * the header From is what can match). The conversation's visible inbox/archive messages move
   * together, as an explicit-messages patch from the app moves them — our replies and other
   * senders' messages in it included — so one can still be brought back with "Not spam";
   * messages already in spam or trash stay isolated where they are. A `delete` target first
   * parks the messages in trash, then deletes them; a conversation with a draft anywhere in
   * it, or one still being sent, is left in place and counted skipped, as the purge leaves it
   * (#398). Mailbox scope is the caller's to pass; an unknown mailbox uuid matches nothing.
   */
  async retroactiveBlock(
    kind: SenderBlockKind,
    value: string,
    mailbox: string | undefined,
    target: SenderBlockRetroactive,
  ): Promise<SenderBlockRetroactiveResult> {
    this.check();
    const { db } = this.store;
    const { rows, drafts } = this.senderThreads(kind, value, mailbox);
    let skipped = 0;
    const threads = new Map<
      string,
      { thread_id: bigint; messages: Array<string>; sending: boolean }
    >();
    for (const row of rows) {
      const thread = threads.get(row.thread_uuid) ?? {
        thread_id: row.thread_id,
        messages: [],
        sending: false,
      };
      thread.messages.push(row.uuid);
      thread.sending ||= row.status === "sending";
      threads.set(row.thread_uuid, thread);
    }
    const candidates = [...threads].flatMap(([uuid, thread]) => {
      if (
        target === "delete" &&
        (drafts.has(thread.thread_id) ||
          thread.sending ||
          thread.messages.some((message) => this.store.isSending(message)))
      ) {
        skipped++;
        return [];
      }
      return [{ uuid, messages: thread.messages }];
    });
    const folder = target === "delete" ? "trash" : target;
    const move = (batch: Array<{ uuid: string; messages: Array<string> }>) => {
      const guard = () => ({ revision: new ScopedInboxReads(db, this.scope).revision() });
      try {
        return {
          changed: this.patch(
            { uuids: batch.map((one) => one.uuid), folder },
            guard(),
            {},
            batch.flatMap((one) => one.messages),
          ).changed,
          parked: batch,
        };
      } catch (error) {
        if (!threadRefused(error)) {
          throw error;
        }
        let changed = 0;
        const parked: Array<{ uuid: string; messages: Array<string> }> = [];
        for (const one of batch) {
          try {
            changed += this.patch({ uuids: [one.uuid], folder }, guard(), {}, one.messages).changed;
            parked.push(one);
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
    for (let at = 0; at < candidates.length; at += 200) {
      const batch = candidates.slice(at, at + 200);
      const result = move(batch);
      if (target !== "delete") {
        moved += result.changed;
        continue;
      }
      if (!result.parked.length) {
        continue;
      }
      const guard = () => ({ revision: new ScopedInboxReads(db, this.scope).revision() });
      try {
        deleted += (
          await this.deleteThreads(
            result.parked.map((one) => one.uuid),
            guard(),
            {},
            result.parked.flatMap((one) => one.messages),
          )
        ).changed;
      } catch (error) {
        if (!threadRefused(error)) {
          throw error;
        }
        for (const one of result.parked) {
          try {
            deleted += (await this.deleteThreads([one.uuid], guard(), {}, one.messages)).changed;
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

  private busy(row: Target) {
    return row.status === "sending" || this.store.isSending(row.uuid);
  }

  claimExpired(now: Date, limit: number) {
    const { db } = this.store;
    if (this.scope.kind !== "owner" || !db.inTransaction) {
      throw new Error("Owner purge requires a write transaction");
    }
    this.check();
    const { sql, params } = visibleMessages(db, this.scope);
    const rows: Array<Target> = [];
    const cutoff = new Date(now.getTime() - MONTH).toISOString();
    for (const row of db
      .query<Target, Array<string>>(`WITH visible AS NOT MATERIALIZED (${sql})
      SELECT id,thread_id,uuid,project_id,folder,status,spam_trash FROM visible
      WHERE trashed_at<=? AND folder IN ('spam','trash') AND status NOT IN ('draft','sending')
      ORDER BY trashed_at,id`)
      .iterate(...params, cutoff)) {
      if (rows.length >= limit) {
        break;
      }
      if (!this.busy(row) && this.canChange(row.uuid, row.project_id)) {
        rows.push(row);
      }
    }
    return this.drop(rows, now.toISOString()).files;
  }

  private drop(rows: Array<Target>, now: string) {
    const { db } = this.store;
    const files: Array<Array<string>> = [];
    for (const row of rows) {
      files.push(
        db
          .query<
            { file: string },
            [bigint, bigint]
          >(`SELECT raw_file file FROM inbox_messages WHERE id=? AND raw_file IS NOT NULL
        UNION ALL SELECT file FROM inbox_attachments WHERE message_id=?`)
          .all(row.id, row.id)
          .map((a) => a.file),
      );
      db.run(
        `INSERT OR IGNORE INTO inbox_deleted(mailbox_id,digest,deleted_at)
        SELECT mailbox_id,substr(source_key,-64),? FROM inbox_replays WHERE message_id=?
        UNION ALL SELECT mailbox_id,'identity:'||identity_key,? FROM inbox_messages WHERE id=? AND length(identity_key)=64`,
        [now, row.id, now, row.id],
      );
      db.run("DELETE FROM inbox_messages WHERE id=?", [row.id]);
    }
    const threads = new Set(rows.map((row) => row.thread_id));
    for (const thread of threads) {
      this.rebuild(thread, now);
    }
    return { changed: threads.size, files };
  }

  // A reference can be supplied by several siblings. Rebuild only from survivors outside spam.
  private rebuild(id: bigint, now: string) {
    const { db } = this.store;
    const threading = new Threading(db);
    const thread = threading.get(id);
    db.run("DELETE FROM inbox_refs WHERE thread_id=?", [thread.id]);
    const links = db
      .query<
        {
          subject: string;
          rfc_message_id: string;
          sent_message_id: string;
          ses_id: string;
          in_reply_to: string;
          references_json: string;
        },
        [bigint]
      >(
        `SELECT m.subject,m.rfc_message_id,m.sent_message_id,m.ses_id,m.in_reply_to,m.references_json
       FROM inbox_messages m JOIN inbox_message_state s ON s.message_id=m.id
       WHERE m.thread_id=? AND m.status!='draft' AND s.folder!='spam' AND s.spam_trash=0 ORDER BY m.id`,
      )
      .all(thread.id);
    const subject = links[0]?.subject ?? "";
    db.run(
      "UPDATE inbox_threads SET subject=?,normalized_subject=?,folder=?,spam_trash=0,trashed_at=NULL WHERE id=?",
      [subject, normalizedSubject(subject), links.length ? "inbox" : "spam", thread.id],
    );
    const insert = db.query(
      "INSERT OR IGNORE INTO inbox_refs(mailbox_id,ref,thread_id) VALUES(?,?,?)",
    );
    for (const row of links) {
      for (const value of [
        row.rfc_message_id,
        row.sent_message_id,
        row.ses_id ? "ses:" + row.ses_id : "",
        row.in_reply_to,
        ...references(row.references_json),
      ]) {
        if (value) {
          insert.run(thread.mailbox_id, ref(value), thread.id);
        }
      }
    }
    threading.refresh(thread.id, now);
  }
}
