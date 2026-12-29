import type { Database } from "bun:sqlite";
import { must } from "@/invariant";
import { normalizeLocalDomain } from "@/projects/domains";

export interface Evidence {
  state: "complete" | "unknown" | "conflicting";
  origin: string;
  reason: string;
  source: string;
  digest: string | null;
  matches: Array<{ recipient: string; identity?: string }>;
}
interface StoredSource extends Omit<Evidence, "matches"> {
  matches: string;
}

function decodeMatches(json: string): Evidence["matches"] {
  const values: unknown = JSON.parse(json);
  if (!Array.isArray(values)) {
    throw new Error("Invalid evidence matches");
  }
  return values.map((value: unknown) => {
    if (
      !value ||
      typeof value !== "object" ||
      !("recipient" in value) ||
      typeof value.recipient !== "string"
    ) {
      throw new Error("Invalid evidence recipient");
    }
    if (!("identity" in value)) {
      return { recipient: value.recipient };
    }
    if (typeof value.identity !== "string") {
      throw new Error("Invalid evidence identity");
    }
    return { recipient: value.recipient, identity: value.identity };
  });
}

export function evidenceRevision(db: Database) {
  return Number(
    must(
      db
        .query<{ revision: bigint }, []>("SELECT revision FROM inbox_evidence_revision WHERE id=1")
        .get(),
      "evidence revision",
    ).revision,
  );
}

export function readEvidence(db: Database, uuid: string) {
  const read = () => {
    const row = copy(db, uuid);
    const sources = db
      .query<StoredSource, [bigint]>(
        "SELECT state,origin,reason,source,digest,matches FROM inbox_evidence_sources WHERE message_id=? ORDER BY id",
      )
      .all(row.id)
      .map((s): Evidence => ({ ...s, matches: decodeMatches(s.matches) }));
    return { state: row.evidence, sources };
  };
  return db.inTransaction ? read() : db.transaction(read)();
}

function copy(db: Database, uuid: string) {
  return must(
    db
      .query<{ id: bigint; source_key: string | null; evidence: Evidence["state"] }, [string]>(
        `SELECT m.id,s.evidence,
          (SELECT source_key FROM inbox_replays WHERE message_id=m.id ORDER BY rowid LIMIT 1) source_key
          FROM inbox_messages m JOIN inbox_message_state s ON m.id=s.message_id WHERE m.uuid=?`,
      )
      .get(uuid),
    "inbox copy",
  );
}

