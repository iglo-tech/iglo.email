-- Offline copies inherit the legacy thread's state. New deliveries supply their own.
CREATE TRIGGER IF NOT EXISTS inbox_seed_state AFTER INSERT ON inbox_messages BEGIN
 INSERT INTO inbox_message_state(message_id,folder,trashed_at,spam_trash,is_starred)
 SELECT NEW.id,folder,trashed_at,spam_trash,is_starred FROM inbox_threads WHERE id=NEW.thread_id;
END;
CREATE TRIGGER IF NOT EXISTS inbox_forget_state AFTER DELETE ON inbox_message_state BEGIN
 UPDATE inbox_evidence_revision SET revision=revision+1;
END;
