CREATE TABLE IF NOT EXISTS inbox_imap_folders (
    id INTEGER PRIMARY KEY,
    mailbox_id INTEGER NOT NULL REFERENCES inbox_mailboxes(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    validity TEXT NOT NULL,
    high_uid INTEGER NOT NULL DEFAULT 0,
    UNIQUE(mailbox_id, source)
);
CREATE TABLE IF NOT EXISTS inbox_imap_retry (
    position INTEGER PRIMARY KEY,
    folder_id INTEGER NOT NULL REFERENCES inbox_imap_folders(id) ON DELETE CASCADE,
    uid INTEGER NOT NULL,
    skipped INTEGER NOT NULL DEFAULT 0,
    UNIQUE(folder_id, uid)
);
