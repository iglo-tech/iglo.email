// Per-mailbox sender volume counters (#412, docs/design/16-inbox.md section 4.4). Delivery counts
// judged inbound mail it stores here — per sender address and per sender domain, in a fixed 24-hour window
// that starts at the first counted message — and the volume rules in src/inbox/filter.ts compare
// the count (this message included) with the instance thresholds. This module owns the table; a
// counter row is the only state either volume rule reads.
import type { Database } from "bun:sqlite";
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

/** Which windows count, per the rules' modes and limits. */
export interface VolumeKinds {
  readonly address: boolean;
  readonly domain: boolean;
}

interface Window {
  readonly kind: "address" | "domain";
  readonly key: string;
  readonly enabled: boolean;
}

/**
 * The two windows a sender counts in, or null for mail with no usable sender address and for a
 * mailbox that does not exist. The domain key is the ASCII (punycode) form, as the inbox's address
 * identities are matched: the same domain spelled as Unicode IDN or as punycode shares one window.
 */
function windows(db: Database, mailbox: string, fromAddress: string, kinds: VolumeKinds) {
  const address = normalize(fromAddress);
  const at = address.lastIndexOf("@");
  const domain = at > 0 ? asciiDomain(address.slice(at + 1)) : null;
  const box = db
    .query<{ id: bigint }, [string]>("SELECT id FROM inbox_mailboxes WHERE uuid=?")
    .get(mailbox);
  return domain && box
    ? {
        box: box.id,
        list: [
          { kind: "address", key: address, enabled: kinds.address },
          { kind: "domain", key: domain, enabled: kinds.domain },
        ] satisfies Array<Window>,
      }
    : null;
}

/**
 * The count one more message at `at` brings a window to. A window whose 24 hours have run out — or
 * whose start no longer parses — restarts at this message.
 */
function next(db: Database, box: bigint, { kind, key }: Window, at: string): number {
  const row = db
    .query<{ window_start: string; count: number }, [bigint, string, string]>(
      "SELECT window_start,count FROM inbox_filter_volume WHERE mailbox_id=? AND kind=? AND key=?",
    )
    .get(box, kind, key);
  return row && Date.parse(row.window_start) + windowMs > Date.parse(at)
    ? Number(row.count) + 1
    : 1;
}

/** The counts a message would bring its enabled windows to, this message included; writes nothing. */
export function volumeCounts(
  db: Database,
  mailbox: string,
  fromAddress: string,
  at: string,
  kinds: VolumeKinds,
): VolumeCounts {
  const counts: VolumeCounts = {};
  const found = windows(db, mailbox, fromAddress, kinds);
  for (const window of found?.list ?? []) {
    if (found && window.enabled) {
      counts[window.kind] = next(db, found.box, window, at);
    }
  }
  return counts;
}

/**
 * Counts one stored message in its mailbox's address and domain windows (#412). Runs inside the
 * transaction that stores the message, so a retried or duplicate delivery counts once. A kind the
 * caller disables (the rule is off, or its threshold is zero) counts nothing and drops that
 * sender's open window instead, so switching the rule back on starts a fresh window. It also prunes
 * up to `volumePruneBatch` of this mailbox's expired windows, oldest first.
 */
export function recordVolume(
  db: Database,
  mailbox: string,
  fromAddress: string,
  at: string,
  kinds: VolumeKinds,
): void {
  const found = windows(db, mailbox, fromAddress, kinds);
  if (!found) {
    return;
  }
  const { box, list } = found;
  for (const window of list) {
    const { kind, key } = window;
    const count = next(db, box, window, at);
    if (!window.enabled) {
      db.run("DELETE FROM inbox_filter_volume WHERE mailbox_id=? AND kind=? AND key=?", [
        box,
        kind,
        key,
      ]);
    } else if (count === 1) {
      db.run(
        `INSERT INTO inbox_filter_volume(mailbox_id,kind,key,window_start,count) VALUES(?,?,?,?,1)
ON CONFLICT(mailbox_id,kind,key) DO UPDATE SET window_start=excluded.window_start,count=1`,
        [box, kind, key, at],
      );
    } else {
      db.run("UPDATE inbox_filter_volume SET count=? WHERE mailbox_id=? AND kind=? AND key=?", [
        count,
        box,
        kind,
        key,
      ]);
    }
  }
  // The rows just noted start after the cutoff, so the prune cannot take them.
  const cutoff = new Date(Date.parse(at) - windowMs).toISOString();
  db.run(
    `DELETE FROM inbox_filter_volume WHERE mailbox_id=? AND window_start<=?
AND rowid IN (SELECT rowid FROM inbox_filter_volume WHERE mailbox_id=? AND window_start<=?
ORDER BY window_start LIMIT ?)`,
    [box, cutoff, box, cutoff, volumePruneBatch],
  );
}
