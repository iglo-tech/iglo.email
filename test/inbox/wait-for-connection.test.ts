// B193b requirement 7 (D216): all four 1:1 local/setup failure outcomes carry their own exact
// message in the conversation, and none of them goes out later.
import { Readable } from "node:stream";
import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { createInboxSend } from "@/inbox/send";
import { InboxStore } from "@/inbox/store";
import { createByteGate } from "@/tx/gate";
import { createApp, createErrorLogger } from "@/app";
import { createTranslation } from "@/i18n/i18n";
import { openDatabase } from "@/db/connection";
import { productionMigrations, runMigrations } from "@/db/migrations";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { must } from "@/invariant";
import { ANA, slowServer, STUCK, until } from "@/test/inbox/slow-fixture";
import { TestClock } from "@/test/server/fixture";
import { TEAM } from "@/test/inbox/mail";
import { asBody } from "@/test/read-body";

const slow = slowServer(15_000);
const TOO_SLOW = "The mail server was too slow to take this message. It wasn't sent.";
const UNREACHED = "The mail server could not be reached.";

/** Returns an unused loopback port that immediately refuses TCP connections (ECONNREFUSED). */
async function closedPort() {
  const probe = createServer();
  await new Promise<void>((resolve) => {
    probe.listen(0, "127.0.0.1", resolve);
  });
  const port = asBody<{ port: number }>(probe.address()).port;
  await new Promise<void>((resolve) => {
    probe.close(() => resolve());
  });
  return port;
}

test("1:1 mail that only waited says the server was too slow and never goes out later", async () => {
  const { f, send } = await slow({ max_conns: 1 });
  try {
    f.endpoint.hold = (to) => to.includes(STUCK);
    await send(STUCK);
    await until(() => f.sink.heldOpen() === 1);
    const { answer, stored } = await send(ANA);
    f.clock.advance(60_000);
    const { data } = await answer;
    expect(data).toMatchObject({ status: "failed", status_detail: TOO_SLOW });
    expect((await stored()).status_detail).toBe(TOO_SLOW);

    f.endpoint.hold = () => false;
    f.sink.release();
    for (let i = 0; i < 10; i++) {
      f.clock.advance(60_000);
      const probe = await send(`ok${i}@example.net`);
      expect((await probe.answer).data.status).toBe("sent");
    }
    expect(f.sink.messages.filter((m) => m.to.includes(ANA))).toEqual([]);
  } finally {
    await f.close();
  }
});

test("1:1 mail whose connection failed says the server could not be reached and never goes out later", async () => {
  const dead = await closedPort();
  const { f, send } = await slow({ max_conns: 1, host: "127.0.0.1", port: dead });
  try {
    const { answer, stored } = await send(ANA);
    const { data } = await answer;
    expect(data).toMatchObject({ status: "failed", status_detail: UNREACHED });
    expect((await stored()).status_detail).toBe(UNREACHED);

    // Point SMTP back to the live sink and advance 10 minutes: the failed message never sends later.
    await f.settings({
      smtp: [
        {
          host: "127.0.0.1",
          port: f.sink.port,
          enabled: true,
          max_conns: 1,
          auth_protocol: "none",
          tls_type: "none",
        },
      ],
    });
    f.clock.advance(600_000);
    expect(f.sink.messages.filter((m) => m.to.includes(ANA))).toEqual([]);
  } finally {
    await f.close();
  }
});

