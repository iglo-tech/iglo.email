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
  saveProgress: () => void,
  check?: () => void,
) {
  const source = sourceKey(input, path);
  const key = [input.mailbox, source, String(validity)] as const;
  const folder = writeTransaction(db, () => {
    check?.();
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
  const pending = new Map<number, string>();
  let high = Number(folder.high_uid);

  const insert = db.query(
    "INSERT OR REPLACE INTO inbox_imap_retry(folder_id,uid,skipped) VALUES(?,?,?)",
  );
  const remove = db.query("DELETE FROM inbox_imap_retry WHERE folder_id=? AND uid=?");
  function flush() {
    if (!pending.size) {
      return false;
    }
    writeTransaction(db, () => {
      check?.();
      for (const [uid, outcome] of pending) {
        if (outcome !== "imported" && outcome !== "duplicates" && outcome !== "Gone at source") {
          insert.run(folder.id, uid, Number(outcome === "skipped"));
        } else if (uid <= high) {
          remove.run(folder.id, uid);
        }
      }
      high = Math.max(high, ...pending.keys());
      db.run("UPDATE inbox_imap_folders SET high_uid=? WHERE id=?", [high, folder.id]);
      saveProgress();
    });
    pending.clear();
    return true;
  }
  return {
    id: folder.id,
    initialHigh: high,
    record(uid: number, outcome: string) {
      pending.set(uid, outcome);
      if (pending.size >= 256) {
        flush();
      }
    },
    advance(uid: number) {
      flush();
      if (uid > high) {
        check?.();
        db.run("UPDATE inbox_imap_folders SET high_uid=? WHERE id=?", [uid, folder.id]);
        high = uid;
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
// order survives a restart. New exceptions wait until the next scan.
export function retryPlan(db: Database, input: ImapImportInput, check?: () => void) {
  db.run(
    "CREATE TEMP TABLE IF NOT EXISTS imap_scan(position INTEGER PRIMARY KEY,folder INTEGER,uid INTEGER,skipped INTEGER)",
  );
  db.run("CREATE INDEX IF NOT EXISTS temp.imap_order ON imap_scan(skipped,position)");
  db.run("DELETE FROM imap_scan");
  const add = db.query(
    "INSERT OR REPLACE INTO imap_scan SELECT position,?,uid,skipped FROM inbox_imap_retry WHERE folder_id=? AND uid=0",
  );
  const find = db.query<{ id: bigint }, [string, string]>(
    "SELECT id FROM inbox_imap_folders WHERE mailbox_id=(SELECT id FROM inbox_mailboxes WHERE uuid=?) AND source=?",
  );
  const first = db.query<{ folder: bigint; uid: bigint; skipped: bigint }, []>(
    "SELECT folder,uid,skipped FROM imap_scan ORDER BY skipped,position LIMIT 1",
  );
  const done = db.query(
    "DELETE FROM imap_scan WHERE position=(SELECT position FROM imap_scan ORDER BY skipped,position LIMIT 1)",
  );
  const discard = db.query("DELETE FROM imap_scan WHERE folder=?");
  return {
    deferFolder(index: number, path: string) {
      const folder = find.get(input.mailbox, sourceKey(input, path));
      return !!folder && Number(add.run(index, folder.id).changes) > 0;
    },
    defer(index: number, id: bigint) {
      return Number(
        db.run(
          "INSERT INTO imap_scan SELECT position,?,uid,skipped FROM inbox_imap_retry WHERE folder_id=? AND uid>0",
          [index, id],
        ).changes,
      );
    },
    first() {
      const row = first.get();
      return (
        row && {
          index: Number(row.folder),
          uid: Number(row.uid),
          skipped: !!row.skipped,
          row: undefined,
        }
      );
    },
    done() {
      done.run();
    },
    onlySkipped() {
      db.run("DELETE FROM imap_scan WHERE skipped=0");
      return !!first.get();
    },
    postpone(index: number, skipped: boolean) {
      db.run("DELETE FROM imap_scan WHERE folder=? AND skipped=?", [index, Number(skipped)]);
    },
    failed(index: number, path: string) {
      discard.run(index);
      const source = sourceKey(input, path);
      writeTransaction(db, () => {
        check?.();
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
      check?.();
      db.run("DELETE FROM inbox_imap_retry WHERE folder_id=? AND uid=0", [id]);
    },
  };
}
