UPDATE roles SET permissions=json_insert(permissions,'$[#]','inbox:get')
WHERE id=1 AND type='user' AND name='Super Admin'
AND NOT EXISTS (SELECT 1 FROM json_each(permissions) WHERE value='inbox:get');
UPDATE roles SET permissions=json_insert(permissions,'$[#]','inbox:send')
WHERE id=1 AND type='user' AND name='Super Admin'
AND NOT EXISTS (SELECT 1 FROM json_each(permissions) WHERE value='inbox:send');
UPDATE roles SET permissions=json_insert(permissions,'$[#]','inbox:manage')
WHERE id=1 AND type='user' AND name='Super Admin'
AND NOT EXISTS (SELECT 1 FROM json_each(permissions) WHERE value='inbox:manage');

CREATE TABLE IF NOT EXISTS inbox_state (
 id INTEGER PRIMARY KEY CHECK(id=1), sends_mail INTEGER NOT NULL DEFAULT 0,
 draft_revision INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO inbox_state(id) VALUES(1);

CREATE TABLE IF NOT EXISTS inbox_mailboxes (
 id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL, address TEXT UNIQUE NOT NULL,
 display_name TEXT NOT NULL, signature_html TEXT NOT NULL, is_default INTEGER NOT NULL,
 catch_all_domain TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS inbox_default ON inbox_mailboxes(is_default) WHERE is_default=1;
CREATE TABLE IF NOT EXISTS inbox_addresses (
 address TEXT PRIMARY KEY, mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE,
 display_name TEXT NOT NULL, is_alias INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_aliases ON inbox_addresses(mailbox_id,address);
CREATE TABLE IF NOT EXISTS inbox_address_changes (
 digest TEXT PRIMARY KEY, assigned_at TEXT, released_at TEXT
);
CREATE INDEX IF NOT EXISTS inbox_released_at ON inbox_address_changes(released_at);
CREATE TABLE IF NOT EXISTS inbox_threads (
 id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL, mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE,
 subject TEXT NOT NULL, normalized_subject TEXT NOT NULL, snippet TEXT NOT NULL DEFAULT '',
 participants_json TEXT NOT NULL DEFAULT '[]', recipients_json TEXT NOT NULL DEFAULT '[]',
 folder TEXT NOT NULL CHECK(folder IN ('inbox','archive','spam','trash')), trashed_at TEXT, spam_trash INTEGER NOT NULL DEFAULT 0,
 unread_count INTEGER NOT NULL DEFAULT 0, is_starred INTEGER NOT NULL DEFAULT 0, message_count INTEGER NOT NULL DEFAULT 0,
 has_attachments INTEGER NOT NULL DEFAULT 0, has_sent INTEGER NOT NULL DEFAULT 0, send_problem TEXT,
 last_message_at TEXT NOT NULL, merged_into INTEGER REFERENCES inbox_threads ON DELETE CASCADE,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_redirects ON inbox_threads(merged_into) WHERE merged_into IS NOT NULL;
CREATE INDEX IF NOT EXISTS inbox_subject ON inbox_threads(mailbox_id,normalized_subject,last_message_at DESC,id DESC) WHERE merged_into IS NULL AND folder!='spam' AND spam_trash=0;
CREATE INDEX IF NOT EXISTS inbox_expiry ON inbox_threads(trashed_at) WHERE trashed_at IS NOT NULL AND merged_into IS NULL;
CREATE INDEX IF NOT EXISTS inbox_files_recent ON inbox_threads(last_message_at DESC,id DESC) WHERE merged_into IS NULL AND has_attachments=1;
CREATE INDEX IF NOT EXISTS inbox_files_box ON inbox_threads(mailbox_id,last_message_at DESC,id DESC) WHERE merged_into IS NULL AND has_attachments=1;
CREATE INDEX IF NOT EXISTS inbox_counts ON inbox_threads(mailbox_id,folder,unread_count) WHERE merged_into IS NULL;
CREATE INDEX IF NOT EXISTS inbox_recent ON inbox_threads(last_message_at DESC,id DESC) WHERE merged_into IS NULL;
CREATE INDEX IF NOT EXISTS inbox_folder ON inbox_threads(folder,last_message_at DESC,id DESC) WHERE merged_into IS NULL;
CREATE INDEX IF NOT EXISTS inbox_sent ON inbox_threads(last_message_at DESC,id DESC) WHERE merged_into IS NULL AND has_sent=1;
CREATE INDEX IF NOT EXISTS inbox_starred ON inbox_threads(last_message_at DESC,id DESC) WHERE merged_into IS NULL AND is_starred=1;
CREATE INDEX IF NOT EXISTS inbox_unread ON inbox_threads(last_message_at DESC,id DESC) WHERE merged_into IS NULL AND unread_count>0 AND folder='inbox';
CREATE INDEX IF NOT EXISTS inbox_recent_box ON inbox_threads(mailbox_id,last_message_at DESC,id DESC) WHERE merged_into IS NULL;
CREATE INDEX IF NOT EXISTS inbox_folder_box ON inbox_threads(mailbox_id,folder,last_message_at DESC,id DESC) WHERE merged_into IS NULL;
CREATE INDEX IF NOT EXISTS inbox_sent_box ON inbox_threads(mailbox_id,last_message_at DESC,id DESC) WHERE merged_into IS NULL AND has_sent=1;
CREATE INDEX IF NOT EXISTS inbox_starred_box ON inbox_threads(mailbox_id,last_message_at DESC,id DESC) WHERE merged_into IS NULL AND is_starred=1;
CREATE INDEX IF NOT EXISTS inbox_unread_box ON inbox_threads(mailbox_id,last_message_at DESC,id DESC) WHERE merged_into IS NULL AND unread_count>0 AND folder='inbox';
CREATE TABLE IF NOT EXISTS inbox_messages (
 id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT UNIQUE NOT NULL, thread_id INTEGER NOT NULL REFERENCES inbox_threads ON DELETE CASCADE,
 mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE,
 direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
 status TEXT NOT NULL CHECK(status IN ('received','draft','sending','sent','unknown','failed','bounced')),
 status_detail TEXT NOT NULL DEFAULT '', refused_json TEXT NOT NULL DEFAULT '[]', is_read INTEGER NOT NULL,
 rfc_message_id TEXT COLLATE NOCASE NOT NULL DEFAULT '', sent_message_id TEXT COLLATE NOCASE NOT NULL DEFAULT '', ses_id TEXT COLLATE NOCASE NOT NULL DEFAULT '',
 in_reply_to TEXT NOT NULL DEFAULT '', references_json TEXT NOT NULL DEFAULT '[]',
 from_address TEXT NOT NULL, from_name TEXT NOT NULL, to_json TEXT NOT NULL, cc_json TEXT NOT NULL, bcc_json TEXT NOT NULL,
 reply_to_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL, snippet TEXT NOT NULL, text_body TEXT NOT NULL, html_body TEXT NOT NULL,
 has_remote_images INTEGER NOT NULL DEFAULT 0,
 raw_file TEXT UNIQUE, raw_file_sha256 TEXT, raw_size INTEGER NOT NULL DEFAULT 0, dedupe_key TEXT NOT NULL, identity_key TEXT,
 auth_json TEXT NOT NULL DEFAULT '{}', delivered_to TEXT NOT NULL DEFAULT '', message_at TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1, source_message_id INTEGER REFERENCES inbox_messages ON DELETE SET NULL, source_kind TEXT,
 resend_draft_id INTEGER REFERENCES inbox_messages ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 CHECK ((raw_file IS NULL) = (raw_file_sha256 IS NULL)),
 UNIQUE(mailbox_id,dedupe_key), UNIQUE(mailbox_id,identity_key)
);
CREATE INDEX IF NOT EXISTS inbox_conversation ON inbox_messages(thread_id,message_at,id);
CREATE INDEX IF NOT EXISTS inbox_sources ON inbox_messages(source_message_id);
CREATE INDEX IF NOT EXISTS inbox_resends ON inbox_messages(resend_draft_id);
CREATE INDEX IF NOT EXISTS inbox_rfc ON inbox_messages(rfc_message_id);
CREATE INDEX IF NOT EXISTS inbox_local ON inbox_messages(sent_message_id);
CREATE INDEX IF NOT EXISTS inbox_ses ON inbox_messages(ses_id);
CREATE INDEX IF NOT EXISTS inbox_drafts ON inbox_messages(message_at DESC,id DESC) WHERE status='draft';
CREATE INDEX IF NOT EXISTS inbox_box_drafts ON inbox_messages(mailbox_id,message_at DESC,id DESC) WHERE status='draft';
CREATE INDEX IF NOT EXISTS inbox_thread_drafts ON inbox_messages(thread_id,message_at DESC,id DESC) WHERE status='draft';
CREATE INDEX IF NOT EXISTS inbox_sending ON inbox_messages(status) WHERE status='sending';
CREATE TABLE IF NOT EXISTS inbox_replays (
 mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE,
 source_key TEXT NOT NULL, message_id INTEGER NOT NULL REFERENCES inbox_messages ON DELETE CASCADE,
 PRIMARY KEY(mailbox_id,source_key)
);
CREATE INDEX IF NOT EXISTS inbox_replay_message ON inbox_replays(message_id);
CREATE TABLE IF NOT EXISTS inbox_deleted (
 mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE,
 digest TEXT NOT NULL, deleted_at TEXT NOT NULL, PRIMARY KEY(mailbox_id,digest)
);
CREATE TABLE IF NOT EXISTS inbox_attachments (
 id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL, message_id INTEGER NOT NULL REFERENCES inbox_messages ON DELETE CASCADE,
 filename TEXT NOT NULL, content_type TEXT NOT NULL, content_id TEXT NOT NULL, disposition TEXT NOT NULL,
 size INTEGER NOT NULL, file TEXT UNIQUE NOT NULL, sha256 TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_parts ON inbox_attachments(message_id);
CREATE TABLE IF NOT EXISTS inbox_removed_attachments (
 message_id INTEGER NOT NULL REFERENCES inbox_messages ON DELETE CASCADE, uuid TEXT NOT NULL,
 PRIMARY KEY(message_id,uuid)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS inbox_contacts (
 mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE, address TEXT NOT NULL, name TEXT NOT NULL,
 last_at TEXT NOT NULL, PRIMARY KEY(mailbox_id,address)
);
CREATE INDEX IF NOT EXISTS inbox_contact_time ON inbox_contacts(last_at DESC);
CREATE INDEX IF NOT EXISTS inbox_box_contact_time ON inbox_contacts(mailbox_id,last_at DESC);
CREATE TABLE IF NOT EXISTS inbox_refs (
 mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE, ref TEXT NOT NULL,
 thread_id INTEGER NOT NULL REFERENCES inbox_threads ON DELETE CASCADE, PRIMARY KEY(mailbox_id,ref)
);
CREATE INDEX IF NOT EXISTS inbox_thread_refs ON inbox_refs(thread_id);
CREATE TABLE IF NOT EXISTS inbox_import_jobs (
 id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL, mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes ON DELETE CASCADE,
 status TEXT NOT NULL CHECK(status IN ('running','completed','failed','cancelled')), host TEXT NOT NULL, username TEXT NOT NULL,
 folders_json TEXT NOT NULL DEFAULT '[]', imported INTEGER NOT NULL DEFAULT 0, duplicates INTEGER NOT NULL DEFAULT 0,
 failed INTEGER NOT NULL DEFAULT 0, failures_json TEXT NOT NULL DEFAULT '[]', error TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS inbox_running ON inbox_import_jobs(status) WHERE status='running';
CREATE INDEX IF NOT EXISTS inbox_jobs ON inbox_import_jobs(mailbox_id,id DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS inbox_messages_fts USING fts5(
 subject,sender,recipients,body,content='',contentless_delete=1,tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS inbox_index_insert AFTER INSERT ON inbox_messages BEGIN
 INSERT INTO inbox_messages_fts(rowid,subject,sender,recipients,body) VALUES(new.id,
  replace(replace(new.subject,'ł','l'),'Ł','L'),
  replace(replace(new.from_name||' '||new.from_address,'ł','l'),'Ł','L'),
  replace(replace((SELECT group_concat(value,' ') FROM json_tree(json_array(json(new.to_json),json(new.cc_json),json(new.bcc_json))) WHERE type='text'),'ł','l'),'Ł','L'),
  replace(replace(new.text_body,'ł','l'),'Ł','L'));
END;
CREATE TRIGGER IF NOT EXISTS inbox_index_delete AFTER DELETE ON inbox_messages BEGIN
 DELETE FROM inbox_messages_fts WHERE rowid=old.id;
END;
CREATE TRIGGER IF NOT EXISTS inbox_index_update AFTER UPDATE OF subject,from_name,from_address,to_json,cc_json,bcc_json,text_body,reply_to_json ON inbox_messages BEGIN
 DELETE FROM inbox_messages_fts WHERE rowid=old.id;
 INSERT INTO inbox_messages_fts(rowid,subject,sender,recipients,body) VALUES(new.id,
  replace(replace(new.subject,'ł','l'),'Ł','L'),
  replace(replace(new.from_name||' '||new.from_address,'ł','l'),'Ł','L'),
  replace(replace((SELECT group_concat(value,' ') FROM json_tree(json_array(json(new.to_json),json(new.cc_json),json(new.bcc_json))) WHERE type='text'),'ł','l'),'Ł','L'),
  replace(replace(new.text_body,'ł','l'),'Ł','L'));
END;
CREATE TRIGGER IF NOT EXISTS inbox_threads_insert AFTER INSERT ON inbox_threads BEGIN
 UPDATE inbox_state SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_threads_update AFTER UPDATE ON inbox_threads BEGIN
 UPDATE inbox_state SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_threads_delete AFTER DELETE ON inbox_threads BEGIN
 UPDATE inbox_state SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_messages_insert AFTER INSERT ON inbox_messages BEGIN
 UPDATE inbox_state SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_messages_update AFTER UPDATE ON inbox_messages BEGIN
 UPDATE inbox_state SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_messages_delete AFTER DELETE ON inbox_messages BEGIN
 UPDATE inbox_state SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_attachments_insert AFTER INSERT ON inbox_attachments BEGIN
 UPDATE inbox_state SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_attachments_update AFTER UPDATE ON inbox_attachments BEGIN
 UPDATE inbox_state SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_attachments_delete AFTER DELETE ON inbox_attachments BEGIN
 UPDATE inbox_state SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_mailboxes_insert AFTER INSERT ON inbox_mailboxes BEGIN
 UPDATE inbox_state SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_mailboxes_update AFTER UPDATE ON inbox_mailboxes BEGIN
 UPDATE inbox_state SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS inbox_mailboxes_delete AFTER DELETE ON inbox_mailboxes BEGIN
 UPDATE inbox_state SET version=version+1;
END;
