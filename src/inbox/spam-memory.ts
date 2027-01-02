// Spam samples (#403, docs/design/16-inbox.md section 4.4): the inbox remembers what a manual
// "Report spam" pointed at, and the `spam-memory` rule in src/inbox/filter.ts asks for spam when
// a later delivery replays the template. This module owns the table in whichever database the
// store was opened on — the instance database in shared mode (one instance-wide memory), the
// project's own database in legacy mode (that project's memory; there is no shared handle
// between the instance and a project database).
//
// A sample is a fingerprint, not a copy of the mail: the sender address (normalized, its
// domain in ASCII form beside it), the subject under the threading normalization
// (`normalizedSubject`: reply prefixes stripped, whitespace folded, lowercased) and a hash of
// the normalized body text. The text normalization is trim, collapse every run of whitespace to
// one space, lowercase — in that order — then cut to the first `spamTextCap` characters before
// hashing, so a long body fingerprints by its opening template and hashing stays bounded. An
// empty normalized text hashes to empty: no body signal, never a match on "both empty".
//
// Samples are written only where the caller records a manual move to spam (the thread patches
// in src/inbox/store.ts and src/inbox/scoped-writes.ts); a delivery — verdict spam, an enforced
// rule, a shadow hit — never writes one. Matching happens at delivery (src/inbox/deliver.ts
// looks the fingerprint up through the store, only for a copy the guards judge and only while
// the rule is not off) and the hit is counted with the stored copy: `hits` and `last_hit_at`
// are how false learning shows itself before anyone enforces the rule.
import type { Database } from "bun:sqlite";
import { senderIdentity } from "@/inbox/mime";
import { normalizedSubject } from "@/inbox/threading";
import type { SpamSample, SpamSampleMatch } from "@/inbox/types";

/** Characters of normalized body text the fingerprint hashes (#403): the template's opening. */
export const spamTextCap = 8192;

/**
 * A subject shouted from another address at the same domain only counts when it is long enough
 * to be a template rather than a greeting (#403): at least this many characters after the
 * threading normalization. The exact-address match has no length floor — the address itself is
 * the evidence — and a body-hash match has none either: identical text is identical text.
 */
export const spamSubjectFloor = 12;

/** The body-text fingerprint: SHA-256 hex of the normalized, capped text; empty when there is none. */
export function spamTextHash(text: string): string {
  const normalized = text.trim().replaceAll(/\s+/gu, " ").toLowerCase().slice(0, spamTextCap);
  return normalized ? Bun.SHA256.hash(normalized, "hex") : "";
}

/** What a sample is taken from. */
export interface SampledMessage {
  readonly address: string;
  readonly subject: string;
  readonly text: string;
}

/** One message reduced to what a sample stores and a delivery matches against. */
export interface SpamFingerprint {
  readonly address: string;
  readonly domain: string;
  readonly subject: string;
  readonly bodyHash: string;
}

/** The sender's domain as samples keep it (ASCII form), or empty when the address has none. */
export function senderDomain(address: string): string {
  return senderIdentity(address).domain;
}

/**
 * The fingerprint of one message, or null when its sender address carries no domain to match
 * on: such a message teaches nothing and matches nothing. The address is normalized as the
 * store keeps From addresses, with its domain folded to ASCII (punycode), so the same domain
 * spelled either way is one domain.
 */
export function spamFingerprint(
  address: string,
  subject: string,
  text: string,
): SpamFingerprint | null {
  const { address: folded, domain } = senderIdentity(address);
  return domain
    ? { address: folded, domain, subject: normalizedSubject(subject), bodyHash: spamTextHash(text) }
    : null;
}

/**
 * Whether the samples table exists yet. A store in production runs on a migrated database;
 * only fixtures built at an older schema ask, and there the memory simply is not there yet —
 * matching finds nothing and recording teaches nothing — instead of failing on a table that
 * does not exist yet, as the trust flags degrade in the store (#400).
 */
function hasSamples(db: Database): boolean {
  return !!db
    .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='inbox_spam_samples'")
    .get();
}

interface SampleRow {
  id: bigint;
  address: string;
  domain: string;
  subject: string;
  body_hash: string;
  hits: bigint;
  last_hit_at: string | null;
  created_at: string;
}

const columns = "id,address,domain,subject,body_hash,hits,last_hit_at,created_at";

function describe(row: SampleRow): SpamSample {
  return {
    id: Number(row.id),
    address: row.address,
    domain: row.domain,
    subject: row.subject,
    body_hash: row.body_hash,
    hits: Number(row.hits),
    last_hit_at: row.last_hit_at,
    created_at: row.created_at,
  };
}

/**
 * Records one sample per distinct fingerprint among `rows`, silently keeping the first when a
 * template is reported again (its hit count and age are the evidence, not the re-report). No
 * transaction of its own: the thread patches that record call this inside theirs, so a sample
 * exists exactly when the move to spam committed. Rows whose sender carries no domain are
 * skipped, as in `spamFingerprint`.
 */
export function recordSpamSamples(
  db: Database,
  rows: ReadonlyArray<SampledMessage>,
  at: string,
  reporter = "",
): void {
  if (!hasSamples(db)) {
    return;
  }
  const insert = db.query(
    `INSERT INTO inbox_spam_samples(address,domain,subject,body_hash,created_at) VALUES(?,?,?,?,?)
ON CONFLICT(address,subject,body_hash) DO NOTHING`,
  );
  const report = db.query(
    `INSERT OR IGNORE INTO inbox_spam_sample_reports(sample_id,reporter)
SELECT id,? FROM inbox_spam_samples WHERE address=? AND subject=? AND body_hash=?`,
  );
  for (const row of rows) {
    const fingerprint = spamFingerprint(row.address, row.subject, row.text);
    if (fingerprint) {
      insert.run(
        fingerprint.address,
        fingerprint.domain,
        fingerprint.subject,
        fingerprint.bodyHash,
        at,
      );
      report.run(reporter, fingerprint.address, fingerprint.subject, fingerprint.bodyHash);
    }
  }
}

