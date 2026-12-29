# Staged instance Inbox import adapters

The instance runtime can mount `scopedImportRoutes` on its authenticated views. The legacy project importer continues to use its existing contract. The five staged routes require `inbox:manage` on project mounts and the runtime's instance authorization on the owner mount. Writes require exactly one current `revision` query parameter to prevent accepting an upload or cancellation against stale access; `GET` routes allow omitting `revision` and reject any mismatched or repeated `revision` with `409`. Import start routes check project authority and account proof before checking whether another import is running, so unauthorized project callers receive `403` rather than `409` or `429`. EML retains the existing MIME type and query fields. IMAP accepts only mailbox, host, port, username, password and include. No request parameter can supply evidence, a verification key or an assignment.

## Source trust

The default configuration has no trusted source. Only the owner can import in that configuration. An optional `ImportAuthority` is a runtime dependency with a pinned Ed25519 public key and a synchronous local index of records from the original delivery or submission service. Selecting a production authority remains an operational decision. Never build this index by signing operator annotations, uploaded files, observed headers or IMAP listings.

The service signs the UTF-8 bytes of compact JSON `["iglo.email/import/v1", binding, reference, recipients]`. The reference identifies the source record. The nonempty recipients array is the complete, ordered set of served local addresses or validated local submitters. A partial set must never be signed. The binding itself is a compact JSON string.

- EML uses `["eml", mailboxUUID, direction, originalSHA256]`.
- IMAP account scope uses `["imap", mailboxUUID, lowercaseHost, port, username]` with default port 993. This separate assertion covers the entire account history and job metadata. Mixed or uncertain histories need the owner view.
- An IMAP item uses `[accountBinding, folder, decimalUIDVALIDITYString, numericUID, mailboxUUID, direction, originalSHA256]`. Account proof alone grants no message access.

The original digest is lowercase hexadecimal. The adapter stores a binding digest and verified source reference with the evidence. Job progress belongs to the submitting project and domain registry revision, or exclusively to the owner. Any registry change withdraws project access to older job metadata. The runtime checks holds and access again during delivery and checkpoint writes. A rejected item stops the job before the UID advances. The next run uses the existing retry and UIDVALIDITY logic.

## Offline preflight

`forGrant(grant).dryRun(items, onCheckpoint)` streams already selected originals, optionally with IMAP source coordinates, without fetching or writing mail. It counts bytes, items, proven sources, owner-only classifications, existing replay keys and exact tombstones. Classification counts describe submitted source records. Existing unresolved mail stays unresolved even on a proven replay. Parsing, semantic duplicates and semantic tombstones are evaluated at delivery. The optional callback receives one digest per item in order. The returned manifest digest covers their ordered concatenation. Supply the corresponding digest to `eml(raw, input, recheck, expected)` to refuse changed bytes, metadata, evidence or mapping before delivery. A restart can resubmit the same selection using normal mailbox replay protection.
