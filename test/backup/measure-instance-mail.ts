import { join } from "node:path";
import { mkdtempSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { createBackup, inspectBackup } from "@/backup/snapshot";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { createRealClock } from "@/clock";
import { InboxStore } from "@/inbox/store";
import { createDelivery } from "@/inbox/deliver";
const base = mkdtempSync(join(tmpdir(), "measure-mail-"));
const clock = createRealClock(),
  dataDir = join(base, "live"),
  supportedVersion = productionMigrations.length;
const db = openDatabase(dataDir, "instance.db");
try {
  runMigrations(db, dataDir, clock, instanceMigrations);
  db.run("INSERT INTO inbox_generation VALUES(1,'measurement')");
  const store = new InboxStore(db, dataDir, clock);
  await store.prepare();
  const mailbox = store.saveMailbox({ address: "test@example.org" }).uuid;
  const deliver = createDelivery(store);
  for (let i = 0; i < 32; i++) {
    await deliver(
      Buffer.from(
        `From: a@example.org\r\nSubject: ${i}\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=a.txt\r\n\r\n${"a".repeat(65_536)}\r\n--b--`,
      ),
      { mailbox },
    );
  }
  for (let i = 0; i < 4; i++) {
    const output = join(base, String(i)),
      start = performance.now();
    createBackup({ dataDir, output, clock, supportedVersion, warn() {} });
    const copied = performance.now();
    const result = inspectBackup(output, clock, supportedVersion);
    const verified = performance.now();
    console.log(
      Math.round(copied - start),
      Math.round(verified - copied),
      result[0]?.inspection.mailFiles,
      readdirSync(output, { recursive: true, encoding: "utf-8" }).reduce((n, f) => {
        const s = statSync(join(output, f));
        return n + (s.isFile() ? s.size : 0);
      }, 0),
    );
  }
} finally {
  db.close();
  rmSync(base, { recursive: true, force: true });
}
