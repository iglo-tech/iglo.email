import { isUint8Array } from "node:util/types";
import { verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { Evidence } from "@/inbox/evidence";
import { localAddress } from "@/inbox/native-sender";
import type { ImapSource } from "@/inbox/imap-import";
import type { ImapImportInput } from "@/inbox/types";

export interface ImportAuthority {
  key: KeyObject;
  /** Independent delivery/submission service index. Never populated from the import request. */
  lookup(
    binding: string,
  ): { reference: string; recipients: Array<string>; signature: Uint8Array } | undefined;
}

export function accountBinding(input: ImapImportInput) {
  return JSON.stringify([
    "imap",
    input.mailbox,
    input.host.toLowerCase(),
    input.port ?? 993,
    input.username,
  ]);
}

export function importBinding(
  mailbox: string,
  direction: string,
  digest: string,
  imap?: { account: string; source: ImapSource },
) {
  return JSON.stringify(
    imap
      ? [
          imap.account,
          imap.source.folder,
          imap.source.uidValidity,
          imap.source.uid,
          mailbox,
          direction,
          digest,
        ]
      : ["eml", mailbox, direction, digest],
  );
}

export function hasImportAuthority(
  authority: ImportAuthority | undefined,
): authority is ImportAuthority {
  return (
    !!authority && authority.key.type === "public" && authority.key.asymmetricKeyType === "ed25519"
  );
}

export function importEvidence(
  authority: ImportAuthority | undefined,
  binding: string,
  origin: string,
  digest: string | null,
): Evidence {
  const record = authority?.lookup(binding);
  const source = Bun.SHA256.hash(binding, "hex");
  if (
    hasImportAuthority(authority) &&
    record &&
    typeof record.reference === "string" &&
    record.reference.length &&
    Array.isArray(record.recipients) &&
    record.recipients.length &&
    record.recipients.every(
      (recipient) => typeof recipient === "string" && localAddress(recipient),
    ) &&
    isUint8Array(record.signature) &&
    record.signature.length === 64 &&
    verify(
      null,
      Buffer.from(
        JSON.stringify(["iglo.email/import/v1", binding, record.reference, record.recipients]),
      ),
      authority.key,
      record.signature,
    )
  ) {
    return {
      state: "complete",
      origin,
      reason: "verified complete local matches",
      source: JSON.stringify([source, record.reference]),
      digest,
      matches: record.recipients.map((recipient) => ({ recipient })),
    };
  }
  return {
    state: "unknown",
    origin,
    reason: record ? "invalid source record" : "no source record",
    source,
    digest,
    matches: [],
  };
}
