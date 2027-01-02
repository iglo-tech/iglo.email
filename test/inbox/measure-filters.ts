// bun test/inbox/measure-filters.ts [messages]
// What the antispam stack (#397-#413) costs on a large shared mailbox: the upgrade, a delivery, and
// the actions over stored mail. It imports nothing newer than the Inbox itself, so the same file runs
// on an earlier revision, which reports what it has. Linux only, as the parser child is.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import { mail } from "@/test/inbox/mail";

const messages = Number(process.argv[2] ?? 50_000);
const before = 10; // v2.12.0's instance schema
const dir = mkdtempSync(join(tmpdir(), "measure-filters-"));
const db = openDatabase(dir, "instance.db");
const clock = createRealClock();
const mib = (bytes: number) => Math.round(bytes / 2 ** 20);

async function measure(name: string, work: () => unknown) {
  Bun.gc(true);
  const rss = process.memoryUsage.rss();
  let peak = rss;
  const start = performance.now();
  await work();
  const ms = performance.now() - start;
  peak = Math.max(peak, process.memoryUsage.rss());
  console.log(`${name}: ${ms.toFixed(0)} ms, RSS ${mib(rss)} -> ${mib(peak)} MiB`);
}

try {
  runMigrations(db, dir, clock, instanceMigrations.slice(0, before));
  const body = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(70);
  db.run(
    `INSERT INTO inbox_mailboxes(id,uuid,address,display_name,signature_html,is_default,created_at,updated_at)
     VALUES(1,'box','team@example.com','Team','',1,'2026','2026')`,
  );
  db.run(
    `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${messages})
     INSERT INTO inbox_threads(id,uuid,mailbox_id,subject,normalized_subject,folder,message_count,last_message_at,created_at,updated_at)
     SELECT i,'thread'||i,1,'Sample '||i,'sample '||i,CASE i%3 WHEN 0 THEN 'archive' ELSE 'inbox' END,1,'2026-01-01T00:00:00.000Z','2026','2026' FROM n`,
  );
  db.run(
    `INSERT INTO inbox_messages(uuid,thread_id,mailbox_id,direction,status,is_read,from_address,from_name,to_json,cc_json,bcc_json,subject,snippet,text_body,html_body,dedupe_key,auth_json,message_at,created_at,updated_at)
     SELECT uuid,id,1,CASE id%4 WHEN 0 THEN 'outbound' ELSE 'inbound' END,CASE id%4 WHEN 0 THEN 'sent' ELSE 'received' END,1,
     CASE id%4 WHEN 0 THEN 'team@example.com' ELSE 'person'||(id%9000)||'@host'||(id%700)||'.example' END,'Person',
     json_array(json_object('name','Person','address','person'||(id%9000)||'@host'||(id%700)||'.example')),'[]','[]',
     subject,'',?||id,'','key'||id,'{"spf":"PASS","dkim":"PASS"}',last_message_at,created_at,updated_at FROM inbox_threads`,
    [body],
  );
  db.run(
    `INSERT INTO inbox_contacts(mailbox_id,address,name,last_at)
     SELECT DISTINCT 1,'person'||(id%9000)||'@host'||(id%700)||'.example','Person','2026-01-01' FROM inbox_threads WHERE id%2=1`,
  );
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  console.log(
    `${messages} messages, ${Bun.version}, ${mib(Bun.file(join(dir, "instance.db")).size)} MiB`,
  );

  await measure(`upgrade from schema ${before} to ${instanceMigrations.length}`, () =>
    runMigrations(db, dir, clock, instanceMigrations),
  );

  const store = new InboxStore(db, dir, clock);
  await store.prepare();
  const deliver = createDelivery(store);
  const samples: Array<number> = [];
  for (let i = 0; i < 300; i++) {
    const raw = Buffer.from(
      mail({
        id: `new-${i}@example.net`,
        from: `N <n${i}@new.example>`,
        subject: `New ${i}`,
        text: body,
      }),
    );
    const start = performance.now();
    await deliver(raw, { mailbox: "box", verdicts: { spf: "PASS", dkim: "PASS" } });
    samples.push(performance.now() - start);
  }
  const unread = db
    .query<{ n: bigint }, []>(
      "SELECT count(*) n FROM inbox_messages WHERE status_detail='Unable to parse message'",
    )
    .get();
  if (Number(unread?.n)) {
    throw new Error("The parser child does not run here: measure deliveries on Linux");
  }
  samples.sort((a, b) => a - b);
  console.log(
    `delivery of 300: median ${must(samples[150], "p50").toFixed(2)} ms, p95 ${must(samples[285], "p95").toFixed(2)} ms`,
  );

  const writes = new ScopedInboxWrites(
    store,
    { kind: "owner" },
    () => {},
    () => true,
  );
  if ("retroPreview" in writes) {
    await measure("sweep preview, every rule, no samples", () =>
      writes.retroPreview(undefined, undefined),
    );
    db.run(
      `INSERT INTO inbox_spam_samples(address,domain,subject,body_hash,created_at)
       SELECT 'x@host'||value||'.example','host'||value||'.example','other','','2026' FROM json_each(?)`,
      [JSON.stringify(Array.from({ length: 50 }, (_, i) => i))],
    );
    await measure("sweep preview, every rule, 50 sampled domains of 700", () =>
      writes.retroPreview(undefined, undefined),
    );
    await measure("count mail of one domain", () =>
      writes.countSpamFromSender("domain", "host7.example", undefined),
    );
    await measure("report mail of one domain as spam", async () => {
      const result = await writes.spamFromSender("domain", "host7.example", undefined);
      console.log(`  ${JSON.stringify(result)}`);
    });
  }
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
