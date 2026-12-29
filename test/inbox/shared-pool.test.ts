// 1:1 mail shares the mail server's connections with campaigns, sequences and transactional mail. A message that
// runs into the 60 s limit ends alone, whichever kind it is: what is being sent beside it and what
// waits behind it goes out, once (B193a).
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { must } from "@/invariant";
import { projectDirectory } from "@/projects/layout";
import { ANA, slowServer, STUCK, until } from "@/test/inbox/slow-fixture";

const slow = slowServer();
const BUYER = "buyer@example.net";
const READER = "onboarding@example.net";

async function shared(max_conns: number) {
  const { f, call, send, campaign } = await slow({ max_conns });
  const template = async () => {
    const templates = await call<Array<{ id: number; type: string }>>("GET", "/api/templates");
    const { id } = must(
      templates.find((item) => item.type === "tx"),
      "template",
    );
    return id;
  };
  const status = async (address: string) => {
    const { results } = await call<{ results: Array<{ to_email: string; status: string }> }>(
      "GET",
      "/api/sends?per_page=100",
    );
    return results.find((row) => row.to_email === address)?.status;
  };
  const transact = async () => {
    const result = await call("POST", "/api/tx", {
      subscriber_email: BUYER,
      template_id: await template(),
      async: true,
    });
    expect(result).toMatchObject({ sends: [{ status: "queued" }] });
    await until(async () => (await status(BUYER)) === "sending");
  };
  /** How the campaign's messages ended. No page or API lists them (B193c). */
  const deliveries = () => {
    const db = new Database(join(projectDirectory(f.dataDir, "main"), "iglo-email.db"), {
      readonly: true,
    });
    try {
      return db
        .query<{ status: string }, []>(
          "SELECT status FROM campaign_deliveries ORDER BY subscriber_id",
        )
        .all()
        .map((row) => row.status);
    } finally {
      db.close();
    }
  };
  /** Whatever would send something again gets a day for it. */
  const aDayLater = async () => {
    for (let hour = 0; hour < 24; hour++) {
      f.clock.advance(3_600_000);
      await setImmediate();
    }
  };
  const received = () => f.sink.messages.flatMap(({ to }) => to).sort();
  return { f, call, send, campaign, template, transact, status, deliveries, aDayLater, received };
}

test("one connection: campaign and transactional mail behind a stuck 1:1 message goes out", async () => {
  const s = await shared(1);
  const { f } = s;
  f.endpoint.hold = (to) => to.includes(STUCK);
  const stuck = await s.send(STUCK);
  await until(() => f.sink.heldOpen() === 1);
  f.clock.advance(1000);
  await s.transact();
  await s.campaign(1);
  await until(() => s.deliveries()[0] === "claimed");
  f.clock.advance(58_999);
  expect((await stuck.stored()).status).toBe("sending");
  expect(s.received()).toEqual([]);
  f.clock.advance(1);
  expect((await stuck.answer).data.status).toBe("unknown");
  await until(async () => (await s.status(BUYER)) === "sent" && s.deliveries()[0] === "sent");
  await s.aDayLater();
  expect(s.received()).toEqual([BUYER, "reader0@example.net"]);
  expect((await stuck.stored()).status).toBe("unknown");
});

test("two connections: a stuck 1:1 message ends alone, beside a campaign that is being sent and mail that waits", async () => {
  const s = await shared(2);
  const { f } = s;
  f.endpoint.hold = (to) => to.includes(STUCK) || to.includes("reader0@example.net");
  const stuck = await s.send(STUCK);
  await until(() => f.sink.heldOpen() === 1);
  f.clock.advance(30_000);
  const id = await s.campaign(2);
  await until(() => f.sink.heldOpen() === 2);
  await s.transact();
  f.clock.advance(30_000);
  expect((await stuck.answer).data.status).toBe("unknown");
  await until(async () => (await s.status(BUYER)) === "sent");
  await until(() => s.received().length === 2);
  f.clock.advance(29_000);
  expect(f.sink.heldOpen()).toBe(1);
  f.sink.release();
  await until(() => s.deliveries().join() === "sent,sent");
  await s.aDayLater();
  expect(await s.call("GET", `/api/campaigns/${id}`)).toMatchObject({
    status: "finished",
    sent: 2,
    to_send: 2,
  });
  // The server takes the stuck one too, when it is too late.
  expect(s.received()).toEqual([BUYER, "reader0@example.net", "reader1@example.net", STUCK]);
  expect((await stuck.stored()).status).toBe("unknown");
});

