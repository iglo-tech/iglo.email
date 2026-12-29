import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { runMigrations, productionMigrations } from "@/db/migrations";
import { InboxStore } from "@/inbox/store";
import { parserArgument, runParser } from "@/inbox/parser";
import { createDelivery } from "@/inbox/deliver";
import { parseMime } from "@/inbox/mime";
import { listQuery } from "@/inbox/search";
import type { ThreadQuery } from "@/inbox/types";

function sample(parts: number) {
  const size = 40 * 1024 * 1024;
  const header =
    "From: Sender <sender@example.org>\r\nMessage-ID: <" +
    parts +
    "@example.org>\r\nSubject: Large\r\nContent-Type: ";
  if (!parts) {
    const start = header + "text/html; charset=utf-8\r\n\r\n";
    return Buffer.from(
      start +
        "<p>Some html text mail</p>\r\n".repeat(Math.ceil(size / 24)).slice(0, size - start.length),
    );
  }
  const start = header + "multipart/mixed; boundary=example\r\n\r\n";
  const part =
    "--example\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename=data.bin\r\n\r\n";
  const end = "--example--\r\n";
  const lines = Math.floor(((size - start.length - end.length) / parts - part.length) / 78);
  return Buffer.from(start + (part + ("A".repeat(76) + "\r\n").repeat(lines)).repeat(parts) + end);
}
async function timed(work: () => Promise<unknown>) {
  const start = performance.now();
  let last = start,
    max = 0;
  const tick = () => {
    const t = performance.now();
    max = Math.max(max, t - last);
    last = t;
  };
  const timer = setInterval(tick, 1);
  try {
    await work();
    tick();
    return { elapsed: Math.round(last - start), max: Math.round(max) };
  } finally {
    clearInterval(timer);
  }
}
function median(fn: () => unknown, n = 11) {
  const times = Array.from({ length: n }, () => {
    const t = performance.now();
    fn();
    return performance.now() - t;
  });
  return Number(times.sort((a, b) => a - b)[Math.floor(n / 2)]!.toFixed(3));
}
if (process.argv[2] === parserArgument) {
  await runParser();
  process.exit(0);
}
const clock = createRealClock();
const root = mkdtempSync(join(tmpdir(), "inbox-bench-"));
const db = openDatabase(root);
try {
  runMigrations(db, root, clock, productionMigrations.slice(0, 41));
  function sends() {
    const insert = db.query(
      "INSERT INTO sends(uuid,source,kind,to_email) VALUES(?,'tx','transactional','test@example.org')",
    );
    const claim = db.query(
      "UPDATE sends SET status='sending',attempts=1,attempted_at=? WHERE id=?",
    );
    const finish = db.query("UPDATE sends SET status='sent',sent_at=? WHERE id=?");
    const at = clock.now().toISOString();
    for (let i = 0; i < 100; i++) {
      const id = insert.run(crypto.randomUUID()).lastInsertRowid;
      claim.run(at, id);
      finish.run(at, id);
    }
  }
  const measureSends = !process.argv.includes("--storage-only");
  if (measureSends) {
    sends();
    console.log("100 sends 41", median(sends, 7));
  }
  runMigrations(db, root, clock, productionMigrations);
  if (measureSends) {
    console.log("100 sends 42", median(sends, 7));
  }
  const store = new InboxStore(db, root, clock);
  await store.prepare();
  const mailbox = store.saveMailbox({ address: "team@example.org" }).uuid;
  const deliver = createDelivery(store);
  for (const parts of [1, 100, 0]) {
    const data = sample(parts);
    const direct = await timed(async () => {
      const mail = await parseMime(data);
      if (mail.failed || mail.attachments.length !== parts) {
        throw new Error("bad sample");
      }
    });
    const delivery = await timed(async () => {
      const result = await deliver(data, { mailbox });
      if (
        store.attachments(result.message).length !== parts ||
        store.message(result.message)?.status_detail === "Unable to parse message"
      ) {
        throw new Error("bad parser result");
      }
    });
    console.log({ parts, size: data.length, direct, delivery });
  }
  console.log(
    "100 small deliveries",
    await timed(async () => {
      for (let i = 0; i < 100; i++) {
        await deliver(
          Buffer.from("Message-ID: <small" + i + "@example.org>\r\nSubject: Test\r\n\r\nBody"),
          { mailbox },
        );
      }
    }),
  );
  db.run(`WITH RECURSIVE n(i) AS (VALUES(104) UNION ALL SELECT i+1 FROM n WHERE i<200000)
INSERT INTO inbox_threads(id,uuid,mailbox_id,subject,normalized_subject,folder,unread_count,is_starred,message_count,has_sent,last_message_at,created_at,updated_at)
SELECT i,'thread'||i,1,'Sample','sample',CASE i%4 WHEN 0 THEN 'inbox' WHEN 1 THEN 'archive' WHEN 2 THEN 'spam' ELSE 'trash' END,
i%3=0,i%9=0,i%11!=0,i%5=0,'2026-01-01T00:00:00.000Z','2026','2026' FROM n`);
  db.run(`INSERT INTO inbox_messages(id,uuid,thread_id,mailbox_id,direction,status,is_read,from_address,from_name,to_json,cc_json,bcc_json,subject,snippet,text_body,html_body,dedupe_key,message_at,created_at,updated_at)
SELECT id,uuid,id,1,CASE WHEN message_count=0 OR has_sent THEN 'outbound' ELSE 'inbound' END,CASE WHEN message_count=0 THEN 'draft' WHEN has_sent THEN 'sent' ELSE 'received' END,1,'sender@example.org','Sender','[]','[]','[]','Sample','Preview',CASE WHEN id%1000=0 THEN 'Łódź' ELSE 'Text body' END,'',uuid,last_message_at,created_at,updated_at FROM inbox_threads WHERE id>=104`);
  db.run("ANALYZE");
  const queries: Array<ThreadQuery> = [
    { view: "inbox" },
    { view: "trash" },
    { view: "archive" },
    { view: "spam" },
    { view: "sent" },
    { view: "drafts" },
    { view: "starred" },
    { q: "lodz" },
    { q: "from:sender subject:sample" },
    { q: "is:unread" },
    { q: "has:attachment" },
    { mailbox, identity: "sender@example.org" },
    { mailbox, identity: "@example.org" },
    { mailbox, identity: "@absent.example" },
  ];
  for (const query of queries) {
    for (const filter of query.mailbox ? [query] : [query, { ...query, mailbox }]) {
      const { sql, values } = listQuery(db, filter);
      const plan = db
        .query<{ detail: string }, typeof values>("EXPLAIN QUERY PLAN " + sql)
        .all(...values)
        .map((p) => p.detail);
      if (plan.some((step) => /^SCAN (t|d|inbox_messages)($| (?!USING))/.test(step))) {
        throw new Error("Unindexed inbox query: " + plan.join(" | "));
      }
      console.log(
        query.identity ?? query.q ?? query.view,
        filter.mailbox ? "box" : "all",
        median(() => store.threads(filter), 5),
        plan.join(" | "),
      );
    }
  }
  const broad = { q: "from:sender subject:sample", mailbox };
  const page = store.threads(broad);
  const next = page.next ? store.threads({ ...broad, before: page.next }) : null;
  if (!next || new Set([...page.threads, ...next.threads].map((t) => t.uuid)).size !== 100) {
    throw new Error("Broad search failed to advance");
  }
  const unread = listQuery(db, { limit: 20 }, true);
  console.log(
    "unread plan",
    db
      .query<{ detail: string }, typeof unread.values>("EXPLAIN QUERY PLAN " + unread.sql)
      .all(...unread.values)
      .map((p) => p.detail),
  );
  console.log(
    "unread",
    median(() => store.unread(20)),
  );
  if (measureSends) {
    console.log("100 sends populated", median(sends, 7));
  }
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
