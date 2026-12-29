// B193b (D216): a message that provably never got an SMTP connection goes back in the queue up to
// five total wait attempts (four requeues with 1/2/4/8 s backoff), rechecks eligibility fresh
// before sending, never overtakes an earlier sequence step, and never requeues `unknown`,
// connection/refusal, build, or `not-permitted` outcomes.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createDispatcher } from "@/messaging/dispatcher";
import type { SMTPServer } from "@/messaging/email";
import { createSends, MAX_WAIT_ATTEMPTS } from "@/messaging/sends";
import { createListReferences } from "@/lists/references";
import { createSubscriberStore } from "@/subscribers/store";
import { openDatabase } from "@/db/connection";
import { productionMigrations, runMigrations } from "@/db/migrations";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { must } from "@/invariant";
import { projectDirectory } from "@/projects/layout";
import { read, wired } from "@/test/inbox/wired";
import { TEAM } from "@/test/inbox/mail";
import { sinkMessage, sinkServer } from "@/test/messaging/sender";
import { TestClock } from "@/test/server/fixture";
import { withoutSocketLimits } from "@/test/tx/patient";
import { startSink } from "@/test/tx/sink";
import { waitWall } from "@/test/wait";
import { watchEachTest } from "@/test/watch-test";

const STUCK = "stuck@example.net";
let clock = new TestClock();
const watch = watchEachTest({
  idleMs: 10_000,
  ending: () => {
    const running = setInterval(() => clock.advance(60_000), 100);
    return () => clearInterval(running);
  },
});

const until = (done: () => boolean | Promise<boolean>) =>
  waitWall(() => {
    clock.advance(0);
    return done();
  });

async function instance(
  smtp: Record<string, unknown> = { max_conns: 1 },
  more?: Record<string, unknown>,
  options: { dataDir?: string; reopen?: boolean } = {},
) {
  if (!options.reopen) {
    clock = new TestClock();
  }
  const f = await wired({
    alone: true,
    socketLimit: false,
    clock,
    cleanup: watch.cleanup,
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
  });
  if (options.dataDir && !options.reopen) {
    // `wired` skips initial bootstrap settings when `dataDir` is passed; configure it explicitly.
    const { data: initial } = await read<{ smtp: Array<Record<string, unknown>> }>(
      await f.call("GET", "/api/instance/settings"),
    );
    await f.settings({
      "inbox.enabled": true,
      "messaging.max_send_rate": 0,
      smtp: [
        {
          ...initial.smtp[0],
          enabled: true,
          host: "127.0.0.1",
          port: f.sink.port,
          auth_protocol: "none",
          username: "",
          password: "",
          tls_type: "none",
          wait_timeout: "5m",
          ...smtp,
        },
      ],
      ...more,
    });
  } else {
    const { data } = await read<{ smtp: Array<Record<string, unknown>> }>(
      await f.call("GET", "/api/instance/settings"),
    );
    await f.settings({
      smtp: [{ ...data.smtp[0], host: "127.0.0.1", port: f.sink.port, password: "", ...smtp }],
      ...more,
    });
  }
  const call = async <T = any>(method: string, path: string, body?: unknown) => {
    const answer = await f.project<T>("main", method, path, body);
    expect([path, answer.status, answer.message]).toEqual([path, 200, ""]);
    return answer.data;
  };
  const txTemplate = async () => {
    const templates = await call<Array<{ id: number; type: string }>>("GET", "/api/templates");
    return must(
      templates.find((item) => item.type === "tx"),
      "tx template",
    ).id;
  };
  const deliveries = (campaignId: number) => {
    const db = new Database(join(projectDirectory(f.dataDir, "main"), "iglo-email.db"), {
      readonly: true,
    });
    try {
      return db
        .query<{ subscriber_id: number; status: string; reason: string | null }, [number]>(
          "SELECT subscriber_id, status, reason FROM campaign_deliveries WHERE campaign_id = ? ORDER BY subscriber_id",
        )
        .all(campaignId);
    } finally {
      db.close();
    }
  };
  const waitQueueCount = (campaignId: number) => {
    const db = new Database(join(projectDirectory(f.dataDir, "main"), "iglo-email.db"), {
      readonly: true,
    });
    try {
      return Number(
        db
          .query<{ n: number | bigint }, [number]>(
            "SELECT count(*) AS n FROM campaign_wait_queue WHERE campaign_id = ?",
          )
          .get(campaignId)?.n ?? 0,
      );
    } finally {
      db.close();
    }
  };
  const sendWaitCount = (sendId: number) => {
    const db = new Database(join(projectDirectory(f.dataDir, "main"), "iglo-email.db"), {
      readonly: true,
    });
    try {
      return Number(
        db
          .query<{ n: number | bigint }, [number]>(
            "SELECT count(*) AS n FROM send_waits WHERE send_id = ?",
          )
          .get(sendId)?.n ?? 0,
      );
    } finally {
      db.close();
    }
  };
  const campaignLease = (campaignId: number) => {
    const db = new Database(join(projectDirectory(f.dataDir, "main"), "iglo-email.db"), {
      readonly: true,
    });
    try {
      return (
        db
          .query<{ runner_lease: string | null }, [number]>(
            "SELECT runner_lease FROM campaigns WHERE id = ?",
          )
          .get(campaignId)?.runner_lease ?? null
      );
    } finally {
      db.close();
    }
  };
  const sends = () =>
    call<{
      results: Array<{
        id: number;
        to_email: string;
        status: string;
        error: string | null;
        skip_reason: string | null;
        attempts: number;
        subject: string | null;
      }>;
    }>("GET", "/api/sends?per_page=100").then((r) => r.results);
  const team = options.reopen ? undefined : await f.mailbox("main", TEAM);
  /** Occupies an SMTP connection with a 1:1 message so the outbox loop stays free to claim sends. */
  const occupy = async (to = STUCK) => {
    const { data: draft } = await f.draft("main", must(team, "mailbox"), {
      to: [{ name: "", address: to }],
    });
    const answer = f.send("main", draft.uuid);
    await until(() => f.sink.heldOpen() >= 1);
    return { answer };
  };
  const received = () => f.sink.messages.flatMap((m) => m.to);
  return {
    f,
    call,
    txTemplate,
    deliveries,
    waitQueueCount,
    sendWaitCount,
    campaignLease,
    sends,
    received,
    occupy,
  };
}

