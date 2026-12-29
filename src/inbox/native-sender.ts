import type { Database } from "bun:sqlite";
import { domainToASCII } from "node:url";
import { normalizeDomain } from "@/validation/settings";

// IDNA conversion can parse URL delimiters. Never let a path, address or wildcard become a key.
function normalizeLocalDomain(value: string): string | undefined {
  const name = value.trim();
  if (/[^a-zA-Z0-9.\-\u0080-\u{10ffff}]/u.test(name)) {
    return;
  }
  const ascii = domainToASCII(name);
  if (!ascii || ascii.startsWith("@") || ascii.startsWith("*.")) {
    return;
  }
  return normalizeDomain(ascii);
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

export function historicalNativeSender(db: Database, uuid: string) {
  const row = db
    .query<{ from_address: string }, [string]>(`
    SELECT m.from_address FROM inbox_messages m
    JOIN inbox_addresses a ON a.mailbox_id=m.mailbox_id AND a.address=m.from_address
    WHERE m.uuid=? AND m.direction='outbound' AND m.identity_key IS NULL
      AND m.dedupe_key='sent:'||m.uuid AND m.source_kind IS NULL AND m.source_message_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM inbox_replays WHERE message_id=m.id)`)
    .get(uuid);
  const match = row && localAddress(row.from_address);
  return row && match ? { recipient: row.from_address, domain: match.domain } : null;
}
