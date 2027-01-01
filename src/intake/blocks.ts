// Sender rules (#399 blocks, #402 mutes, retroaction #398, docs/design/16-inbox.md section 4.4):
// instance-side rules intake checks after parsing a message and before deliver() hands any copy
// to a mailbox, so a blocked copy never reaches the filter engine (#401), a thread, a push or a
// file, and its S3 original is removed at once; a muted copy is delivered to archive with no
// push. This module owns inbox_sender_blocks and its hits journal. A rule is a normalized address
// or an exact domain (never a subdomain) at instance, project (slug) or mailbox (uuid) scope with
// action block or mute. Matching tries the envelope MAIL FROM first, then the header From; a
// sweep row has no envelope and matches on From only. A block beats a mute for the same copy. A
// block may also carry a retroactive target (#398): the inbox stores then move or delete the
// existing conversations it matches, through their own patch and delete paths.
import type { Database } from "bun:sqlite";
import type { Clock } from "@/clock";
import { normalize } from "@/inbox/mime";
import { normalizeLocalDomain } from "@/projects/domains";
import { HttpError } from "@/server/response";
import { asciiAddress, asciiDomain } from "@/validation/settings";
import type {
  SenderBlock,
  SenderBlockAction,
  SenderBlockInput,
  SenderBlockRetroactive,
} from "@/inbox/types";

export type BlockScope = SenderBlock["scope_kind"];
type BlockKind = SenderBlock["kind"];
type BlockAction = SenderBlockAction;

interface BlockRow {
  id: bigint;
  scope_kind: BlockScope;
  scope_id: string;
  kind: BlockKind;
  value: string;
  action: BlockAction;
  source_message: string;
  expires_at: string | null;
  created_at: string;
  hits: bigint;
}

export interface BlockCandidate {
  readonly source: "envelope" | "from";
  readonly address: string;
}

export interface BlockMatch {
  readonly block: SenderBlock;
  readonly matched_source: BlockCandidate["source"];
  readonly matched_address: string;
}

export interface BlockTarget {
  /** Project slugs this copy belongs to (its mailbox's project, or each routing domain's). */
  readonly projects: ReadonlySet<string>;
  readonly mailbox: string;
}

const day = 1440 * 60_000;

function invalid(field: string): never {
  throw new HttpError(400, `Invalid ${field}`);
}

function addressOf(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 512) {
    invalid(field);
  }
  const address = normalize(value);
  const at = address.lastIndexOf("@");
  if (
    at <= 0 ||
    at !== address.indexOf("@") ||
    at === address.length - 1 ||
    /[\s<>"]/.test(address)
  ) {
    invalid(field);
  }
  return address;
}

function domainOf(value: unknown, field: string): string {
  if (typeof value !== "string" || value.includes("@")) {
    invalid(field);
  }
  const domain = normalizeLocalDomain(value);
  if (!domain) {
    invalid(field);
  }
  return domain;
}

function candidateAddress(value: string): string | null {
  const address = normalize(value);
  const at = address.lastIndexOf("@");
  if (
    at <= 0 ||
    at !== address.indexOf("@") ||
    at === address.length - 1 ||
    /[\s<>"]/.test(address) ||
    address.length > 512
  ) {
    return null;
  }
  return address;
}

function instant(value: unknown, field: string): string {
  if (typeof value !== "string") {
    invalid(field);
  }
  const millis = Date.parse(value);
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== value) {
    invalid(field);
  }
  return value;
}

/**
 * The SQL condition, over a stored From column, for a rule's value — the one sender match the
 * retroactive pass (#398) shares with intake, in the ASCII form rules are normalized to. The
 * column must be quoted by the caller; the condition itself takes only bound parameters.
 */
export function senderMatch(column: string, kind: BlockKind, value: string) {
  if (kind === "domain") {
    const domain = asciiDomain(value);
    return {
      condition: `instr(${column},'@')>0 AND substr(inbox_ascii_address(lower(${column})),-length(?)-1)='@'||?`,
      params: [domain, domain],
    };
  }
  return {
    condition: `inbox_ascii_address(lower(${column}))=?`,
    params: [asciiAddress(value)],
  };
}

/** One sender value normalized as a rule's is: the address, or the exact domain (never a subdomain). */
export function senderValue(kind: BlockKind, value: unknown): string {
  return kind === "domain" ? domainOf(value, "value") : addressOf(value, "value");
}