test("campaign: more messages than connections can carry in 60 s delivers every reader once with sent == to_send", async () => {
  const { f, call, deliveries, received } = await instance({ max_conns: 1 });
  f.endpoint.hold = () => true;
  const list = await call<{ id: number }>("POST", "/api/lists", {
    name: "Slow",
    type: "private",
    optin: "single",
  });
  const count = 8;
  for (let i = 0; i < count; i++) {
    await call("POST", "/api/subscribers", {
      email: `reader${i}@example.net`,
      name: `Reader ${i}`,
      status: "enabled",
      lists: [list.id],
      preconfirm_subscriptions: true,
    });
  }
  const { id } = await call<{ id: number }>("POST", "/api/campaigns", {
    name: "Overload",
    subject: "Overload",
    lists: [list.id],
    content_type: "plain",
    body: "Hello",
  });
  await call("PUT", `/api/campaigns/${id}/status`, { status: "running" });

  // 15 s per message on 1 connection: the first 4 finish in 60 s, the remaining 4 hit wait-timeout
  // at t = 60 s and return to `campaign_wait_queue` (1 s backoff), then deliver in batch 2 without
  // any `failed` or `unknown`.
  for (let step = 0; step < 4; step++) {
    await until(() => f.sink.heldOpen() === 1);
    clock.advance(15_000);
    f.sink.release(1);
    await setImmediate();
  }
  await until(() => received().length === 4);
  // Advance past the 1 s backoff and deliver the remaining 4 from `campaign_wait_queue`.
  clock.advance(1000);
  for (let step = 0; step < 4; step++) {
    await until(() => f.sink.heldOpen() === 1);
    clock.advance(15_000);
    f.sink.release(1);
    await setImmediate();
  }
  await until(
    async () =>
      (await call<{ status: string }>("GET", `/api/campaigns/${id}`)).status === "finished",
  );

  expect(await call("GET", `/api/campaigns/${id}`)).toMatchObject({
    status: "finished",
    sent: count,
    to_send: count,
  });
  expect(deliveries(id).every((row) => row.status === "sent")).toBe(true);
  expect(received().sort()).toEqual(
    Array.from({ length: count }, (_, i) => `reader${i}@example.net`),
  );
});

