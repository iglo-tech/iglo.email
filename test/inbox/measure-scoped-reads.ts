// bun test/inbox/measure-scoped-reads.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import { writeTransaction } from "@/db/transaction";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import { domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";

const dir = mkdtempSync(join(tmpdir(), "measure-scoped-inbox-"));
const db = openDatabase(dir, "instance.db");
const clock = createRealClock();
try {
  runMigrations(db, dir, clock, instanceMigrations);
  createRegistry(db, clock).add({ slug: "sample", name: "Sample", hostname: "sample.test" });
  const { projects, revision } = domainSnapshot(db);
  const { id } = must(projects[0], "sample project");
  updateDomains(db, revision, [{ domain: "sample.test", project_id: id }]);
  const legacy = new InboxStore(db, dir, clock);
  legacy.saveMailbox({ address: "team@sample.test" });
  db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO inbox_threads(id,uuid,mailbox_id,subject,normalized_subject,folder,message_count,unread_count,last_message_at,created_at,updated_at)
    SELECT i,'thread'||i,1,'Sample','sample','inbox',1,1,'2026-01-01T00:00:00.000Z','2026','2026' FROM n;
    INSERT INTO inbox_messages(uuid,thread_id,mailbox_id,direction,status,is_read,from_address,from_name,to_json,cc_json,bcc_json,subject,snippet,text_body,html_body,dedupe_key,message_at,created_at,updated_at)
    SELECT uuid,id,mailbox_id,'inbound','received',0,'ana@example.org','Ana','[]','[]','[]',subject,'','item'||id,'','key'||id,last_message_at,created_at,updated_at FROM inbox_threads;
    INSERT INTO inbox_matches SELECT id,'sample.test','team@sample.test' FROM inbox_messages;
    UPDATE inbox_message_state SET evidence='complete';`);
  const owner = new ScopedInboxReads(db, { kind: "owner" });
  const project = new ScopedInboxReads(db, { kind: "project", id });
  for (const [name, reader] of [
    ["legacy", legacy],
    ["owner", owner],
    ["project", project],
  ] as const) {
    for (const q of ["", "sample", "item5000"]) {
      const samples = [];
      for (let i = 0; i < 22; i++) {
        const start = performance.now();
        const page = reader.threads({ q });
        const ms = performance.now() - start;
        if (page.threads.length !== (q === "item5000" ? 1 : 50)) {
          throw new Error("Unexpected result count");
        }
        if (i > 0) {
          samples.push(ms);
        }
      }
      console.log(name, q || "inbox", samples.sort((a, b) => a - b)[10]?.toFixed(3));
    }
  }
  const scoped = new ScopedInboxWrites(
    legacy,
    { kind: "owner" },
    () => {},
    () => true,
  );
  const uuids = Array.from({ length: 50 }, (_, i) => "thread" + (i + 1));
  for (const [name, writer] of [
    ["legacy", legacy],
    ["owner", scoped],
  ] as const) {
    const samples = [];
    for (let i = 0; i < 22; i++) {
      const guard = { revision: owner.revision(), version: owner.version() };
      const start = performance.now();
      writer.patch({ uuids, starred: i % 2 === 0 }, guard);
      if (i) {
        samples.push(performance.now() - start);
      }
    }
    console.log(name, "star 50", samples.sort((a, b) => a - b)[10]?.toFixed(3));
  }
  db.run(`UPDATE inbox_threads SET folder='trash',trashed_at='2025' WHERE id<=1100;
    UPDATE inbox_message_state SET folder='trash',trashed_at='2025' WHERE message_id<=1100;`);
  for (const [name, writer] of [
    ["legacy", legacy],
    ["owner", scoped],
  ] as const) {
    const samples = [];
    for (let i = 0; i < 22; i++) {
      const start = performance.now();
      const claims = writeTransaction(db, () => writer.claimExpired(clock.now(), 25));
      if (claims.length !== 25) {
        throw new Error("Missing claims");
      }
      if (i) {
        samples.push(performance.now() - start);
      }
    }
    console.log(name, "expire 25", samples.sort((a, b) => a - b)[10]?.toFixed(3));
  }
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