/** The create body read as a sender rule, normalized; scope and action default to instance/block. */
export function blockInput(body: unknown): Required<Omit<SenderBlockInput, "retroactive">> & {
  retroactive: SenderBlockRetroactive | null;
} {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    invalid("sender block");
  }
  const fields: {
    kind?: unknown;
    value?: unknown;
    action?: unknown;
    scope_kind?: unknown;
    scope_id?: unknown;
    source_message?: unknown;
    expires_at?: unknown;
    retroactive?: unknown;
  } = body;
  const kind = fields.kind === "domain" ? ("domain" as const) : ("address" as const);
  if (fields.kind !== "address" && fields.kind !== "domain") {
    invalid("kind");
  }
  const action = fields.action ?? "block";
  if (action !== "block" && action !== "mute") {
    invalid("action");
  }
  const value =
    kind === "domain" ? domainOf(fields.value, "value") : addressOf(fields.value, "value");
  const scope = fields.scope_kind ?? "instance";
  if (scope !== "instance" && scope !== "project" && scope !== "mailbox") {
    invalid("scope_kind");
  }
  let scopeId = "";
  if (scope !== "instance") {
    if (typeof fields.scope_id !== "string" || !fields.scope_id.trim()) {
      invalid("scope_id");
    }
    scopeId = fields.scope_id.trim();
  } else if (fields.scope_id !== undefined && fields.scope_id !== null && fields.scope_id !== "") {
    invalid("scope_id");
  }
  const source =
    fields.source_message === undefined || fields.source_message === null
      ? ""
      : typeof fields.source_message === "string" && fields.source_message.length <= 128
        ? fields.source_message
        : invalid("source_message");
  const expires =
    fields.expires_at === undefined || fields.expires_at === null
      ? null
      : instant(fields.expires_at, "expires_at");
  // Retroaction (#398) is a block's pass over existing conversations; a mute archives future
  // mail and leaves history alone, so pairing one with a target is refused rather than ignored.
  const retroactive: SenderBlockRetroactive | null =
    fields.retroactive === undefined || fields.retroactive === null || fields.retroactive === "none"
      ? null
      : fields.retroactive === "spam" ||
          fields.retroactive === "trash" ||
          fields.retroactive === "delete"
        ? fields.retroactive
        : invalid("retroactive");
  if (retroactive && action !== "block") {
    invalid("retroactive");
  }
  return {
    kind,
    value,
    action,
    scope_kind: scope,
    scope_id: scopeId,
    source_message: source,
    expires_at: expires,
    retroactive,
  };
}

function shown(row: BlockRow): SenderBlock {
  return {
    id: Number(row.id),
    scope_kind: row.scope_kind,
    scope_id: row.scope_id,
    kind: row.kind,
    value: row.value,
    action: row.action,
    source_message: row.source_message,
    expires_at: row.expires_at,
    created_at: row.created_at,
    hits: Number(row.hits),
  };
}

const columns = `b.id,b.scope_kind,b.scope_id,b.kind,b.value,b.action,b.source_message,b.expires_at,b.created_at,
  (SELECT count(*) FROM inbox_sender_block_hits h WHERE h.block_id=b.id) hits`;

