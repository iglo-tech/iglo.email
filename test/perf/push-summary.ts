// The inbox overview with ten projects and 200,000 stored messages (docs/perf/B192-push.md):
// `bun test/perf/push-summary.ts`. The mail is invented and written straight into each project.
import { openDatabase } from "@/db/connection";
import { InboxStore } from "@/inbox/store";
import { projectDirectory } from "@/projects/layout";
import { createPushStore, enqueuePush } from "@/push/store";
import { writeTransaction } from "@/db/transaction";
import { createProject, openLifecycle } from "@/test/projects/lifecycle-fixture";
import { TestClock } from "@/test/server/fixture";

const PROJECTS = 10;
const PER_PROJECT = 20_000;
const slugs = ["main", ...Array.from({ length: PROJECTS - 1 }, (_, i) => `project-${i + 1}`)];
const clock = new TestClock();

const setup = await openLifecycle(clock);
for (const slug of slugs.slice(1)) {
  await createProject(setup, { slug, name: slug, hostname: `${slug}.example.com` });
}
await setup.close(true);

for (const slug of slugs) {
  const directory = projectDirectory(setup.dataDir, slug);
  const db = openDatabase(directory);
  new InboxStore(db, directory, clock).saveMailbox({ address: `team@${slug}.example.com` });
  writeTransaction(db, () => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
INSERT INTO inbox_threads(id,uuid,mailbox_id,subject,normalized_subject,snippet,participants_json,folder,unread_count,message_count,last_message_at,created_at,updated_at)
SELECT i,lower(hex(randomblob(16))),1,'Subject '||i,'subject '||i,'A short preview of the message',
'[{"name":"Ada","address":"ada@example.org"}]','inbox',iif(i%10=0,1,0),1,
strftime('%Y-%m-%dT%H:%M:%fZ','2025-01-01',i||' seconds'),'2025-01-01','2025-01-01' FROM n`,
      [PER_PROJECT],
    );
    db.run(
      `INSERT INTO inbox_messages(uuid,thread_id,mailbox_id,direction,status,is_read,from_address,from_name,to_json,cc_json,bcc_json,subject,snippet,text_body,html_body,dedupe_key,message_at,created_at,updated_at)
SELECT uuid,id,1,'inbound','received',unread_count=0,'ada@example.org','Ada','[]','[]','[]',subject,snippet,snippet,'',uuid,last_message_at,created_at,updated_at
FROM inbox_threads`,
    );
  });
  db.close();
}

function median(times: Array<number>) {
  return Number(times.toSorted((a, b) => a - b)[Math.floor(times.length / 2)]!.toFixed(2));
}
async function measure(label: string) {
  const f = await openLifecycle(clock, { dataDir: setup.dataDir });
  try {
    for (const path of ["/api/instance/inbox/summary", "/_/admin/instance/projects"]) {
      if (path.startsWith("/_/admin")) {
        await f.call("PUT", "/api/instance/settings/inbox.enabled", true);
      }
      const times: Array<number> = [];
      let bytes = 0;
      for (let i = 0; i < 51; i++) {
        const start = performance.now();
        const response = await f.call("GET", path);
        bytes = (await response.arrayBuffer()).byteLength;
        times.push(performance.now() - start);
        if (response.status !== 200) {
          throw new Error(`${path}: ${response.status}`);
        }
      }
      console.log(`${label} ${path}: median ${median(times)} ms, ${bytes} bytes`);
    }
  } finally {
    await f.close(true);
  }
}

const message = () => {
  const id = crypto.randomUUID();
  return {
    id,
    title: "Ada Example",
    body: "Can we move the call?",
    url: "/_/inbox/",
    tag: id,
    badge: 1,
  };
};

await measure("2,000 unread a project");
for (const slug of slugs) {
  const db = openDatabase(projectDirectory(setup.dataDir, slug));
  db.run("UPDATE inbox_threads SET unread_count=1");
  db.close();
}
await measure("all unread");

// The loop's claim with every device allowed, once a second.
const db = openDatabase(setup.dataDir, "instance.db");
const store = createPushStore(db, clock);
store.createVapidKey("measurement", "{}");
for (let i = 0; i < 20; i++) {
  store.save(
    {
      endpoint: `https://push.example.net/send/${i}`,
      keys: { p256dh: "unused", auth: "unused" },
      label: "Device",
    },
    "measurement",
    () => {},
  );
}
const lease = new Date(clock.now().getTime() + 60_000);
function claim(label: string) {
  const times: Array<number> = [];
  const statements: Array<number> = [];
  for (let i = 0; i < 101; i++) {
    const start = performance.now();
    writeTransaction(db, () => {
      const inside = performance.now();
      store.claim(clock.now(), lease, () => 2);
      statements.push(performance.now() - inside);
    });
    times.push(performance.now() - start);
    db.run("UPDATE push_outbox SET lease_until=NULL WHERE lease_until IS NOT NULL");
  }
  console.log(`${label}: median ${median(times)} ms, statements ${median(statements)} ms`);
}
claim("idle claim, 20 devices");
for (let i = 0; i < 1000; i++) {
  writeTransaction(db, () => enqueuePush(db, "main", message(), clock.now()));
}
claim("claim, 20 devices with 1,000 due each");
db.run("DROP INDEX push_due");
db.run("CREATE INDEX push_due ON push_outbox(next_attempt_at,id)");
claim("the same with the earlier index on (next_attempt_at,id)");
// Opening the instance again must not try to send to these made-up devices.
db.run("DELETE FROM push_subscriptions");
db.run("DELETE FROM push_vapid_key");
db.close();
const last = await openLifecycle(clock, { dataDir: setup.dataDir });
await last.close();
