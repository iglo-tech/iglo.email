-- Offline copies inherit the legacy thread's state. New deliveries supply their own.
CREATE TRIGGER IF NOT EXISTS inbox_seed_state AFTER INSERT ON inbox_messages BEGIN
 INSERT INTO inbox_message_state(message_id,folder,trashed_at,spam_trash,is_starred)
 SELECT NEW.id,folder,trashed_at,spam_trash,is_starred FROM inbox_threads WHERE id=NEW.thread_id;
END;
CREATE TRIGGER IF NOT EXISTS inbox_forget_state AFTER DELETE ON inbox_message_state BEGIN
 UPDATE inbox_evidence_revision SET revision=revision+1;
END;

CREATE TRIGGER IF NOT EXISTS inbox_send_state AFTER UPDATE OF status,is_read ON inbox_messages
WHEN NEW.direction='outbound' AND NEW.identity_key IS NULL AND
 (NEW.status<>OLD.status OR (NEW.is_read=0 AND OLD.is_read=1)) BEGIN
 UPDATE inbox_message_state SET
 folder=CASE WHEN NEW.status='sending' THEN 'archive' ELSE 'inbox' END,
 trashed_at=NULL,spam_trash=0
 WHERE message_id=NEW.id AND (NEW.status='sending' OR NEW.is_read=0);
END;
