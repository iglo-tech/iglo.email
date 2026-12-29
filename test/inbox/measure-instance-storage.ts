// bun test/inbox/measure-instance-storage.ts
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { parseMime } from "@/inbox/mime";
import { InboxStore } from "@/inbox/store";
import { messageProjectId } from "@/inbox/scope";
import { must } from "@/invariant";

async function measure(staged: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "measure-instance-inbox-"));
  const instance = openDatabase(dir, "instance.db");
  const project = openDatabase(dir);
  const clock = createRealClock();
  const db = staged ? instance : project;
  function size() {
    instance.run("PRAGMA wal_checkpoint(TRUNCATE)");
    project.run("PRAGMA wal_checkpoint(TRUNCATE)");
    return statSync(instance.filename).size + statSync(project.filename).size;
  }
  try {
    runMigrations(
      instance,
      dir,
      clock,
      instanceMigrations.slice(0, staged ? instanceMigrations.length : 8),
    );
    runMigrations(project, dir, clock, productionMigrations);
    const empty = size();
    const store = new InboxStore(db, dir, clock);
    await store.prepare();
    const mailbox = store.saveMailbox({ address: "team@local.test" }).uuid;
    let elapsed = 0,
      rawBytes = 0,
      last = "";
    for (let i = 0; i < 500; i++) {
      const bytes = Buffer.from(
        `From: Ana <ana@away.test>\r\nTo: team@local.test\r\nSubject: Sample ${i}\r\nMessage-ID: <${i}@away.test>\r\n\r\nHello ${i}`,
      );
      const mail = await parseMime(bytes);
      const digest = Bun.SHA256.hash(bytes, "hex");
      const file = await store.files.put(bytes, true);
      rawBytes += bytes.length;
      const evidence = staged
        ? {
            state: "complete" as const,
            origin: "ses",
            reason: "signed",
            source: String(i),
            digest,
            matches: [
              { recipient: "team+tag@local.test", identity: "team@local.test" },
              { recipient: "any@catch.test" },
            ],
          }
        : undefined;
      const start = performance.now();
      last = store.receive(
        mail,
        evidence ? { mailbox, evidence } : { mailbox },
        must(mail.identity, "identity"),
        "sha256:" + digest,
        [file],
        bytes.length,
      ).message;
      elapsed += performance.now() - start;
    }
    if (staged && messageProjectId(db, last) !== null) {
      throw new Error("Unmapped mail was assigned");
    }
    console.log({
      staged,
      empty,
      growth: size() - empty,
      rawBytes,
      receiveMs: Math.round(elapsed),
    });
  } finally {
    instance.close();
    project.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
for (const staged of [false, true, true, false, false, true]) {
  await measure(staged);
}