export function senderBlockStore(db: Database, clock: Clock) {
  const now = () => clock.now().toISOString();
  const find = (
    scope: BlockScope,
    scopeId: string,
    kind: BlockKind,
    value: string,
    action: BlockAction,
  ) =>
    db
      .query<BlockRow, [BlockScope, string, BlockKind, string, BlockAction]>(
        `SELECT ${columns} FROM inbox_sender_blocks b
         WHERE b.scope_kind=? AND b.scope_id=? AND b.kind=? AND b.value=? AND b.action=?`,
      )
      .get(scope, scopeId, kind, value, action);
  return {
    list(before = 0): Array<SenderBlock> {
      return db
        .query<BlockRow, [number, number]>(
          `SELECT ${columns} FROM inbox_sender_blocks b
           WHERE (?=0 OR b.id<?) ORDER BY b.id DESC LIMIT 100`,
        )
        .all(before, before)
        .map(shown);
    },
    create(input: ReturnType<typeof blockInput>): SenderBlock {
      const at = now();
      // Re-posting a rule reactivates it: an expired block gets the new expiry (or none) and a
      // fresh created_at, so the answer never reports success for a sender still let through.
      db.run(
        `INSERT INTO inbox_sender_blocks(scope_kind,scope_id,kind,value,action,source_message,expires_at,created_at)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(scope_kind,scope_id,kind,value,action) DO UPDATE SET
           expires_at=excluded.expires_at,
           source_message=CASE WHEN excluded.source_message<>'' THEN excluded.source_message
             ELSE inbox_sender_blocks.source_message END,
           created_at=CASE WHEN inbox_sender_blocks.expires_at IS NOT NULL
              AND inbox_sender_blocks.expires_at<=? THEN excluded.created_at
             ELSE inbox_sender_blocks.created_at END`,
        [
          input.scope_kind,
          input.scope_id,
          input.kind,
          input.value,
          input.action,
          input.source_message,
          input.expires_at,
          at,
          at,
        ],
      );
      const row = find(input.scope_kind, input.scope_id, input.kind, input.value, input.action);
      if (!row) {
        throw new Error("Sender block was not stored");
      }
      return shown(row);
    },
    remove(id: number): boolean {
      return db.run("DELETE FROM inbox_sender_blocks WHERE id=?", [id]).changes > 0;
    },
    /** Whether any unexpired rule exists, so intake can skip parsing senders when none do. */
    active(): boolean {
      return !!db
        .query("SELECT 1 FROM inbox_sender_blocks WHERE expires_at IS NULL OR expires_at>? LIMIT 1")
        .get(now());
    },
    /**
     * The rule a copy matches, envelope candidates before header ones, or null. A block beats a
     * mute wherever each matched, so the scan collects the first mute and only returns it when no
     * candidate matches a block. The caller records the hit: only it knows the ses_id and that the
     * copy really is dropped or muted.
     */
    match(candidates: Array<BlockCandidate>, target: BlockTarget): BlockMatch | null {
      const blocks = db
        .query<BlockRow, [string]>(
          `SELECT ${columns} FROM inbox_sender_blocks b
           WHERE expires_at IS NULL OR expires_at>? ORDER BY b.id`,
        )
        .all(now())
        .map(shown);
      let muted: BlockMatch | null = null;
      for (const candidate of candidates) {
        const address = candidateAddress(candidate.address);
        if (!address) {
          continue;
        }
        const domain = normalizeLocalDomain(address.slice(address.lastIndexOf("@") + 1)) ?? "";
        for (const block of blocks) {
          const scoped =
            block.scope_kind === "instance" ||
            (block.scope_kind === "project" && target.projects.has(block.scope_id)) ||
            (block.scope_kind === "mailbox" && block.scope_id === target.mailbox);
          if (!scoped) {
            continue;
          }
          const matches =
            block.kind === "address" ? block.value === address : block.value === domain;
          if (!matches) {
            continue;
          }
          const found: BlockMatch = {
            block,
            matched_source: candidate.source,
            matched_address: address,
          };
          if (block.action === "block") {
            return found;
          }
          muted ??= found;
        }
      }
      return muted;
    },
    /** One row per dropped or muted copy: a retried delivery of the same copy adds none. */
    recordHit(match: BlockMatch, sesId: string, mailbox: string) {
      const { block } = match;
      db.run(
        `INSERT INTO inbox_sender_block_hits(block_id,kind,value,action,scope_kind,scope_id,ses_id,mailbox,matched_source,matched_address,created_at)
         SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(
           SELECT 1 FROM inbox_sender_block_hits WHERE ses_id=? AND mailbox=? AND block_id=?)`,
        [
          block.id,
          block.kind,
          block.value,
          block.action,
          block.scope_kind,
          block.scope_id,
          sesId,
          mailbox,
          match.matched_source,
          match.matched_address,
          now(),
          sesId,
          mailbox,
          block.id,
        ],
      );
    },
    /** The journal is metadata only and kept 90 days, like done intake rows. */
    maintain() {
      db.run("DELETE FROM inbox_sender_block_hits WHERE created_at<?", [
        new Date(clock.now().getTime() - 90 * day).toISOString(),
      ]);
    },
  };
}
export type SenderBlockStore = ReturnType<typeof senderBlockStore>;