/** Every domain some sample was taught for. */
export function spamSampleDomains(db: Database): ReadonlySet<string> {
  return new Set(
    hasSamples(db)
      ? db
          .query<{ domain: string }, []>("SELECT DISTINCT domain FROM inbox_spam_samples")
          .all()
          .map((row) => row.domain)
      : [],
  );
}

/**
 * Forgets the exact fingerprints of messages a person moves back out of spam ("Not spam", or
 * undoing a report): what the report taught goes with it. A `reporter` takes back only its own
 * report, and the sample stays while another project or the owner still stands by it; the owner
 * (null) takes back all of them. Runs inside the caller's transaction.
 */
export function forgetSpamSamples(
  db: Database,
  rows: ReadonlyArray<SampledMessage>,
  reporter: string | null,
): void {
  if (!hasSamples(db)) {
    return;
  }
  const withdraw = db.query(
    `DELETE FROM inbox_spam_sample_reports WHERE (?1 IS NULL OR reporter=?1) AND sample_id=(
SELECT id FROM inbox_spam_samples WHERE address=?2 AND subject=?3 AND body_hash=?4)`,
  );
  const remove = db.query(
    `DELETE FROM inbox_spam_samples WHERE address=? AND subject=? AND body_hash=?
AND NOT EXISTS(SELECT 1 FROM inbox_spam_sample_reports WHERE sample_id=inbox_spam_samples.id)`,
  );
  for (const row of rows) {
    const fingerprint = spamFingerprint(row.address, row.subject, row.text);
    if (fingerprint) {
      withdraw.run(reporter, fingerprint.address, fingerprint.subject, fingerprint.bodyHash);
      remove.run(fingerprint.address, fingerprint.subject, fingerprint.bodyHash);
    }
  }
}

/** Every sample, newest first, bounded: the list the settings page and the API serve. */
export function listSpamSamples(db: Database): Array<SpamSample> {
  if (!hasSamples(db)) {
    return [];
  }
  return db
    .query<SampleRow, []>(
      `SELECT ${columns} FROM inbox_spam_samples ORDER BY created_at DESC,id DESC LIMIT 500`,
    )
    .all()
    .map(describe);
}

/** Removes one sample by id; answers whether one was there. Deleting never un-files copies already delivered. */
export function deleteSpamSample(db: Database, id: number): boolean {
  return hasSamples(db) && db.run("DELETE FROM inbox_spam_samples WHERE id=?", [id]).changes > 0;
}

/**
 * The sample a fingerprint replays, if any, among those at the sender's domain: the same address
 * with a matching non-empty subject or a matching non-empty body hash, or — a different address at
 * the domain — a matching body hash, or a matching subject at least `spamSubjectFloor` characters
 * long. When several match, the exact-address one wins, then a body match, then the oldest: one
 * delivery counts one hit on one sample, the one it would be filed by.
 */
function findSample(db: Database, fingerprint: SpamFingerprint): SampleRow | null {
  const { address, domain, subject, bodyHash } = fingerprint;
  const longSubject = subject.length >= spamSubjectFloor ? subject : "";
  return (
    db
      .query<
        SampleRow,
        [string, string, string, string, string, string, string, string, string, string]
      >(
        `SELECT ${columns} FROM inbox_spam_samples
WHERE domain=?
AND ((address=? AND ((subject<>'' AND subject=?) OR (body_hash<>'' AND body_hash=?)))
  OR (address<>? AND ((body_hash<>'' AND body_hash=?) OR (?<>'' AND subject=?))))
ORDER BY (address=?) DESC,(body_hash<>'' AND body_hash=?) DESC,id ASC LIMIT 1`,
      )
      .get(
        domain,
        address,
        subject,
        bodyHash,
        address,
        bodyHash,
        longSubject,
        subject,
        address,
        bodyHash,
      ) ?? null
  );
}

/** What one matched sample says about a fingerprint, without counting anything on it. */
function sampleMatch(row: SampleRow, fingerprint: SpamFingerprint): SpamSampleMatch {
  const byAddress = row.address === fingerprint.address;
  const byBody = row.body_hash !== "" && row.body_hash === fingerprint.bodyHash;
  const scope = byAddress ? "sender address" : "sender domain";
  const signal = byBody ? "body" : "subject";
  return {
    sample: describe(row),
    address: byAddress,
    body: byBody,
    reason: `same ${scope} and ${signal} as a message reported as spam`,
  };
}

/**
 * The sample this fingerprint replays, without counting a hit on it: a retro-sweep preview (#405)
 * must mutate nothing, and delivery counts through `countSpamSample` once the copy is stored.
 */
export function peekSpamSample(db: Database, fingerprint: SpamFingerprint): SpamSampleMatch | null {
  if (!hasSamples(db)) {
    return null;
  }
  const row = findSample(db, fingerprint);
  return row ? sampleMatch(row, fingerprint) : null;
}

/** Counts a hit on the sample a delivery matched, inside the transaction that stores the copy. */
export function countSpamSample(db: Database, id: number, at: string): void {
  db.run("UPDATE inbox_spam_samples SET hits=hits+1,last_hit_at=? WHERE id=?", [at, id]);
}