export function localAddress(recipient: string) {
  const at = recipient.lastIndexOf("@");
  const domain = normalizeLocalDomain(recipient.slice(at + 1));
  const local = recipient.slice(0, at);
  if (
    !domain ||
    at <= 0 ||
    /[\p{Cc}]/u.test(recipient) ||
    !/^(?:[^@"\\\s]|"(?:[^"\\]|\\.)*")+$/.test(local)
  ) {
    return;
  }
  return { domain, address: local.toLowerCase() + "@" + domain };
}

// raw_file_sha256 covers the zstd file. Only the first replay identifies the original MIME bytes.
function original(source: string | null, digest: string) {
  return source === "sha256:" + digest || source === "verdict:sha256:" + digest;
}

/** Internal authenticated source facts only. Offline generation calls this after inserting the original. */
export function recordEvidence(db: Database, uuid: string, facts: Evidence) {
  append(db, uuid, facts, false);
}

/** A replay key can belong to a semantic duplicate with different original bytes. */
export function replayEvidence(db: Database, uuid: string, facts: Evidence, digest: string) {
  if (facts.state === "unknown" || !original(copy(db, uuid).source_key, digest)) {
    return;
  }
  append(db, uuid, facts, true);
}

function append(db: Database, uuid: string, facts: Evidence, replay: boolean, native = false) {
  if (!db.inTransaction) {
    throw new Error("Evidence must commit with its message");
  }
  const row = copy(db, uuid);
  if (
    (facts.digest !== null && !original(row.source_key, facts.digest)) ||
    (facts.state === "complete" &&
      (!facts.matches.length || !facts.source || !facts.origin || (!native && !facts.digest)))
  ) {
    throw new Error("Missing or mismatched inbox evidence");
  }
  const matches = new Map<string, string>();
  for (const { recipient } of facts.matches) {
    const match = localAddress(recipient);
    if (match) {
      matches.set(match.address, match.domain);
    } else if (facts.state === "complete") {
      throw new Error("Invalid evidence recipient");
    }
  }
  const first = !db
    .query("SELECT 1 FROM inbox_evidence_sources WHERE message_id=? LIMIT 1")
    .get(row.id);
  if (!first && facts.state === "unknown") {
    return;
  }
  const added = db
    .query(`INSERT INTO inbox_evidence_sources(message_id,origin,reason,source,digest,state,matches)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
    .run(
      row.id,
      facts.origin,
      facts.reason,
      facts.source,
      facts.digest,
      facts.state,
      JSON.stringify(facts.matches),
    );
  if (!added.changes) {
    return;
  }
  let state = first && !replay ? facts.state : row.evidence;
  if (facts.state === "conflicting") {
    state = "conflicting";
  }
  if (!first && state === "complete") {
    const existing = db
      .query<{ address: string }, [bigint]>("SELECT address FROM inbox_matches WHERE message_id=?")
      .all(row.id);
    if (existing.length !== matches.size || existing.some((m) => !matches.has(m.address))) {
      state = "conflicting";
    }
  }
  const insert = db.query(
    "INSERT OR IGNORE INTO inbox_matches(message_id,domain,address) VALUES(?,?,?)",
  );
  for (const [address, domain] of matches) {
    insert.run(row.id, domain, address);
  }
  db.run("UPDATE inbox_message_state SET evidence=? WHERE message_id=?", [state, row.id]);
  if (state === "conflicting" && row.evidence !== "conflicting") {
    // A replay can disprove a source after its content has already been copied.
    db.run(
      `UPDATE inbox_message_state SET evidence='conflicting'
       WHERE message_id IN (SELECT message_id FROM inbox_composition_roots WHERE original_id=?)`,
      [row.id],
    );
  }
  db.run("UPDATE inbox_evidence_revision SET revision=revision+1");
}

function nativeRow(db: Database, uuid: string) {
  return db
    .query<
      {
        id: bigint;
        from_address: string;
        valid: bigint;
        source_kind: string | null;
        source_message_id: bigint | null;
        status: string;
      },
      [string]
    >(
      `SELECT id,from_address,source_kind,source_message_id,status,
    EXISTS(SELECT 1 FROM inbox_addresses a WHERE a.mailbox_id=m.mailbox_id AND a.address=m.from_address) valid
    FROM inbox_messages m WHERE uuid=? AND direction='outbound' AND identity_key IS NULL
    AND dedupe_key='sent:'||uuid AND NOT EXISTS(SELECT 1 FROM inbox_replays WHERE message_id=m.id)`,
    )
    .get(uuid);
}

export function historicalNativeEvidence(db: Database, uuid: string): Evidence | null {
  const row = nativeRow(db, uuid);
  if (
    !row?.valid ||
    row.source_kind !== null ||
    row.source_message_id !== null ||
    !localAddress(row.from_address)
  ) {
    return null;
  }
  return {
    state: "complete",
    origin: "native",
    reason: "validated-from",
    source: uuid,
    digest: null,
    matches: [{ recipient: row.from_address }],
  };
}

export function recordNativeEvidence(db: Database, uuid: string) {
  const facts = must(historicalNativeEvidence(db, uuid), "verified native message");
  append(db, uuid, facts, false, true);
}

// A copied quote or attachment outlives its source. Keep a separate, immutable snapshot
// so later edits can replace From without discarding any of the source's restrictions.
export function draftEvidence(db: Database, uuid: string, creating: boolean) {
  if (!db.inTransaction) {
    throw new Error("Missing draft transaction");
  }
  const row = must(nativeRow(db, uuid), "native draft");
  if (row.status !== "draft") {
    throw new Error("Frozen native From");
  }
  const from = row.valid && localAddress(row.from_address);
  const previous = readEvidence(db, uuid);
  let source = previous.sources.find((s) => s.origin === "native-source");
  if (source && previous.state === "conflicting") {
    source = { ...source, state: "conflicting" };
  }
  if (creating && row.source_message_id !== null) {
    // Navigation links can be cleared by deletion. Only the original can receive replay proof.
    db.run(
      `INSERT INTO inbox_composition_roots(message_id,original_id)
       VALUES (?,coalesce((SELECT original_id FROM inbox_composition_roots WHERE message_id=?),?))`,
      [row.id, row.source_message_id, row.source_message_id],
    );
    const parent = must(
      db
        .query<{ uuid: string; evidence: Evidence["state"] }, [bigint]>(
          "SELECT uuid,evidence FROM inbox_messages m JOIN inbox_message_state s ON s.message_id=m.id WHERE m.id=?",
        )
        .get(row.source_message_id),
      "composition source",
    );
    const matches = db
      .query<{ recipient: string }, [bigint]>(
        "SELECT address recipient FROM inbox_matches WHERE message_id=?",
      )
      .all(row.source_message_id);
    source = {
      origin: "native-source",
      reason: row.source_kind ?? "derived",
      state: parent.evidence,
      source: parent.uuid,
      digest: null,
      matches,
    };
  } else if (
    !source &&
    (row.source_kind !== null ||
      (!creating && !previous.sources.some((s) => s.origin === "native")))
  ) {
    source = {
      origin: "native-source",
      reason: "unproven",
      state: "unknown",
      source: uuid,
      digest: null,
      matches: [],
    };
  }
  db.run("DELETE FROM inbox_matches WHERE message_id=?", [row.id]);
  db.run("DELETE FROM inbox_evidence_sources WHERE message_id=?", [row.id]);
  const state =
    from && (!source || (source.state === "complete" && source.matches.length))
      ? "complete"
      : "unknown";
  append(
    db,
    uuid,
    {
      origin: "native",
      reason: from ? "validated-from" : "no-from",
      state,
      source: uuid,
      digest: null,
      matches: from ? [{ recipient: from.address }] : [],
    },
    false,
    true,
  );
  if (source) {
    db.run(
      "INSERT INTO inbox_evidence_sources(message_id,origin,reason,source,state,matches) VALUES(?,?,?,?,?,?)",
      [
        row.id,
        source.origin,
        source.reason,
        source.source,
        source.state,
        JSON.stringify(source.matches),
      ],
    );
    for (const { recipient } of source.matches) {
      const match = must(localAddress(recipient), "saved source match");
      db.run("INSERT OR IGNORE INTO inbox_matches(message_id,domain,address) VALUES(?,?,?)", [
        row.id,
        match.domain,
        match.address,
      ]);
    }
  }
  if (creating) {
    db.run(
      "UPDATE inbox_message_state SET folder='archive',trashed_at=NULL,spam_trash=0,is_starred=0 WHERE message_id=?",
      [row.id],
    );
  }
}
