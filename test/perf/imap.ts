import { imapServer, certificate } from "@/test/inbox/imap-server";
import { openDatabase } from "@/db/connection";
import { runMigrations, productionMigrations } from "@/db/migrations";
import { InboxStore } from "@/inbox/store";
import { createDelivery } from "@/inbox/deliver";
import { createRealClock } from "@/clock";
import { importImap, ImportDownloads } from "@/inbox/imap-import";
import { parserArgument, runParser } from "@/inbox/parser";
if (process.argv[2] === parserArgument) {
  await runParser();
  process.exit(0);
}
const dir = process.argv[2]!;
if (!process.argv[3]) {
  certificate(dir);
  process.exit(0);
}
const server = await imapServer(dir, {
  INBOX: {
    flag: "",
    count: Number(process.argv[3]),
    message: (i) =>
      Buffer.from(
        "Message-ID: <" +
          i +
          "@example.com>\r\nFrom: a@example.com\r\nSubject: Letter " +
          i +
          "\r\n\r\nHello",
      ),
  },
});
const db = openDatabase(dir),
  clock = createRealClock();
runMigrations(db, dir, clock, productionMigrations);
const store = new InboxStore(db, dir, clock);
await store.prepare();
const mailbox = store.saveMailbox({ address: "team@example.com" }).uuid;
let parser = 0,
  delivery = 0,
  progress = 0;
const deliver = createDelivery(store, (raw) => {
  const before = performance.now();
  const child = Bun.spawn([process.execPath, parserArgument], {
    stdin: raw,
    stdout: "pipe",
    stderr: "ignore",
    env: { PATH: "" },
  });
  void child.exited.then(() => {
    parser += performance.now() - before;
  });
  return child;
});
const start = performance.now();
let then = start,
  max = 0;
const timer = setInterval(() => {
  const now = performance.now();
  max = Math.max(max, now - then);
  then = now;
}, 5);
db.run(
  "INSERT INTO inbox_import_jobs(uuid,mailbox_id,status,host,username,created_at,updated_at) VALUES('test',1,'running','localhost','test','','')",
);
const result = await importImap(
  { mailbox, host: "127.0.0.1", port: server.port, username: "test", password: "fixture-secret" },
  {
    db,
    clock,
    signal: new AbortController().signal,
    downloads: new ImportDownloads(),
    blockPrivate: () => false,
    async deliver(raw, meta) {
      const before = performance.now();
      try {
        return await deliver(raw, meta);
      } finally {
        delivery += performance.now() - before;
      }
    },
    save: (p) => {
      const before = performance.now();
      db.run("UPDATE inbox_import_jobs SET folders_json=?,imported=?,updated_at=?", [
        JSON.stringify(p.folders),
        p.imported,
        clock.now().toISOString(),
      ]);
      progress += performance.now() - before;
      if (p.imported % 500 === 0) {
        console.log(p.imported, performance.now() - start, max, process.resourceUsage().maxRSS);
      }
    },
  },
);
console.log(
  result,
  server.state.connections,
  server.state.examined,
  server.state.fetched.length,
  performance.now() - start,
  max,
  process.resourceUsage().maxRSS,
);
console.log({
  parser,
  storage: delivery - parser,
  progress,
  other: performance.now() - start - delivery - progress,
});
clearInterval(timer);
server.close();
db.close();
