// Retro-sweep of stored mail (#405, docs/design/16-inbox.md section 4.4): judge conversations
// already in a mailbox against antispam rules, preview the hits, and only move mail once the
// operator confirms. This module is the shared evaluation half — which rules can judge stored
// mail at all, and how a stored row becomes the `FilterContext` the existing rules in
// src/inbox/filter.ts already match on. The enumeration SQL and the moves stay with their
// owners: the legacy store (src/inbox/store.ts, whole conversations) and the scoped writes
// (src/inbox/scoped-writes.ts, only the matching visible messages).
//
// A stored message carries what the sweep may judge: its verdicts (`auth_json`), the sender's
// tier in the mailbox right now (#400), whether its references name a thread in `inbox_refs`
// right now, the stored subject/from/text, and its attachments' metadata (filename and content
// type). Nothing is re-parsed and no file is read: the dangerous-attachment rule therefore
// sees extensions only (its HTML/SVG link scan needs the bytes), and the homoglyph rule sees
// the subject as stored — `plain()` already stripped the invisible characters at parse time,
// so of its signals the mixed-script word and the lookalike forms survive and the invisible
// characters are mostly history. Volume rules judge the current 24-hour rate, never history,
// and the bulk headers were never stored, so those three rules are excluded (below) rather
// than guessed at. Re-judging is read-only: spam samples are peeked, never counted
// (`peekSpamSample`), and no hit is recorded on the message.
import { references, verdicts } from "@/inbox/columns";
import { evaluateFilter, filterRules, judgedMessage } from "@/inbox/filter";
import type { FilterContext, FilterRule, FilterVerdicts } from "@/inbox/filter";
import type { FilterBrand } from "@/inbox/brands";
import type { ParsedMail } from "@/inbox/mime";
import { peekSpamSample, spamFingerprint } from "@/inbox/spam-memory";
import type { SpamFingerprint } from "@/inbox/spam-memory";
import type {
  RetroSweepHit,
  RetroSweepSkippedRule,
  SenderTier,
  SpamSampleMatch,
} from "@/inbox/types";
import type { Database } from "bun:sqlite";
import { must } from "@/invariant";
import { HttpError } from "@/server/response";

/**
 * The registered rules a retro-sweep cannot judge on stored mail, and why each is skipped. The
 * volume windows count the current 24 hours at delivery (#412) — stored rows say nothing about
 * the rate then, and re-counting history would invent windows. The bulk rule's signals
 * (`List-Unsubscribe`, `Precedence`, #409) are captured for the filter alone and never stored
 * with the message.
 */
export interface RetroExcludedRules {
  readonly [rule: string]: string;
}

export const retroExcludedReasons: RetroExcludedRules = {
  "volume-address": "volume rules judge the current 24-hour sending rate, not stored history",
  "volume-domain": "volume rules judge the current 24-hour sending rate, not stored history",
  "bulk-archive": "the List-Unsubscribe and Precedence headers are not stored with the message",
};

/** The rules a sweep evaluates when the caller names none: every registered rule but the excluded. */
export const retroEvaluableRules: ReadonlyArray<FilterRule> = filterRules.filter(
  (rule) => !(rule.id in retroExcludedReasons),
);

export interface RetroSelection {
  /** The evaluable rules to run, in registry order. */
  readonly rules: ReadonlyArray<FilterRule>;
  /** Requested rules the sweep cannot judge on stored mail, with the reason each was skipped. */
  readonly skipped: ReadonlyArray<RetroSweepSkippedRule>;
}

/**
 * The rules one sweep runs: the caller's selection (default: every evaluable rule) in registry
 * order, with the excluded ones answered as skipped with their reason instead of failing. An
 * id no registered rule has is a 400 — the caller asked for a rule that does not exist, which
 * is a mistake to surface, not a skip to hide.
 */
export function retroSelection(requested: ReadonlyArray<string> | undefined): RetroSelection {
  const known = new Map(filterRules.map((rule) => [rule.id, rule]));
  const wanted = requested ?? retroEvaluableRules.map((rule) => rule.id);
  const picked = new Set<string>();
  for (const id of wanted) {
    if (!known.has(id)) {
      throw new HttpError(400, `Unknown antispam rule: ${id}`);
    }
    picked.add(id);
  }
  const skipped: Array<RetroSweepSkippedRule> = [];
  for (const rule of filterRules) {
    const reason = retroExcludedReasons[rule.id];
    if (reason !== undefined) {
      if (picked.has(rule.id)) {
        skipped.push({ rule: rule.id, reason });
      }
    }
  }
  return {
    rules: filterRules.filter((rule) => picked.has(rule.id) && !(rule.id in retroExcludedReasons)),
    skipped,
  };
}

