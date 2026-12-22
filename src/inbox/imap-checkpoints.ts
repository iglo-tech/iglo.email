import type { Database } from "bun:sqlite";
import { writeTransaction } from "@/db/transaction";
import type { ImapImportInput } from "@/inbox/types";
import { must } from "@/invariant";

export function checkpoints(
  db: Database,
  input: ImapImportInput,
  path: string,
  validity: bigint,
  uidNext: number | undefined,
) {
  const source = sourceKey(input, path);
  const key = [input.mailbox, source, String(validity)] as const;
  const folder = writeTransaction(db, () => {
    db.run(
      "DELETE FROM inbox_imap_folders WHERE mailbox_id=(SELECT id FROM inbox_mailboxes WHERE uuid=?) AND source=? AND (validity<>? OR high_uid>=?)",
      [...key, uidNext ?? null],
    );
    return must(
      db
        .query<{ id: bigint; high_uid: bigint }, [string, string, string]>(
          "INSERT INTO inbox_imap_folders(mailbox_id,source,validity) VALUES((SELECT id FROM inbox_mailboxes WHERE uuid=?),?,?) ON CONFLICT(mailbox_id,source) DO UPDATE SET validity=excluded.validity RETURNING id,high_uid",
        )
        .get(...key),
      "IMAP checkpoint",
    );
  });
  const pending = new Map<number, boolean>();
  let high = Number(folder.high_uid);
  const retry = db.query("SELECT 1 FROM inbox_imap_retry WHERE folder_id=? AND uid=?");
  const insert = db.query("INSERT OR REPLACE INTO inbox_imap_retry(folder_id,uid) VALUES(?,?)");
  const remove = db.query("DELETE FROM inbox_imap_retry WHERE folder_id=? AND uid=?");
  function flush() {
    if (!pending.size) {
      return;
    }
    writeTransaction(db, () => {
      for (const [uid, settled] of pending) {
        if (!settled) {
          insert.run(folder.id, uid);
        } else if (uid <= high) {
          remove.run(folder.id, uid);
        }
      }
      high = Math.max(high, ...pending.keys());
      db.run("UPDATE inbox_imap_folders SET high_uid=? WHERE id=?", [high, folder.id]);
    });
    pending.clear();
  }
  return {
    id: folder.id,
    initialHigh: high,
    hasRetries: !!db
      .query("SELECT 1 FROM inbox_imap_retry WHERE folder_id=? LIMIT 1")
      .get(folder.id),
    known(uid: number) {
      return uid <= high && !retry.get(folder.id, uid);
    },
    record(uid: number, settled: boolean) {
      pending.set(uid, settled);
      if (pending.size >= 256) {
        flush();
      }
    },
    flush,
  };
}

function sourceKey(input: ImapImportInput, path: string) {
  return Bun.SHA256.hash(
    JSON.stringify([input.host.toLowerCase(), input.port ?? 993, input.username, path]),
    "hex",
  );
}

// UID zero represents a folder we could not open or enumerate. Only the retry
// order survives a restart. Sequence numbers belong to this scan alone.
export function retryPlan(db: Database, input: ImapImportInput) {
  db.run(
    "CREATE TEMP TABLE IF NOT EXISTS imap_scan(position INTEGER PRIMARY KEY,folder INTEGER,uid INTEGER,seq INTEGER)",
  );
  db.run("DELETE FROM imap_scan");
  const add = db.query(
    "INSERT OR REPLACE INTO imap_scan SELECT position,?,uid,? FROM inbox_imap_retry WHERE folder_id=? AND uid=?",
  );
  const find = db.query<{ id: bigint }, [string, string]>(
    "SELECT id FROM inbox_imap_folders WHERE mailbox_id=(SELECT id FROM inbox_mailboxes WHERE uuid=?) AND source=?",
  );
  const first = db.query<{ folder: bigint; uid: bigint; seq: bigint }, []>(
    "SELECT folder,uid,seq FROM imap_scan ORDER BY position LIMIT 1",
  );
  const done = db.query(
    "DELETE FROM imap_scan WHERE position=(SELECT min(position) FROM imap_scan)",
  );
  const discard = db.query("DELETE FROM imap_scan WHERE folder=?");
  return {
    deferFolder(index: number, path: string) {
      const folder = find.get(input.mailbox, sourceKey(input, path));
      return !!folder && Number(add.run(index, 0, folder.id, 0).changes) > 0;
    },
    defer(index: number, id: bigint, uid: number, seq: number) {
      add.run(index, seq, id, uid);
    },
    first() {
      const row = first.get();
      return (
        row && {
          index: Number(row.folder),
          uid: Number(row.uid),
          seq: Number(row.seq),
          row: undefined,
        }
      );
    },
    done() {
      done.run();
    },
    failed(index: number, path: string) {
      discard.run(index);
      const source = sourceKey(input, path);
      writeTransaction(db, () => {
        db.run(
          "INSERT OR IGNORE INTO inbox_imap_folders(mailbox_id,source,validity) VALUES((SELECT id FROM inbox_mailboxes WHERE uuid=?),?,'')",
          [input.mailbox, source],
        );
        db.run("INSERT OR REPLACE INTO inbox_imap_retry(folder_id,uid) VALUES(?,0)", [
          must(find.get(input.mailbox, source), "folder").id,
        ]);
      });
    },
    opened(id: bigint) {
      db.run("DELETE FROM inbox_imap_retry WHERE folder_id=? AND uid=0", [id]);
    },
  };
}