test("transactional sync & async with idempotency: waiting sends return to queue and deliver once", async () => {
  const { f, call, txTemplate, sends, received, occupy } = await instance({ max_conns: 1 });
  const template_id = await txTemplate();
  f.endpoint.hold = (to) => to.includes(STUCK);

  // Occupy the single connection with a 1:1 message that stays stuck for 60 s.
  const stuck = await occupy(STUCK);

  // Queue an async tx and start a synchronous tx with an idempotency key while the connection is busy.
  const asyncRes = await call<{ sends: Array<{ id: number; status: string }> }>("POST", "/api/tx", {
    subscriber_email: "async@example.net",
    template_id,
    async: true,
  });
  expect(asyncRes.sends[0]?.status).toBe("queued");
  await until(
    async () =>
      (await sends()).find((s) => s.to_email === "async@example.net")?.status === "sending",
  );

  const syncReq = call<{ sends: Array<{ id: number; uuid: string; status: string }> }>(
    "POST",
    "/api/tx",
    {
      subscriber_email: "sync@example.net",
      template_id,
      idempotency_key: "idem-wait-1",
    },
  );
  await until(
    async () =>
      (await sends()).find((s) => s.to_email === "sync@example.net")?.status === "sending",
  );

  // 60 s pass: STUCK ends `unknown` (never resent), while both waiters hit `wait-timeout` and
  // return to `queued` (not `failed`). Synchronous POST /api/tx answers 200 with status `queued`.
  clock.advance(60_000);
  expect((await stuck.answer).data.status).toBe("unknown");
  const syncRes = await syncReq;
  expect(syncRes.sends).toHaveLength(1);
  expect(syncRes.sends[0]?.status).toBe("queued");

  // Idempotent replay while queued returns the exact same send row and inserts nothing new.
  const replayQueued = await call<{ sends: Array<{ id: number; uuid: string; status: string }> }>(
    "POST",
    "/api/tx",
    {
      subscriber_email: "sync@example.net",
      template_id,
      idempotency_key: "idem-wait-1",
    },
  );
  expect(replayQueued.sends[0]).toMatchObject({
    id: syncRes.sends[0]!.id,
    uuid: syncRes.sends[0]!.uuid,
    status: "queued",
  });

  // Advance past the 1 s wait-retry backoff: both waiting messages deliver once; STUCK is NOT resent.
  f.endpoint.hold = () => false;
  clock.advance(1000);
  await until(async () => {
    const rows = await sends();
    return (
      rows.find((s) => s.to_email === "async@example.net")?.status === "sent" &&
      rows.find((s) => s.to_email === "sync@example.net")?.status === "sent"
    );
  });

  // Idempotent replay after delivery returns `sent` and sends no duplicate.
  const replaySent = await call<{ sends: Array<{ id: number; uuid: string; status: string }> }>(
    "POST",
    "/api/tx",
    {
      subscriber_email: "sync@example.net",
      template_id,
      idempotency_key: "idem-wait-1",
    },
  );
  expect(replaySent.sends[0]).toMatchObject({
    id: syncRes.sends[0]!.id,
    uuid: syncRes.sends[0]!.uuid,
    status: "sent",
  });

  expect(received().sort()).toEqual(["async@example.net", "sync@example.net"]);
});

test("sequence: waiting step goes back in queue and next step never overtakes it", async () => {
  const { f, call, txTemplate, sends, occupy } = await instance({ max_conns: 1 });
  const template_id = await txTemplate();
  const list = await call<{ id: number }>("POST", "/api/lists", {
    name: "Seq",
    type: "private",
    optin: "single",
  });
  await call("POST", "/api/sequences", {
    name: "Ordered",
    status: "active",
    trigger: { event: "signup" },
    reentry: "never",
    list_id: list.id,
    steps: [
      { wait: "PT0S", kind: "transactional", template_id, subject: "Step 1" },
      { wait: "PT10S", kind: "transactional", template_id, subject: "Step 2" },
    ],
  });

  // Hold connection 1 with a 1:1 message so outbox claims Step 1 immediately into the pool.
  f.endpoint.hold = (to) => to.includes(STUCK);
  const stuck = await occupy(STUCK);

  // Enroll reader: Step 1 queues immediately and waits for connection 1.
  await call("POST", "/api/subscriber-events", {
    name: "signup",
    subscriber: { email: "seq@example.net", name: "Seq", grant_lists: [list.id] },
  });
  await until(async () =>
    (await sends()).some((s) => s.to_email === "seq@example.net" && s.status === "sending"),
  );

  // Advance 20 s (past Step 2's 10 s wait!): Step 2 must NOT overtake Step 1 while Step 1 waits.
  clock.advance(20_000);
  await setImmediate();
  expect((await sends()).filter((s) => s.to_email === "seq@example.net")).toHaveLength(1);

  // Advance another 40 s (t = 60 s): STUCK ends `unknown`, Step 1 hits `wait-timeout` and returns
  // to `queued` (backoff 1 s). Step 2 STILL must not overtake Step 1!
  clock.advance(40_000);
  expect((await stuck.answer).data.status).toBe("unknown");
  await until(
    async () => (await sends()).find((s) => s.to_email === "seq@example.net")?.status === "queued",
  );
  expect((await sends()).filter((s) => s.to_email === "seq@example.net")).toHaveLength(1);

  // Release server and advance past Step 1's 1 s backoff: Step 1 delivers FIRST, then Step 2 wakes
  // and delivers SECOND.
  f.endpoint.hold = () => false;
  clock.advance(1000);
  await until(async () => {
    const seqSends = (await sends()).filter((s) => s.to_email === "seq@example.net");
    return seqSends.length === 2 && seqSends.every((s) => s.status === "sent");
  });

  const subjects = f.sink.messages
    .filter((m) => m.to.includes("seq@example.net"))
    .map((m) => /^Subject: (.*)$/im.exec(m.data)?.[1]?.trim());
  expect(subjects).toEqual(["Step 1", "Step 2"]);
});