/** One stored inbound message a sweep may judge, as its store's enumeration selected it. */
export interface RetroCandidate {
  readonly id: bigint;
  readonly thread_id: bigint;
  readonly thread_uuid: string;
  readonly uuid: string;
  readonly mailbox_id: bigint;
  readonly mailbox_uuid: string;
  readonly from_address: string;
  readonly from_name: string;
  readonly subject: string;
  /** The stored text body, selected only when a sweep asked for the spam-memory rule. */
  readonly text_body: string;
  readonly auth_json: string;
  readonly in_reply_to: string;
  readonly references_json: string;
  readonly message_at: string;
  /** Attachment metadata, loaded only when a sweep asked for the dangerous-attachment rule. */
  readonly attachments?: ReadonlyArray<{
    readonly filename: string;
    readonly content_type: string;
  }>;
}

/** The facts delivery looks up per copy (#401), read for stored mail instead: tier and references now. */
export interface RetroLookups {
  /** The sender's tier in this mailbox right now (#400), per mailbox and address. */
  tier(mailboxUuid: string, address: string): SenderTier;
  /** Whether these references name an existing non-spam thread in the mailbox right now (#408). */
  replyInThread(mailboxId: bigint, ids: ReadonlyArray<string>): boolean;
  /** The brands the impersonation rule watches, read at sweep time like at delivery (#406). */
  readonly brands: ReadonlyArray<FilterBrand> | undefined;
}

/** Lookups over one database's spam memory: a peek that counts nothing (#405 vs delivery's counted match). */
export function retroSpamLookup(
  db: Database,
): (fingerprint: SpamFingerprint) => SpamSampleMatch | null {
  return (fingerprint) => peekSpamSample(db, fingerprint);
}

const emptyBytes = new Uint8Array(0);
const verdictKeys = ["spam", "virus", "spf", "dkim", "dmarc", "policy"] as const;

/**
 * The stored verdicts as the filter reads them, and whether the copy was stored live — the
 * `live` delivery judged with (#408), under which alone an unchecked sender counts. Since
 * #405 the store writes a durable marker for it: `live: true` in `auth_json` when SES
 * verdicts were supplied (even an empty verdicts object, which stores as `{}` plus the
 * marker), absent for imports and other copies stored without verdicts. A copy stored
 * before the marker existed carries neither `live` nor any guarantee; for those rows only,
 * the marker is inferred from non-empty stored verdicts — the legacy fallback, kept because
 * every live-stored copy of that era did carry its verdicts or an empty object that delivery
 * would have judged unchecked-live, and no better fact survives for them.
 */
interface StoredVerdicts {
  readonly verdicts: FilterVerdicts;
  readonly live: boolean;
}

function storedVerdicts(authJson: string): StoredVerdicts {
  const stored = verdicts(authJson);
  const picked: { -readonly [Key in keyof FilterVerdicts]: FilterVerdicts[Key] } = {};
  let supplied = false;
  for (const key of verdictKeys) {
    const value = stored[key];
    if (typeof value === "string") {
      picked[key] = value;
      supplied = true;
    }
  }
  const marked = typeof stored.live === "boolean" ? stored.live : undefined;
  return { verdicts: picked, live: marked ?? supplied };
}

export interface RetroMatch {
  readonly row: RetroCandidate;
  /** The rules that fired on this message, in registry order. Empty when none did. */
  readonly ruleIds: ReadonlyArray<string>;
}

/**
 * Judges every candidate against the selected rules through the same engine delivery uses
 * (#401), with the context built from stored fields: the parsed shape a rule reads is rebuilt
 * from the stored from/subject, the attachments arrive as metadata with no bytes (the HTML/SVG
 * link scan stays out of v1, see the header), and `replyInThread` asks `inbox_refs` as they
 * stand now — a stored reply's references name its own surviving thread, exactly the exemption
 * delivery granted it. The spam-memory sample is peeked only for a judged copy, like delivery,
 * but never counted. Tier and reference lookups are cached per sweep: one sender in one
 * mailbox asks once, however many messages they sent.
 */
