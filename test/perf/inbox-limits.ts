import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { productionMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import { parserArgument } from "@/inbox/parser";
import { InboxStore } from "@/inbox/store";

const executable = process.argv[2];
const size = Number(process.argv[3]);
if (!executable || ![10, 20, 39].includes(size)) {
  throw new Error("Expected production executable and text size in MiB");
}
const clock = createRealClock();
const root = mkdtempSync(join(tmpdir(), "inbox-limit-"));
const db = openDatabase(root);
try {
  runMigrations(db, root, clock, productionMigrations);
  const store = new InboxStore(db, root, clock);
  await store.prepare();
  const mailbox = store.saveMailbox({ address: "team@example.org" }).uuid;
  const deliver = createDelivery(store, [executable, parserArgument]);
  const data = Buffer.concat([
    Buffer.from(
      "From: Ana <ana@example.org>\r\nSubject: Large\r\nMessage-ID: <limit@example.org>\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\n",
    ),
    Buffer.alloc(size * 1024 * 1024, 60),
    Buffer.from("\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>x</p>\r\n--b--\r\n"),
  ]);
  const start = performance.now();
  let last = start,
    gap = 0;
  const tick = () => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
  };
  const timer = setInterval(tick, 1);
  const { message } = await deliver(data, { mailbox });
  clearInterval(timer);
  tick();
  const stored = store.message(message);
  const raw = await new Response(store.raw(message)).bytes();
  if (
    !data.equals(raw) ||
    stored?.subject !== "Large" ||
    stored.from.address !== "ana@example.org" ||
    store.body(message).rfc_message_id !== "limit@example.org"
  ) {
    throw new Error("Lost message data");
  }
  const next = await deliver(Buffer.from("Subject: Next\r\n\r\nTest"), { mailbox });
  if (store.message(next.message)?.snippet !== "Test") {
    throw new Error("Intake did not resume");
  }
  const group = join("/sys/fs/cgroup", readFileSync("/proc/self/cgroup", "utf-8").trim().slice(3));
  const memory = (name: string) => Number(readFileSync(join(group, "memory." + name), "utf-8"));
  console.log({
    size,
    elapsed: Math.round(last - start),
    gap: Math.round(gap),
    peak: memory("peak"),
    limit: memory("max"),
    swap: memory("swap.max"),
    fallback: !!stored.status_detail,
  });
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