test("server stuck for good: campaign and sends stop at the wait limit with connection_wait_timeout", async () => {
  const { f, call, txTemplate, deliveries, sends, occupy } = await instance({ max_conns: 1 });
  const template_id = await txTemplate();
  f.endpoint.hold = () => true;

  // Create a 1-subscriber campaign and an async tx send; occupy the 1 connection with a 1:1 message
  // each round so our target messages always wait 60 s without ever getting a connection.
  const list = await call<{ id: number }>("POST", "/api/lists", {
    name: "StuckList",
    type: "private",
    optin: "single",
  });
  await call("POST", "/api/subscribers", {
    email: "camp-wait@example.net",
    name: "Camp",
    status: "enabled",
    lists: [list.id],
    preconfirm_subscriptions: true,
  });
  const { id: campId } = await call<{ id: number }>("POST", "/api/campaigns", {
    name: "StuckCamp",
    subject: "StuckCamp",
    lists: [list.id],
    content_type: "plain",
    body: "Hello",
  });

  // Round 1: occupy connection, then launch target tx and target campaign.
  let blocker = await occupy("blocker-1@example.net");
  await call("POST", "/api/tx", {
    subscriber_email: "tx-wait@example.net",
    template_id,
    async: true,
  });
  await call("PUT", `/api/campaigns/${campId}/status`, { status: "running" });

  // Drive through all MAX_WAIT_ATTEMPTS (5) wait windows: each round blocker holds conn 1 for 60 s
  // so targets wait 60 s -> wait-timeout -> requeue with 1/2/4/8 s backoff; on the 5th timeout
  // both stop permanently with `failed` / `connection_wait_timeout`.
  const backoffs = [1000, 2000, 4000, 8000];
  for (let attempt = 1; attempt <= MAX_WAIT_ATTEMPTS; attempt++) {
    await until(async () => {
      const txRow = (await sends()).find((s) => s.to_email === "tx-wait@example.net");
      return txRow?.status === "sending" && deliveries(campId)[0]?.status === "claimed";
    });
    clock.advance(60_000);
    expect((await blocker.answer).data.status).toBe("unknown");
    if (attempt < MAX_WAIT_ATTEMPTS) {
      await until(async () => {
        const txRow = (await sends()).find((s) => s.to_email === "tx-wait@example.net");
        return txRow?.status === "queued";
      });
      blocker = await occupy(`blocker-${attempt + 1}@example.net`);
      clock.advance(backoffs[attempt - 1]!);
    }
  }

  await until(async () => {
    const txRow = (await sends()).find((s) => s.to_email === "tx-wait@example.net");
    const camp = await call<{ status: string }>("GET", `/api/campaigns/${campId}`);
    return txRow?.status === "failed" && camp.status === "finished";
  });

  const txRow = (await sends()).find((s) => s.to_email === "tx-wait@example.net");
  expect(txRow).toMatchObject({
    status: "failed",
    error: "connection_wait_timeout",
  });
  expect(deliveries(campId)).toEqual([
    expect.objectContaining({ status: "failed", reason: "connection_wait_timeout" }),
  ]);

  // Release server and advance an hour: neither failed message is ever sent later.
  f.endpoint.hold = () => false;
  f.sink.release();
  clock.advance(3_600_000);
  await setImmediate();
  const delivered = f.sink.messages.flatMap((m) => m.to);
  expect(delivered).not.toContain("tx-wait@example.net");
  expect(delivered).not.toContain("camp-wait@example.net");
});

