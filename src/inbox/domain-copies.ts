import type { Database } from "bun:sqlite";
import type { IntakeCopy } from "@/intake/domain-evidence";

export interface CopyEvidence {
  signed: Set<string>;
  sweep: boolean;
  upgraded: boolean;
  unmatched: boolean;
  incomplete: boolean;
  exact: boolean;
}

export function linkCopies(db: Database, copies: Array<IntakeCopy>) {
  const messages = new Map<string, CopyEvidence>();
  const receipts = new Set<bigint>();
  const originals = new Set<string>();
  const links = {
    linkedCopies: 0,
    duplicateCopies: 0,
    tombstonedCopies: 0,
    missingCopies: 0,
    sourceMismatches: 0,
    signedRecipients: 0,
    sweepCopies: 0,
    upgradedCopies: 0,
  };
  // The first replay records the original bytes. The file checksum covers the compressed file.
  const lookup = db.query<
    { deleted: bigint; original: string | null; replay: bigint; message: string | null },
    [string, string, string]
  >(`
    SELECT m.uuid message,
      EXISTS(SELECT 1 FROM inbox_deleted WHERE mailbox_id=b.id AND digest=?1) deleted,
      (SELECT source_key FROM inbox_replays WHERE message_id=m.id AND mailbox_id=b.id ORDER BY rowid LIMIT 1) original,
      EXISTS(SELECT 1 FROM inbox_replays WHERE message_id=m.id AND mailbox_id=b.id
        AND source_key IN ('sha256:'||?1,'verdict:sha256:'||?1)) replay
    FROM inbox_mailboxes b LEFT JOIN inbox_messages m ON m.mailbox_id=b.id AND m.uuid=?2
    WHERE b.uuid=?3`);
  for (const copy of copies) {
    const row = lookup.get(copy.digest ?? "", copy.message, copy.mailbox);
    if (row?.deleted) {
      links.tombstonedCopies++;
      continue;
    }
    if (!row?.message) {
      links.missingCopies++;
      continue;
    }
    let evidence = messages.get(row.message);
    if (!evidence) {
      evidence = {
        signed: new Set(),
        sweep: false,
        upgraded: false,
        unmatched: false,
        incomplete: false,
        exact: false,
      };
      messages.set(row.message, evidence);
    }
    if (!copy.digest || !row.replay) {
      links.sourceMismatches++;
      continue;
    }
    links.linkedCopies++;
    originals.add(copy.digest);
    if (copy.source === "sweep") {
      links.sweepCopies++;
    } else {
      if (copy.source === "upgraded") {
        links.upgradedCopies++;
      }
      if (copy.matches.size) {
        receipts.add(copy.receipt);
      }
      for (const n of copy.matches.values()) {
        links.signedRecipients += n;
      }
    }
    if (
      row.original !== "sha256:" + copy.digest &&
      row.original !== "verdict:sha256:" + copy.digest
    ) {
      links.duplicateCopies++;
      continue;
    }
    evidence.exact = true;
    evidence.sweep ||= copy.source === "sweep";
    evidence.upgraded ||= copy.source === "upgraded";
    evidence.unmatched ||= copy.unmatched;
    evidence.incomplete ||= copy.incomplete;
    for (const domain of copy.matches.keys()) {
      evidence.signed.add(domain);
    }
  }
  return {
    messages,
    intake: { ...links, signedReceipts: receipts.size, distinctOriginals: originals.size },
  };
}
