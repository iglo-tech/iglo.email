-- #400 (section 4.4): sender trust tiers. A contact row is a sender this mailbox has seen;
-- the two flags say why it is trusted instead: trusted_manual when the user marked the sender
-- always-allow, trusted_derived when history earns it (we sent to the address, answered in a
-- thread from them, or starred a thread from them). trusted = either flag, seen = a row with
-- neither, unknown = no row.
-- The table is rebuilt (#402's pattern) so the migration stays runnable when upgrade tests
-- rewind user_version; on such an artificial rerun the flags are copied as 0 and the derived
-- backfill below re-earns them, but a manual mark would be lost. No production upgrade runs
-- this twice, and rows, names and times are preserved exactly either way.
CREATE TABLE IF NOT EXISTS inbox_contacts_new (
 mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE, address TEXT NOT NULL, name TEXT NOT NULL,
 last_at TEXT NOT NULL, trusted_manual INTEGER NOT NULL DEFAULT 0 CHECK(trusted_manual IN (0, 1)),
 trusted_derived INTEGER NOT NULL DEFAULT 0 CHECK(trusted_derived IN (0, 1)), PRIMARY KEY(mailbox_id, address)
);
INSERT OR IGNORE INTO inbox_contacts_new(mailbox_id,address,name,last_at,trusted_manual,trusted_derived)
SELECT mailbox_id,address,name,last_at,0,0 FROM inbox_contacts;
DROP TABLE inbox_contacts;
ALTER TABLE inbox_contacts_new RENAME TO inbox_contacts;
CREATE INDEX IF NOT EXISTS inbox_contact_time ON inbox_contacts(last_at DESC);
CREATE INDEX IF NOT EXISTS inbox_box_contact_time ON inbox_contacts(mailbox_id,last_at DESC);
-- Backfill (#400): everyone a sent or bounced outbound message went to is trusted from
-- history. Recipients are matched lowercased and trimmed, the same folding both sides see;
-- an address whose stored form differs only beyond that (a non-ASCII domain kept as typed
-- next to its ASCII contact form) stays seen. Drafts, sending, unknown and failed sends did
-- not go out, so they earn nothing. A recipient the mail server refused on that message
-- (refused_json) earns nothing from it either, exactly as settle() treats it live; accepted
-- on another message, they earn trust from that one. Contacts an outbound recipient never
-- had are created.
INSERT OR IGNORE INTO inbox_contacts(mailbox_id,address,name,last_at,trusted_manual,trusted_derived)
SELECT m.mailbox_id,lower(trim(j.value->>'address')),coalesce(max(j.value->>'name'),''),max(m.message_at),0,1
FROM inbox_messages m,
json_each(json_array(json(m.to_json),json(m.cc_json),json(m.bcc_json))) a,
json_each(a.value) j
WHERE m.direction='outbound' AND m.status IN ('sent','bounced')
AND trim(coalesce(j.value->>'address',''))<>''
AND NOT EXISTS(SELECT 1 FROM json_each(json(m.refused_json)) r
 WHERE lower(trim(r.value->>'address'))=lower(trim(j.value->>'address')))
GROUP BY m.mailbox_id,lower(trim(j.value->>'address'));
UPDATE inbox_contacts SET trusted_derived=1 WHERE EXISTS(
 SELECT 1 FROM inbox_messages m,
 json_each(json_array(json(m.to_json),json(m.cc_json),json(m.bcc_json))) a,
 json_each(a.value) j
 WHERE m.direction='outbound' AND m.status IN ('sent','bounced')
 AND m.mailbox_id=inbox_contacts.mailbox_id
 AND lower(trim(j.value->>'address'))=lower(inbox_contacts.address)
 AND NOT EXISTS(SELECT 1 FROM json_each(json(m.refused_json)) r
  WHERE lower(trim(r.value->>'address'))=lower(trim(j.value->>'address'))));