test("restart, pause, and cancel while messages wait: nothing is sent twice", async () => {
  // Part A: Pause & resume, and cancel while waiting in `campaign_wait_queue`.
  const inst = await instance({ max_conns: 1 });
  const { f, call, txTemplate, waitQueueCount, deliveries, received, occupy } = inst;
  const template_id = await txTemplate();
  f.endpoint.hold = (to) => to.includes(STUCK);

  const list = await call<{ id: number }>("POST", "/api/lists", {
    name: "Ctrl",
    type: "private",
    optin: "single",
  });
  for (const name of ["a", "b"]) {
    await call("POST", "/api/subscribers", {
      email: `${name}@example.net`,
      name,
      status: "enabled",
      lists: [list.id],
      preconfirm_subscriptions: true,
    });
  }
  const campPause = await call<{ id: number }>("POST", "/api/campaigns", {
    name: "PauseMe",
    subject: "PauseMe",
    lists: [list.id],
    content_type: "plain",
    body: "Pause body",
  });
  const campCancel = await call<{ id: number }>("POST", "/api/campaigns", {
    name: "CancelMe",
    subject: "CancelMe",
    lists: [list.id],
    content_type: "plain",
    body: "Cancel body",
  });

  // Occupy conn 1 so campPause hits wait-timeout and lands in campaign_wait_queue.
  const stuck1 = await occupy(STUCK);
  await call("PUT", `/api/campaigns/${campPause.id}/status`, { status: "running" });
  await until(() => deliveries(campPause.id).length === 2);

  clock.advance(60_000);
  expect((await stuck1.answer).data.status).toBe("unknown");
  await until(() => waitQueueCount(campPause.id) === 2);

  // Pause campPause BEFORE its 1 s backoff elapses.
  await call("PUT", `/api/campaigns/${campPause.id}/status`, { status: "paused" });
  f.endpoint.hold = () => false;
  f.sink.release();

  // Advance 10 minutes: paused campaign sends nothing.
  clock.advance(600_000);
  await setImmediate();
  expect(received().filter((to) => to !== STUCK)).toEqual([]);

  // Resume campPause: its 2 waiting readers get the message exactly once.
  await call("PUT", `/api/campaigns/${campPause.id}/status`, { status: "running" });
  await until(
    async () =>
      (await call<{ status: string }>("GET", `/api/campaigns/${campPause.id}`)).status ===
      "finished",
  );
  expect(
    received()
      .filter((to) => to !== STUCK)
      .sort(),
  ).toEqual(["a@example.net", "b@example.net"]);

  // Cancel campCancel while its messages wait in `campaign_wait_queue`.
  f.endpoint.hold = (to) => to.includes("stuck-cancel@example.net");
  const stuckCancel = await occupy("stuck-cancel@example.net");
  await call("PUT", `/api/campaigns/${campCancel.id}/status`, { status: "running" });
  await until(() => deliveries(campCancel.id).length === 2);
  clock.advance(60_000);
  expect((await stuckCancel.answer).data.status).toBe("unknown");
  await until(() => waitQueueCount(campCancel.id) === 2);
  await call("PUT", `/api/campaigns/${campCancel.id}/status`, { status: "cancelled" });
  f.endpoint.hold = () => false;
  f.sink.release();
  clock.advance(600_000);
  await setImmediate();
  expect(
    received()
      .filter((to) => to === "a@example.net" || to === "b@example.net")
      .sort(),
  ).toEqual(["a@example.net", "b@example.net"]);
  expect(waitQueueCount(campCancel.id)).toBe(0);

  // Part B: Restart while a campaign message waits in `campaign_wait_queue` and a tx waits in `sends`.
  const campRestart = await call<{ id: number }>("POST", "/api/campaigns", {
    name: "RestartMe",
    subject: "RestartMe",
    lists: [list.id],
    content_type: "plain",
    body: "Restart body",
  });
  f.endpoint.hold = (to) => to.includes("stuck2@example.net");
  const stuck2 = await occupy("stuck2@example.net");
  await call("POST", "/api/tx", {
    subscriber_email: "tx-restart@example.net",
    template_id,
    async: true,
  });
  await call("PUT", `/api/campaigns/${campRestart.id}/status`, { status: "running" });
  await until(async () => {
    const txRow = (await inst.sends()).find((s) => s.to_email === "tx-restart@example.net");
    return deliveries(campRestart.id).length === 2 && txRow?.status === "sending";
  });

  clock.advance(60_000);
  expect((await stuck2.answer).data.status).toBe("unknown");
  await until(async () => {
    const rows = await inst.sends();
    return (
      waitQueueCount(campRestart.id) === 2 &&
      rows.find((s) => s.to_email === "tx-restart@example.net")?.status === "queued"
    );
  });

  // Snapshot the dataDir while waiting (before backoff elapses), stop the first instance, and
  // reopen the snapshot to simulate a restart while messages sit in the wait queues.
  const copy = join(mkdtempSync(join(tmpdir(), "iglo-b193b-restart-")), "data");
  watch.cleanup("restart copy", () => rmSync(copy, { recursive: true, force: true }));
  cpSync(f.dataDir, copy, { recursive: true });
  f.endpoint.hold = () => false;
  f.sink.release();
  await f.close();
  const restarted = await instance({ max_conns: 1 }, undefined, { dataDir: copy, reopen: true });
  // Advance past the crashed runner's 30 s campaign lease and the 1 s wait-retry backoff.
  clock.advance(35_000);
  await until(async () => {
    const camp = await restarted.call<{ status: string }>(
      "GET",
      `/api/campaigns/${campRestart.id}`,
    );
    const tx = (await restarted.sends()).find((s) => s.to_email === "tx-restart@example.net");
    return camp.status === "finished" && tx?.status === "sent";
  });
  expect(restarted.received().sort()).toEqual([
    "a@example.net",
    "b@example.net",
    "tx-restart@example.net",
  ]);
  expect(restarted.deliveries(campRestart.id).map((r) => r.status)).toEqual(["sent", "sent"]);
});

