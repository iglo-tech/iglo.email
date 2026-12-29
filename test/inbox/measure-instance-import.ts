import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createErrorLogger } from "@/app";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import { ImportDownloads } from "@/inbox/imap-import";
import { createInboxImport } from "@/inbox/import-routes";
import { createInstanceImport } from "@/inbox/instance-import";
import { InboxStore } from "@/inbox/store";

const noop = () => {};
const items = Array.from({ length: 20 }, (_, i) =>
  Buffer.from(
    `From: Ana <ana@away.test>\r\nTo: team@local.test\r\nSubject: Sample ${i}\r\nMessage-ID: <${i}@away.test>\r\n\r\nHello ${i}`,
  ),
);
async function measure(instance: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "import-perf-"));
  const clock = createRealClock();
  const db = openDatabase(dir, instance ? "instance.db" : "project.db");
  function size() {
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    return statSync(db.filename).size;
  }
  try {
    runMigrations(db, dir, clock, instance ? instanceMigrations : productionMigrations);
    const store = new InboxStore(db, dir, clock);
    await store.prepare();
    const mailbox = store.saveMailbox({ address: "team@local.test" }).uuid;
    const options = {
      app: { db, clock, logger: createErrorLogger() },
      store,
      downloads: new ImportDownloads(),
      deliver: createDelivery(store),
      settings: { read: () => ({}), subscribe: () => noop },
      assertWritable: noop,
    };
    const importer = instance
      ? createInstanceImport(options).forGrant({ scope: { kind: "owner" }, revalidate: noop })
      : createInboxImport(options);
    const initial = size();
    const times = Array<number>();
    for (const duplicate of [false, true]) {
      const start = performance.now();
      for (const bytes of items) {
        const result = await importer.eml(
          bytes,
          { mailbox, direction: "inbound", folder: "archive", read: true, starred: false },
          noop,
        );
        if (result.duplicate !== duplicate) {
          throw new Error("Unexpected import outcome");
        }
      }
      times.push(Math.round((performance.now() - start) * 100) / 100);
    }
    console.log({ instance, times, growth: size() - initial });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
for (const instance of [false, true, true, false, false, true]) {
  await measure(instance);
}
