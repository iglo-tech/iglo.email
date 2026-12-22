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
  const source = Bun.SHA256.hash(
    JSON.stringify([input.host.toLowerCase(), input.port ?? 993, input.username, path]),
    "hex",
  );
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
  const insert = db.query("INSERT OR IGNORE INTO inbox_imap_retry VALUES(?,?)");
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