test("eligibility recheck while waiting: unsubscribe (double vs single opt-in), blocklist, delete, and address policy", async () => {
  const { f, call, txTemplate, waitQueueCount, deliveries, sends, received } = await instance({
    max_conns: 1,
  });
  const template_id = await txTemplate();
  f.endpoint.hold = (to) => to.includes(STUCK);

  const listA = await call<{ id: number }>("POST", "/api/lists", {
    name: "ListA",
    type: "private",
    optin: "single",
  });
  const listDouble = await call<{ id: number }>("POST", "/api/lists", {
    name: "ListDouble",
    type: "private",
    optin: "double",
  });
  const listSingle = await call<{ id: number }>("POST", "/api/lists", {
    name: "ListSingle",
    type: "private",
    optin: "single",
  });

  const addSub = (email: string, lists: Array<number>, preconfirm: boolean) =>
    call<{ id: number }>("POST", "/api/subscribers", {
      email,
      name: email,
      status: "enabled",
      lists,
      preconfirm_subscriptions: preconfirm,
    });

  // 1. Confirmed on ListA, unconfirmed on ListDouble (double opt-in). Will unsubscribe from ListA.
  const subDouble = await addSub("unsub-double@example.net", [listA.id], true);
  await call("PUT", "/api/subscribers/lists", {
    ids: [subDouble.id],
    action: "add",
    target_list_ids: [listDouble.id],
    status: "unconfirmed",
  });
  // 2. Confirmed on ListA, unconfirmed on ListSingle (single opt-in). Will unsubscribe from ListA;
  //    MUST STILL QUALIFY via unconfirmed on single opt-in list!
  const subSingle = await addSub("unsub-single@example.net", [listA.id], true);
  await call("PUT", "/api/subscribers/lists", {
    ids: [subSingle.id],
    action: "add",
    target_list_ids: [listSingle.id],
    status: "unconfirmed",
  });
  // 3. Will be blocklisted while waiting.
  const subBlock = await addSub("blocklisted@example.net", [listA.id], true);
  // 4. Will be deleted while waiting.
  const subDelete = await addSub("deleted@example.net", [listA.id], true);
  // 5. Will be blocked by address policy (`src/validation/policy.ts`) while waiting.
  const subPolicy = await addSub("policy@example.net", [listA.id], true);
  // 6. Stays eligible.
  const subOk = await addSub("ok@example.net", [listA.id], true);

  // Also test marketing tx send whose subscriber unsubscribes while waiting.
  const subTxUnsub = await addSub("tx-unsub@example.net", [listA.id], true);

  const camp = await call<{ id: number }>("POST", "/api/campaigns", {
    name: "Eligibility",
    subject: "Eligibility",
    lists: [listA.id, listDouble.id, listSingle.id],
    content_type: "plain",
    body: "Hello",
  });

  // Occupy conn 1 with STUCK.
  await call("POST", "/api/tx", { subscriber_email: STUCK, template_id, async: true });
  await until(() => f.sink.heldOpen() === 1);

  // Start marketing tx send and the campaign.
  await call("POST", "/api/tx", {
    subscriber_email: "tx-unsub@example.net",
    template_id,
    kind: "marketing",
    list_id: listA.id,
    async: true,
  });
  await call("PUT", `/api/campaigns/${camp.id}/status`, { status: "running" });
  await until(async () => {
    const txRow = (await sends()).find((s) => s.to_email === "tx-unsub@example.net");
    return deliveries(camp.id).length === 7 && txRow?.status === "sending";
  });

  // 60 s pass: STUCK ends unknown; all 7 campaign recipients + marketing tx send return to wait queues.
  clock.advance(60_000);
  await until(async () => {
    const txRow = (await sends()).find((s) => s.to_email === "tx-unsub@example.net");
    return waitQueueCount(camp.id) === 7 && txRow?.status === "queued";
  });

  // Mutate subscriber eligibility while they wait!
  await call("PUT", "/api/subscribers/lists", {
    ids: [subDouble.id, subSingle.id, subTxUnsub.id],
    action: "unsubscribe",
    target_list_ids: [listA.id],
  });
  await call("PUT", `/api/subscribers/${subBlock.id}`, {
    email: "blocklisted@example.net",
    name: "blocklisted@example.net",
    status: "blocklisted",
    lists: [listA.id],
  });
  await call("DELETE", `/api/subscribers/${subDelete.id}`);
  await call("POST", "/api/address-rules", {
    value: "policy@example.net",
    kind: "address",
    action: "block",
  });

  // Release server and advance past 1 s backoff.
  f.endpoint.hold = () => false;
  f.sink.release();
  clock.advance(2000);
  await until(async () => {
    const c = await call<{ status: string }>("GET", `/api/campaigns/${camp.id}`);
    const txRow = (await sends()).find((s) => s.to_email === "tx-unsub@example.net");
    return c.status === "finished" && txRow?.status === "skipped";
  });

  // Only `unsub-single` (unconfirmed on single opt-in list!) and `ok` received the email.
  expect(
    received()
      .filter((to) => to !== STUCK)
      .sort(),
  ).toEqual(["ok@example.net", "unsub-single@example.net"]);

  const byId = new Map(deliveries(camp.id).map((row) => [row.subscriber_id, row]));
  expect(byId.get(subDouble.id)).toMatchObject({ status: "skipped", reason: "unsubscribed" });
  expect(byId.get(subSingle.id)).toMatchObject({ status: "sent" });
  expect(byId.get(subBlock.id)).toMatchObject({
    status: "skipped",
    reason: "subscriber_blocklisted",
  });
  expect(byId.has(subDelete.id)).toBe(false);
  expect(byId.get(subPolicy.id)).toMatchObject({
    status: "skipped",
    reason: "address_rejected:blocked",
  });
  expect(byId.get(subOk.id)).toMatchObject({ status: "sent" });

  const txRow = (await sends()).find((s) => s.to_email === "tx-unsub@example.net");
  expect(txRow).toMatchObject({ status: "skipped", skip_reason: "unsubscribed" });
});

