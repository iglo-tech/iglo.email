// The inbox app on the real server, for its browser tests (test/e2e/specs/inbox-real.e2e.js): the
// instance of test/inbox/wired.ts, whose mail goes to a sink in this process.
//
//   bun test/inbox/real-server.ts     prints its origin and the address of its controls
//
// POST <controls>/<action> does what comes from outside the app: see `controls`.
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { must } from "@/invariant";
import { certificate, imapServer } from "@/test/inbox/imap-server";
import { mail } from "@/test/inbox/mail";
import { read, wired } from "@/test/inbox/wired";
import type { DeliveryMeta } from "@/inbox/deliver";
import type { Mailbox } from "@/inbox/types";
import { projectDirectory } from "@/projects/layout";
import type { Slug } from "@/test/inbox/wired";
import { asBody } from "@/test/read-body";

const f = await wired({ forBrowser: true });
const mailboxes: Record<Slug, string> = {
  main: (await f.mailbox("main", "team@example.com")).uuid,
  other: (await f.mailbox("other", "hello@example.org")).uuid,
};

const certificates = mkdtempSync(join(tmpdir(), "inbox-imap-"));
const old: Array<{ close(): unknown }> = [];

const controls: Record<string, (input: never) => unknown> = {
  /** What a browser needs to be the operator without the sign-in form. */
  session: () => f.operator.cookie,
  admin: () => f.admin,
  deliver: ({
    slug,
    raw,
    meta,
    ...fields
  }: {
    slug: Slug;
    raw?: string;
    meta?: Pick<DeliveryMeta, "deliveredTo" | "direction" | "folder">;
  } & Parameters<typeof mail>[0]) => f.deliver(slug, mailboxes[slug], raw ?? mail(fields), meta),
  /** What reached the mail server, oldest first. */
  sent: () => f.sink.messages,
  aliases: async (addresses: Array<string>) => {
    const answer = await f.app("main", "PUT", "/mailboxes/" + mailboxes.main, {
      aliases: addresses.map((address) => ({ address, display_name: "Support" })),
    });
    if (answer.status !== 200) {
      throw new Error(answer.text);
    }
  },
  /** The mail server refuses this recipient; without one it takes all. */
  refuse: ({ to }: { to?: string }) => {
    f.endpoint.reject = (address) => address === to && "550 no such user";
  },
  /** An old mail server with these folders, each with its number of messages. Answers its port. */
  imap: async (
    folders: Record<string, { flag?: string; count: number; to?: string; from?: string }>,
  ) => {
    const { cert } = certificate(certificates);
    setDefaultCACertificates([...getCACertificates("default"), cert.toString()]);
    await f.settings({ "webhooks.block_private_addresses": false });
    const server = await imapServer(
      certificates,
      Object.fromEntries(
        Object.entries(folders).map(([name, { flag = "", count, to, from }]) => [
          name,
          {
            flag,
            count,
            message: (uid: number) =>
              Buffer.from(
                mail({
                  id: `${name}-${uid}@example.net`,
                  subject: `${name} ${uid}`,
                  ...(from && { from }),
                  ...(to && { to }),
                }),
              ),
          },
        ]),
      ),
    );
    old.push(server);
    return server.port;
  },
  /** A received message as intake left it, since no S3 answers here. */
  received: ({
    id,
    state,
    error = "",
    remaining = [],
    review = [],
  }: Record<"id" | "state", string> & {
    error?: string;
    remaining?: Array<string>;
    review?: Array<string>;
  }) => {
    const db = new Database(join(f.dataDir, "instance.db"));
    db.run("PRAGMA busy_timeout = 5000");
    const now = f.clock.now().toISOString();
    const route = { sweptAt: null, envelope: remaining, remaining, review, copies: [] };
    db.run(
      `INSERT INTO inbox_intake(ses_id,bucket,object_key,recipients_json,from_address,subject,source,state,error,
next_attempt_at,received_at,created_at,updated_at) VALUES(?,'example-mail',?,?,'ana@example.net',?,'sns',?,?,?,?,?,?)`,
      [id, id, JSON.stringify(route), id, state, error, now, now, now, now],
    );
    db.close();
  },
  /** The message is gone behind the app's back, as when it is delivered meanwhile. */
  settled: ({ id }: { id: string }) => {
    const db = new Database(join(f.dataDir, "instance.db"));
    db.run("PRAGMA busy_timeout = 5000");
    db.run("UPDATE inbox_intake SET state='done' WHERE ses_id=?", [id]);
    db.close();
  },
  settings: (values: Record<string, unknown>) => f.settings(values),
  /** One connection to the mail server, which answers nothing about mail to these people. */
  stick: async ({ to, connections = 1 }: { to: Array<string>; connections?: number }) => {
    const { data } = await read<{ smtp: Array<Record<string, unknown>> }>(
      await f.call("GET", "/api/instance/settings"),
    );
    await f.settings({ smtp: [{ ...data.smtp[0], password: "", max_conns: connections }] });
    f.endpoint.hold = (people) => people.some((address) => to.includes(address));
  },
  held: () => f.sink.heldOpen(),
  release: () => f.sink.release(),
  unread: () => f.instance.inboxes().reduce((sum, inbox) => sum + inbox.unread(0).unread, 0),
  /** Sends a message past the app, as another person or a campaign does. */
  sendTo: async ({ to }: { to: string }) => {
    const [box] = (await f.app<Array<Mailbox>>("main", "GET", "/mailboxes")).data;
    const { data } = await f.draft("main", must(box, "mailbox"), {
      to: [{ name: "", address: to }],
      subject: "Someone else's",
    });
    void f.send("main", data.uuid);
  },
  /** The status of our messages with this subject. */
  statusOf: async ({ subject }: { subject: string }) => {
    const db = new Database(join(projectDirectory(f.dataDir, "main"), "iglo-email.db"), {
      readonly: true,
    });
    const rows = db
      .query<{ status: string }, [string]>(
        "SELECT status FROM inbox_messages WHERE direction='outbound' AND subject=?",
      )
      .all(subject);
    db.close();
    return rows.map(({ status }) => status);
  },
  /** Moves the server's clock on. */
  pass: ({ seconds }: { seconds: number }) => f.clock.advance(seconds * 1000),
};

const control = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const action = must(controls[new URL(request.url).pathname.slice(1)], request.url);
    return Response.json({ data: (await action(asBody<never>(await request.json()))) ?? null });
  },
});
process.once("SIGTERM", () => {
  // Closing waits for the sends in progress, and their time limits are on a clock that stands still.
  f.endpoint.hold = () => false;
  f.sink.release();
  rmSync(certificates, { recursive: true });
  void Promise.all([control.stop(true), f.close(), ...old.map((server) => server.close())]).then(
    () => process.exit(0),
  );
});
console.log(`http://127.0.0.1:${f.port} http://127.0.0.1:${control.port}`);