export function evaluateRetroCandidates(
  rows: ReadonlyArray<RetroCandidate>,
  rules: ReadonlyArray<FilterRule>,
  lookups: RetroLookups,
  spamSample: (fingerprint: SpamFingerprint) => SpamSampleMatch | null,
  at: string,
): Array<RetroMatch> {
  const modes = Object.fromEntries(rules.map((rule) => [rule.id, "shadow" as const]));
  const wantsSamples = rules.some((rule) => rule.id === "spam-memory");
  const tiers = new Map<string, SenderTier>();
  const replies = new Map<string, boolean>();
  return rows.map((row) => {
    const tierKey = `${row.mailbox_uuid}\0${row.from_address}`;
    const senderTier = tiers.get(tierKey) ?? lookups.tier(row.mailbox_uuid, row.from_address);
    tiers.set(tierKey, senderTier);
    const ids = [row.in_reply_to, ...references(row.references_json)];
    const replyKey = `${row.mailbox_id}\0${ids.join("\0")}`;
    const replyInThread = replies.get(replyKey) ?? lookups.replyInThread(row.mailbox_id, ids);
    replies.set(replyKey, replyInThread);
    const { verdicts: stored, live } = storedVerdicts(row.auth_json);
    let sample: SpamSampleMatch | undefined;
    if (wantsSamples && judgedMessage({ verdicts: stored, senderTier, replyInThread })) {
      const fingerprint = spamFingerprint(row.from_address, row.subject, row.text_body);
      sample = (fingerprint && spamSample(fingerprint)) ?? undefined;
    }
    const mail: ParsedMail = {
      identity: null,
      from: { name: row.from_name, address: row.from_address },
      to: [],
      cc: [],
      bcc: [],
      replyTo: [],
      subject: row.subject,
      date: row.message_at,
      id: "",
      inReplyTo: row.in_reply_to,
      references: references(row.references_json),
      text: row.text_body,
      html: "",
      attachments: (row.attachments ?? []).map((part) => ({
        filename: part.filename,
        content_type: part.content_type,
        content_id: "",
        disposition: "",
        bytes: emptyBytes,
      })),
      failed: false,
      truncated: false,
    };
    const context: FilterContext = {
      mail,
      verdicts: stored,
      mailbox: row.mailbox_uuid,
      senderTier,
      replyInThread,
      live,
      brands: lookups.brands,
      spamSample: sample,
    };
    const decision = evaluateFilter(rules, () => modes, context, at);
    return { row, ruleIds: decision.hits.map((hit) => hit.rule) };
  });
}

/**
 * Groups one sweep's matching messages into preview hits, one per conversation: the oldest
 * matching message speaks for the hit (sender, subject, date), `message_uuids` lists every
 * matching message oldest first, and `rule_ids` is the union over them in registry order.
 * Hits are newest first, the order an operator scans a backlog in.
 */
export function retroHits(
  matches: ReadonlyArray<RetroMatch>,
  rules: ReadonlyArray<FilterRule>,
): Array<RetroSweepHit> {
  const grouped = new Map<string, Array<RetroMatch>>();
  for (const match of matches) {
    if (!match.ruleIds.length) {
      continue;
    }
    const group = grouped.get(match.row.thread_uuid) ?? [];
    group.push(match);
    grouped.set(match.row.thread_uuid, group);
  }
  const order = rules.map((rule) => rule.id);
  const hits = [...grouped].map(([thread_uuid, group]) => {
    const first = must(group[0], "retro-sweep match");
    const fired = new Set(group.flatMap((match) => match.ruleIds));
    return {
      thread_uuid,
      message_uuids: group.map((match) => match.row.uuid),
      sender: { name: first.row.from_name, address: first.row.from_address },
      subject: first.row.subject,
      message_at: first.row.message_at,
      rule_ids: order.filter((id) => fired.has(id)),
    };
  });
  return hits.sort(
    (a, b) =>
      b.message_at.localeCompare(a.message_at) || a.thread_uuid.localeCompare(b.thread_uuid),
  );
}