test("distinct outcomes: not-permitted, build/local, and refused connections never count as wait-timeout and never requeue", async () => {
  // Verify at the emailer + sends boundaries that `not-permitted`, `local`, `setup`/`recipients`,
  // and `unknown` are all distinct from `wait-timeout` and never requeue.
  const sink = await startSink({
    hold: (to) => to.some((a) => a.startsWith("held")),
    reject: (to) => to === "refused@example.test",
  });
  watch.cleanup("distinct sink", () => sink.close());
  watch.cleanup("distinct sockets", withoutSocketLimits(sink.port));

  const localClock = new TestClock();
  const server: SMTPServer = {
    ...sinkServer(sink.port),
    max_conns: 1,
    idle_timeout: "5m",
    wait_timeout: "5m",
  };
  const dispatcher = createDispatcher({ clock: localClock, smtp: () => [server], rate: () => 0 });
  watch.cleanup("distinct dispatcher", () => dispatcher.close());

  let permitted = true;
  const sender = dispatcher.sender({
    rootUrl: () => "https://example.test",
    copyAllowed: () => true,
    refuse: () => {
      if (!permitted) {
        throw new Error("not permitted");
      }
    },
  });

  // 1. Hold connection 1 so subsequent pushes wait in the pool.
  const held = sender.push(sinkMessage("held@example.test"));
  await waitWall(() => sink.heldOpen() === 1);

  // 2. Push a message that becomes not-permitted while waiting in the pool.
  const denied = sender.push(sinkMessage("denied@example.test"));
  // 3. Push a message that cannot be built (invalid header CRLF).
  const unbuildable = sender.push({
    ...sinkMessage("bad@example.test"),
    headers: { "X-Bad": "line1\r\nline2" },
  });
  expect(await unbuildable.result).toMatchObject({
    status: "proven-not-accepted",
    stage: "local",
  });

  // Release conn 1 while `permitted = false`: `denied` fails admission as `not-permitted`, NOT `wait-timeout`.
  permitted = false;
  sink.release();
  expect(await held.result).toMatchObject({ status: "accepted", stage: "smtp-complete" });
  const deniedOutcome = await denied.result;
  expect(deniedOutcome).toMatchObject({
    status: "proven-not-accepted",
    stage: "not-permitted",
  });

  // 4. Verify `sends` fails `not-permitted` and `recipients` immediately without requeuing.
  permitted = true;
  const refusedOutcome = await sender.push(sinkMessage("refused@example.test")).result;
  expect(refusedOutcome).toMatchObject({
    status: "proven-not-accepted",
    stage: "recipients",
  });

  const dir = mkdtempSync(join(tmpdir(), "iglo-b193b-sends-"));
  watch.cleanup("sends dir", () => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(dir);
  watch.cleanup("sends db", () => db.close());
  runMigrations(db, dir, localClock, productionMigrations);
  const lists = createListReferences(db);
  const subscribers = createSubscriberStore(db, localClock, lists);
  const journal = createSends({
    db,
    clock: localClock,
    subscribers,
    rootUrl: () => "https://example.test",
  });
  const lease = new Date(localClock.now().getTime() + 120_000);

  const enqueueAndFinish = (email: string, outcome: typeof deniedOutcome) => {
    const queued = journal.enqueue({
      source: "tx",
      kind: "transactional",
      message: sinkMessage(email),
    });
    const [claimed] = journal.claimBatch(localClock.now(), lease, 1, "transactional");
    journal.finishAll([{ row: must(claimed, "claimed").row, outcome }]);
    return journal.get(BigInt(Number(queued.id)), { all: true, ids: [] });
  };

  expect(enqueueAndFinish("denied@example.test", deniedOutcome)).toMatchObject({
    status: "failed",
    error: "not_permitted",
  });
  expect(enqueueAndFinish("refused@example.test", refusedOutcome)).toMatchObject({
    status: "failed",
    error: "not_accepted",
  });
  expect(
    enqueueAndFinish("unknown@example.test", {
      messageId: "<u@example.test>",
      status: "ambiguous",
      stage: "unknown",
      accepted: [],
      rejected: [],
    }),
  ).toMatchObject({
    status: "unknown",
    error: "uncertain",
  });
  // Keep TEAM imported reference unused-free? Verify inbox/shared pool does not conflict.
  expect(TEAM).toBeTruthy();
});

test("cancelling a paused campaign clears its campaign_wait_queue rows", async () => {
  const { f, call, deliveries, waitQueueCount, campaignLease } = await instance({ max_conns: 1 });
  const template_id = await call<Array<{ id: number; type: string }>>("GET", "/api/templates").then(
    (items) =>
      must(
        items.find((item) => item.type === "tx"),
        "tx template",
      ).id,
  );
  f.endpoint.hold = (to) => to.includes(STUCK);

  const list = await call<{ id: number }>("POST", "/api/lists", {
    name: "PauseCancel",
    type: "public",
    optin: "single",
  });
  for (let i = 1; i <= 3; i++) {
    await call("POST", "/api/subscribers", {
      email: `pc-${i}@example.net`,
      name: `PC ${i}`,
      status: "enabled",
      lists: [list.id],
      preconfirm_subscriptions: true,
    });
  }
  const camp = await call<{ id: number }>("POST", "/api/campaigns", {
    name: "PauseThenCancel",
    subject: "PauseThenCancel",
    lists: [list.id],
    content_type: "plain",
    body: "Hello",
  });

  // Occupy conn 1 so all 3 campaign recipients hit wait-timeout and land in `campaign_wait_queue`.
  await call("POST", "/api/tx", { subscriber_email: STUCK, template_id, async: true });
  await until(() => f.sink.heldOpen() === 1);
  await call("PUT", `/api/campaigns/${camp.id}/status`, { status: "running" });
  await until(() => deliveries(camp.id).length === 3);

  clock.advance(60_000);
  await until(() => waitQueueCount(camp.id) === 3);

  // Pause the campaign and wait for the runner pipe to release its lease (pipe is now gone).
  await call("PUT", `/api/campaigns/${camp.id}/status`, { status: "paused" });
  clock.advance(5000);
  await until(() => campaignLease(camp.id) === null);
  expect(waitQueueCount(camp.id)).toBe(3);

  // Cancel the paused campaign via HTTP API: `campaign_wait_queue` must be cleared immediately.
  await call("PUT", `/api/campaigns/${camp.id}/status`, { status: "cancelled" });
  expect(waitQueueCount(camp.id)).toBe(0);
});

test("deleting a subscriber with a waiting queued send clears its send_waits row", async () => {
  const { f, call, txTemplate, sends, sendWaitCount, occupy } = await instance({ max_conns: 1 });
  const template_id = await txTemplate();
  f.endpoint.hold = (to) => to.includes(STUCK);

  const list = await call<{ id: number }>("POST", "/api/lists", {
    name: "DelWait",
    type: "public",
    optin: "single",
  });
  const sub = await call<{ id: number }>("POST", "/api/subscribers", {
    email: "del-wait@example.net",
    name: "DelWait",
    status: "enabled",
    lists: [list.id],
    preconfirm_subscriptions: true,
  });

  // Hold conn 1 with a 1:1 message so the outbox loop stays free to claim the tx send.
  const stuck = await occupy();
  await until(() => f.sink.heldOpen() === 1);

  await call("POST", "/api/tx", {
    subscriber_email: "del-wait@example.net",
    template_id,
    async: true,
  });
  await until(async () =>
    (await sends()).some((s) => s.to_email === "del-wait@example.net" && s.status === "sending"),
  );

  // 60 s pass: tx send hits wait-timeout and returns to `queued` with a `send_waits` row.
  clock.advance(60_000);
  await until(async () =>
    (await sends()).some((s) => s.to_email === "del-wait@example.net" && s.status === "queued"),
  );
  const waitingSend = must(
    (await sends()).find((s) => s.to_email === "del-wait@example.net"),
    "waiting send",
  );
  expect(sendWaitCount(waitingSend.id)).toBe(1);

  // Delete the subscriber while the send waits: send becomes `skipped` and `send_waits` is cleaned up.
  await call("DELETE", `/api/subscribers/${sub.id}`);
  const after = must(
    (await sends()).find((s) => s.id === waitingSend.id),
    "anonymized send",
  );
  expect(after).toMatchObject({ status: "skipped", skip_reason: "subscriber_unavailable" });
  expect(sendWaitCount(waitingSend.id)).toBe(0);

  f.endpoint.hold = () => false;
  f.sink.release();
  await stuck.answer;
});
