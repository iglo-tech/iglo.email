// Per-mailbox sender volume counters (#412, docs/design/16-inbox.md section 4.4). Delivery counts
// judged inbound mail here — per sender address and per sender domain, in a fixed 24-hour window
// that starts at the first counted message — and the volume rules in src/inbox/filter.ts compare
// the count (this message included) with the instance thresholds. This module owns the table; a
// counter row is the only state either volume rule reads.
import type { Database } from "bun:sqlite";
import { writeTransaction } from "@/db/transaction";
import { normalize } from "@/inbox/mime";
import { asciiDomain } from "@/validation/settings";

/** The fresh-instance limits: counted messages per sender address, and per sender domain. */
export const defaultVolumeAddress = 5;
export const defaultVolumeDomain = 20;
const windowMs = 86_400_000;

/**
 * Expired windows one counted delivery prunes from its mailbox, oldest first (#412 review): a
 * rotating-address wave must not grow the table without bound between the deliveries the
 * mailbox actually receives, and the prune rides the counting transaction instead of a loop.
 */
export const volumePruneBatch = 100;

/** A stored threshold read back: a whole number of messages, zero or more, else the default. */
export function volumeLimit(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/** The counts one judged message brought its mailbox's windows to, this message included. */
export interface VolumeCounts {
  address?: number;
  domain?: number;
}

/**
 * Counts one judged message in its mailbox's address and domain windows (#412) and answers the
 * counts after it. A window whose 24 hours have run out — or whose start no longer parses —
 * restarts at this message; inside the window the count only grows. A kind the caller disables
 * (the rule is off, or its threshold is zero) counts nothing and drops that sender's open window
 * instead, so switching the rule back on starts a fresh window. The same transaction prunes up
 * to `volumePruneBatch` of this mailbox's expired windows, oldest first. Mail with no usable
 * sender address counts nowhere, as do copies for a mailbox that does not exist.
 */
export function recordVolume(
  db: Database,
  mailbox: string,
  fromAddress: string,
  at: string,
  countAddress: boolean,
  countDomain: boolean,
): VolumeCounts {
  const address = normalize(fromAddress);
  const domainAt = address.lastIndexOf("@");
  const atMs = Date.parse(at);
  if (!address || domainAt <= 0 || !Number.isFinite(atMs)) {
    return {};
  }
  // The domain key is the ASCII (punycode) form, as the inbox's address identities are matched:
  // the same domain spelled as Unicode IDN or as punycode shares one window.
  const domain = asciiDomain(address.slice(domainAt + 1));
  if (!domain) {
    return {};
  }
  const box = db
    .query<{ id: bigint }, [string]>("SELECT id FROM inbox_mailboxes WHERE uuid=?")
    .get(mailbox);
  if (!box) {
    return {};
  }
  const note = (kind: "address" | "domain", key: string, enabled: boolean): number | undefined => {
    if (!enabled) {
      db.run("DELETE FROM inbox_filter_volume WHERE mailbox_id=? AND kind=? AND key=?", [
        box.id,
        kind,
        key,
      ]);
      return undefined;
    }
    const row = db
      .query<{ window_start: string; count: number }, [bigint, string, string]>(
        "SELECT window_start,count FROM inbox_filter_volume WHERE mailbox_id=? AND kind=? AND key=?",
      )
      .get(box.id, kind, key);
    // Inside the window only when its end is still ahead of this message; an unparseable start
    // makes the comparison false and restarts the window like an expired one does.
    if (!row || !(Date.parse(row.window_start) + windowMs > atMs)) {
      db.run(
        `INSERT INTO inbox_filter_volume(mailbox_id,kind,key,window_start,count) VALUES(?,?,?,?,1)
ON CONFLICT(mailbox_id,kind,key) DO UPDATE SET window_start=excluded.window_start,count=1`,
        [box.id, kind, key, at],
      );
      return 1;
    }
    db.run("UPDATE inbox_filter_volume SET count=count+1 WHERE mailbox_id=? AND kind=? AND key=?", [
      box.id,
      kind,
      key,
    ]);
    return Number(row.count) + 1;
  };
  return writeTransaction(db, () => {
    const counts: VolumeCounts = {};
    const addressCount = note("address", address, countAddress);
    if (addressCount !== undefined) {
      counts.address = addressCount;
    }
    const domainCount = note("domain", domain, countDomain);
    if (domainCount !== undefined) {
      counts.domain = domainCount;
    }
    // Opportunistic prune (#412 review): sweep this mailbox's expired windows, oldest first,
    // bounded per judged delivery. The rows just noted start at `at`, never at or before the
    // cutoff, so the prune cannot take the window this message opened or refreshed.
    const cutoff = new Date(atMs - windowMs).toISOString();
    db.run(
      `DELETE FROM inbox_filter_volume WHERE mailbox_id=? AND window_start<=?
AND rowid IN (SELECT rowid FROM inbox_filter_volume WHERE mailbox_id=? AND window_start<=?
ORDER BY window_start LIMIT ?)`,
      [box.id, cutoff, box.id, cutoff, volumePruneBatch],
    );
    return counts;
  });
}
