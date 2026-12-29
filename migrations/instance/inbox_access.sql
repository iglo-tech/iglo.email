-- The access epoch survives remove/re-add cycles even at the same clock instant.
CREATE TABLE IF NOT EXISTS inbox_access_revision (
 id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL
);
INSERT OR IGNORE INTO inbox_access_revision VALUES(1,0);

CREATE TRIGGER IF NOT EXISTS inbox_identity_added AFTER INSERT ON inbox_address_changes BEGIN
 UPDATE inbox_access_revision SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_identity_changed AFTER UPDATE ON inbox_address_changes BEGIN
 UPDATE inbox_access_revision SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_draft_sender_changed AFTER UPDATE OF from_address ON inbox_messages
WHEN OLD.status='draft' AND OLD.from_address!=NEW.from_address AND NOT (
 OLD.from_address='' AND NEW.from_address!='' AND
 EXISTS(SELECT 1 FROM inbox_message_state WHERE message_id=OLD.id AND evidence='unknown') AND
 EXISTS(SELECT 1 FROM inbox_addresses WHERE mailbox_id=NEW.mailbox_id AND address=NEW.from_address)
) BEGIN
 UPDATE inbox_access_revision SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_evidence_withdrawn AFTER UPDATE OF evidence ON inbox_message_state
WHEN OLD.evidence!='unknown' AND OLD.evidence!=NEW.evidence BEGIN
 UPDATE inbox_access_revision SET revision=revision+1;
END;