test("two connections: a stuck campaign message ends alone, beside a 1:1 message that is being sent and one that waits", async () => {
  const s = await shared(2);
  const { f } = s;
  f.endpoint.hold = (to) => to.includes(ANA) || to.includes("reader0@example.net");
  const id = await s.campaign(1);
  await until(() => f.sink.heldOpen() === 1);
  f.clock.advance(30_000);
  const beside = await s.send();
  await until(() => f.sink.heldOpen() === 2);
  const waiting = await s.send("later@example.net");
  expect((await waiting.stored()).status).toBe("sending");
  f.clock.advance(30_000);
  expect((await waiting.answer).data.status).toBe("sent");
  await until(() => s.deliveries()[0] === "unknown");
  f.clock.advance(29_000);
  expect((await beside.stored()).status).toBe("sending");
  f.sink.release();
  expect((await beside.answer).data.status).toBe("sent");
  await s.aDayLater();
  expect(await s.call("GET", `/api/campaigns/${id}`)).toMatchObject({ sent: 0, to_send: 1 });
  expect(s.deliveries()).toEqual(["unknown"]);
  expect(s.received()).toEqual([ANA, "later@example.net", "reader0@example.net"]);
});

for (const beside of [BUYER, READER]) {
  const what = beside === BUYER ? "transactional mail" : "a sequence step";
  test(`two connections: ${what} beside a stuck 1:1 message and the send waiting behind them both finish`, async () => {
    const { f, call, send, status, template, received, aDayLater } = await shared(2);
    const template_id = await template();
    const { id } = await call("POST", "/api/lists", {
      name: "News",
      type: "private",
      optin: "single",
    });
    await call("POST", "/api/sequences", {
      name: "Welcome",
      status: "active",
      trigger: { event: "signup" },
      reentry: "never",
      list_id: id,
      steps: [{ wait: "PT0S", kind: "marketing", template_id }],
    });
    const enroll = () =>
      call("POST", "/api/subscriber-events", {
        name: "signup",
        subscriber: { email: READER, name: "Reader", grant_lists: [id] },
      });
    const transact = () => call("POST", "/api/tx", { subscriber_email: BUYER, template_id });
    f.endpoint.hold = (to) => to.includes(STUCK) || to.includes(beside);
    const stuck = await send(STUCK);
    await until(() => f.sink.heldOpen() === 1);
    f.clock.advance(30_000);
    const waiting = beside === BUYER ? READER : BUYER;
    const connected = beside === BUYER ? transact() : enroll();
    await until(() => f.sink.heldOpen() === 2);
    const queued = beside === BUYER ? enroll() : transact();
    await until(async () => (await status(waiting)) === "sending");
    expect(received()).toEqual([]);
    f.clock.advance(30_000);
    expect((await stuck.answer).data.status).toBe("unknown");
    await until(async () => (await status(waiting)) === "sent");
    expect(received()).toEqual([waiting]);
    f.clock.advance(29_999);
    expect(await status(beside)).toBe("sending");
    f.sink.release();
    const results = await Promise.all([connected, queued]);
    expect(results[beside === BUYER ? 0 : 1]).toMatchObject({ sends: [{ status: "sent" }] });
    await until(async () => (await status(beside)) === "sent");
    await aDayLater();
    expect(await call("GET", "/api/sends?source=sequence")).toMatchObject({
      results: [{ to_email: READER, kind: "marketing", status: "sent" }],
    });
    expect(received()).toEqual([BUYER, READER, STUCK]);
    expect((await stuck.stored()).status).toBe("unknown");
  });
}