test("1:1 mail that wasn't permitted while waiting uses neither text and never goes out later", async () => {
  // Case A: restore hold placed while the 1:1 message waits in the pool for a connection.
  const { f, send } = await slow({ max_conns: 1 });
  try {
    f.endpoint.hold = (to) => to.includes(STUCK);
    await send(STUCK);
    await until(() => f.sink.heldOpen() === 1);
    const { answer, stored } = await send(ANA);

    // Place restore hold while ANA is queued in the pool, then free conn 1 so admit() checks permission.
    f.hold("main");
    f.endpoint.hold = () => false;
    f.sink.release();
    const { data } = await answer;
    expect(data.status).toBe("failed");
    expect(data.status_detail).toBe("Sending is on hold.");
    expect(data.status_detail).not.toBe(TOO_SLOW);
    expect(data.status_detail).not.toBe(UNREACHED);
    expect((await stored()).status_detail).toBe("Sending is on hold.");

    f.clock.advance(600_000);
    expect(f.sink.messages.filter((m) => m.to.includes(ANA))).toEqual([]);
  } finally {
    await f.close();
  }

  // Case B: inbox turned off while the 1:1 message waits in the pool for a connection.
  const second = await slow({ max_conns: 1 });
  try {
    second.f.endpoint.hold = (to) => to.includes(STUCK);
    await second.send(STUCK);
    await until(() => second.f.sink.heldOpen() === 1);
    const { answer } = await second.send(ANA);

    await second.f.settings({ "inbox.enabled": false });
    second.f.endpoint.hold = () => false;
    second.f.sink.release();
    const { data } = await answer;
    expect(data.status).toBe("failed");
    expect(data.status_detail).toBe("The inbox was turned off before this went out.");
    expect(data.status_detail).not.toBe(TOO_SLOW);
    expect(data.status_detail).not.toBe(UNREACHED);
    expect(second.f.sink.messages.filter((m) => m.to.includes(ANA))).toEqual([]);
  } finally {
    await second.f.close();
  }
});

test("1:1 mail that couldn't be built uses neither text in the conversation and never goes out later", async () => {
  // Exercise the `createInboxSend` boundary directly when `send` settles with `stage: "local"`
  // (message couldn't be built) so the stored conversation row has its own accurate text.
  const dir = mkdtempSync(join(tmpdir(), "iglo-b193b-inbox-build-"));
  const clock = new TestClock();
  const db = openDatabase(dir);
  try {
    runMigrations(db, dir, clock, productionMigrations);
    const app = createApp({
      db,
      clock,
      i18n: createTranslation(),
      logger: createErrorLogger(),
      bootstrap: {
        dataDir: dir,
        rootUrl: "http://example.test",
        port: 0,
        host: "127.0.0.1",
        initialAdmin: { user: undefined, password: undefined },
      },
    });
    const store = new InboxStore(db, dir, clock, () => false);
    await store.prepare();
    const mailbox = store.saveMailbox({
      address: TEAM,
      display_name: "Team",
      aliases: [],
    });
    const draft = await store.createDraft({
      mailbox: mailbox.uuid,
      from: TEAM,
      to: [{ name: "", address: ANA }],
      cc: [],
      bcc: [],
      subject: "Broken",
      html: "<p>Broken</p>",
    });
    let sendCalls = 0;
    const send = createInboxSend({
      app,
      store,
      policy: { skipReason: () => null },
      attachments: createByteGate({ clock, maxBytes: 1024 * 1024, maxHolders: 4, waitMs: 1000 }),
      renderer: { plain: async () => "Broken" },
      stillOn: () => {},
      sender: {
        compose: () => ({
          messageId: "<broken@example.test>",
          signed: false,
          raw: () => Readable.from([Buffer.from("From: team@example.com\r\n\r\nBroken\r\n")]),
          send: () => {
            sendCalls++;
            return {
              messageId: "<broken@example.test>",
              result: Promise.resolve({
                messageId: "<broken@example.test>",
                status: "proven-not-accepted",
                stage: "local",
                accepted: [],
                rejected: [],
              }),
            };
          },
        }),
      },
    });
    const settled = await send(draft.uuid, async () => ({
      revision: draft.revision,
      attachments: [],
    }));
    expect(settled.status).toBe("failed");
    expect(settled.status_detail).toBe("This message cannot be built from what it contains.");
    expect(settled.status_detail).not.toBe(TOO_SLOW);
    expect(settled.status_detail).not.toBe(UNREACHED);
    const thread = must(store.thread(draft.thread_uuid), "thread");
    expect(thread.messages[0]).toMatchObject({
      status: "failed",
      status_detail: "This message cannot be built from what it contains.",
    });
    clock.advance(600_000);
    expect(sendCalls).toBe(1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
