// The message document of a real instance, for test/e2e/specs/inbox-document.e2e.js: an instance in
// this process that takes the messages of each line it reads (a JSON array of their HTML or text).
// It answers a line with their uuids, after a first line with its address and session.
//
//   bun test/inbox/document-server.ts
import { createInterface } from "node:readline";
import { createRealClock } from "@/clock";
import type { Mailbox } from "@/inbox/types";
import { mail, TEAM } from "@/test/inbox/mail";
import { openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
import { asBody } from "@/test/read-body";

const f = await openLifecycle(createRealClock());
await f.call("PUT", "/api/instance/settings/inbox.enabled", true);
const made = await f.call("POST", "/api/instance/inbox/projects/main/mailboxes", {
  address: TEAM,
});
const { data } = asBody<{ data: Mailbox }>(await made.json());
const inbox = f.instance.inboxes()[0];
if (!inbox) {
  throw new Error("No inbox");
}
console.log(JSON.stringify({ origin: `http://${PRIMARY}:${f.port}`, cookie: f.operator.cookie }));
for await (const line of createInterface({ input: process.stdin })) {
  const messages = asBody<Array<{ html?: string; text?: string; raw?: string }>>(JSON.parse(line));
  const stored = await Promise.all(
    messages.map((message) => {
      const id = `${crypto.randomUUID()}@example.net`;
      const raw = Buffer.from(message.raw ?? mail({ id, ...message }));
      return inbox.deliver(raw, { mailbox: data.uuid });
    }),
  );
  console.log(JSON.stringify(stored.map((item) => item.message)));
}
await f.close();
