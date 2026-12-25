// A 1:1 message on a mail server that is slow or stuck, with campaigns and transactional mail on the
// same connections: what the API stores in each case, and what reached the server.
//
// Nothing here waits for a fixed time. The clock stands still until what has to happen first can be
// seen, and then moves once. A message that reads as `sending` is already in the queue for a
// connection, with its own 60 s running.
import { expect, setDefaultTimeout, test } from "bun:test";
import { must } from "@/invariant";
import type { Message, ThreadSummary } from "@/inbox/types";
import { TEAM } from "@/test/inbox/mail";
import { read, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";

// Only ends a test that hangs.
setDefaultTimeout(600_000);
async function until(done: () => boolean | Promise<boolean>) {
  while (!(await done())) {
    await Bun.sleep(10);
  }
}
const ANA = "ana@example.net";
const STUCK = "stuck@example.net";

async function slow(
  smtp: Record<string, unknown>,
  more: Record<string, unknown> = {},
  socketLimit = false,
) {
  const f = await wired({ alone: true, socketLimit });
  const { data } = await read<{ smtp: Array<Record<string, unknown>> }>(
    await f.call("GET", "/api/instance/settings"),
  );
  await f.settings({ smtp: [{ ...data.smtp[0], password: "", ...smtp }], ...more });
  const team = await f.mailbox("main", TEAM);
  const call = async <T = { id: number }>(method: string, path: string, body?: unknown) => {
    const answer = await f.project<T>("main", method, path, body);
    expect([path, answer.status, answer.message]).toEqual([path, 200, ""]);
    return answer.data;
  };
  /** Presses Send on a new message, and goes on once it is claimed. It may be sent by then. */
  const send = async (to = ANA) => {
    const { data: draft } = await f.draft("main", team, { to: [{ name: "", address: to }] });
    const answer = f.send("main", draft.uuid);
    const stored = async () =>
      must(
        (await f.thread("main", draft.thread_uuid)).messages.find((m) => m.uuid === draft.uuid),
        "message",
      );
    await until(async () => (await stored()).status !== "draft");
    return { draft, answer, stored };
  };
  /** A campaign to `count` people, started. */
  const campaign = async (count: number) => {
    const list = await call("POST", "/api/lists", {
      name: "News",
      type: "private",
      optin: "single",
    });
    for (let n = 0; n < count; n++) {
      await call("POST", "/api/subscribers", {
        email: `reader${n}@example.net`,
        name: "Reader",
        status: "enabled",
        lists: [list.id],
        preconfirm_subscriptions: true,
      });
    }
    const { id } = await call("POST", "/api/campaigns", {
      name: "News",
      subject: "News",
      lists: [list.id],
      content_type: "html",
      body: "<p>Hi</p>",
    });
    await call("PUT", `/api/campaigns/${id}/status`, { status: "running" });
  };
  return { f, team, call, send, campaign };
}
const UNREACHED = "The mail server could not be reached.";
const labelled = (problem: ThreadSummary["send_problem"]) => ({
  inbox: problem,
  sent: problem,
  archive: undefined,
});
const reached = (f: Wired) => f.sink.messages.filter(({ to }) => to.includes(ANA)).length;
const lists = async (f: Wired, uuid: string) => {
  const label = async (view: string) =>
    (await f.threads("main", `?view=${view}`)).find((row) => row.uuid === uuid)?.send_problem;
  return {
    inbox: await label("inbox"),
    sent: await label("sent"),
    archive: await label("archive"),
  };
};
test("1 and 2: waits behind a message that is stuck: stored as not sent, and never goes out", async () => {
  const { f, send } = await slow({ max_conns: 1 });
  try {
    f.endpoint.hold = (to) => to.includes(STUCK);
    await send(STUCK);
    await until(() => f.sink.heldOpen() === 1);
    f.clock.advance(20_000);
    const { draft, answer, stored } = await send();
    f.clock.advance(39_000);
    expect((await stored()).status).toBe("sending");
    f.clock.advance(1000);
    const { data } = await answer;
    expect(data).toMatchObject({ status: "failed", status_detail: UNREACHED });
    expect(await lists(f, draft.thread_uuid)).toEqual(labelled("failed"));
    f.endpoint.hold = () => false;
    // Whatever would send it again has had ten minutes, and mail goes through once more.
    for (let minute = 0; minute < 10; minute++) {
      f.clock.advance(60_000);
      const later = await send("later@example.net");
      expect((await later.answer).data.status).toBe("sent");
    }
    expect(reached(f)).toBe(0);
  } finally {
    await f.close();
  }
});

test("1: gets its connection with seconds left, and is cut: stored as not known", async () => {
  const { f, send } = await slow({ max_conns: 1 });
  try {
    f.endpoint.hold = () => true;
    await send(STUCK);
    await until(() => f.sink.heldOpen() === 1);
    f.clock.advance(5000);
    const { answer, stored } = await send();
    f.clock.advance(54_000);
    f.sink.release();
    await until(() => f.sink.heldOpen() === 1);
    f.clock.advance(5000);
    expect((await stored()).status).toBe("sending");
    f.clock.advance(2000);
    const { data } = await answer;
    expect(data.status).toBe("unknown");
  } finally {
    await f.close();
  }
});

for (const [what, hasAll] of [
  ["the server has the whole message", true],
  ["the server has only the sender", false],
] as const) {
  test(`3: on a second connection when the pool ends, and ${what}`, async () => {
    const { f, send } = await slow({ max_conns: 2 });
    try {
      let isIgnoring = false;
      f.endpoint.hold = (to) => to.includes(STUCK) || hasAll;
      await send(STUCK);
      await until(() => f.sink.heldOpen() === 1);
      f.clock.advance(30_000);
      f.endpoint.ignore = (verb) => !hasAll && verb === "RCPT" && (isIgnoring = true);
      const { draft, answer } = await send();
      await until(() => (hasAll ? f.sink.heldOpen() === 2 : isIgnoring));
      f.clock.advance(31_000);
      const { data } = await answer;
      expect(data.status).toBe("unknown");
      expect(await lists(f, draft.thread_uuid)).toEqual(labelled("unknown"));
    } finally {
      await f.close();
    }
  });
}

test("4: behind a campaign on a slow server it fails after 60 s, though the server takes mail", async () => {
  const { f, send, campaign } = await slow({ max_conns: 1 });
  try {
    f.endpoint.hold = () => true;
    await campaign(100);
    await until(() => f.sink.heldOpen() === 1);
    const { draft, answer } = await send();
    let result: Message | undefined;
    void answer.then(({ data }) => (result = data));
    for (let seconds = 0; !result && seconds < 70; seconds++) {
      // One message a second.
      await until(() => f.sink.heldOpen() === 1 || !!result);
      f.sink.release();
      f.clock.advance(1000);
    }
    expect(result).toMatchObject({ status: "failed", status_detail: UNREACHED });
    expect(f.sink.messages.length).toBeGreaterThan(50);
    expect(reached(f)).toBe(0);
    expect(await lists(f, draft.thread_uuid)).toEqual(labelled("failed"));
  } finally {
    await f.close();
  }
});

test("4: at a low send rate it goes before the campaign that waits", async () => {
  const { f, send, campaign } = await slow({ max_conns: 10 }, { "messaging.max_send_rate": 1 });
  try {
    let result: Message | undefined;
    const second = async () => {
      const before = f.sink.messages.length;
      f.clock.advance(1000);
      await until(() => {
        // The product's loops yield through the clock between two batches; no time passes.
        f.clock.advance(0);
        return f.sink.messages.length > before || !!result;
      });
    };
    // The first start comes a second after the first message asks for one. A clock that moved before
    // that would stand still short of it, so this one asks before the campaign, whenever that does.
    const first = await send("first@example.net");
    await second();
    await first.answer;
    await campaign(20);
    while (f.sink.messages.length < 4) {
      await second();
    }
    const before = f.sink.messages.length;
    const { answer } = await send();
    void answer.then(({ data }) => (result = data));
    while (!result) {
      await second();
    }
    expect(result?.status).toBe("sent");
    expect(f.sink.messages[before]?.to).toEqual([ANA]);
  } finally {
    await f.close();
  }
});

test("the server has the whole message and falls silent: not known after the client's own 30 s, and never sent again", async () => {
  const { f, send } = await slow({ max_conns: 1 }, {}, true);
  try {
    let whole = 0;
    f.endpoint.hold = (to) => to.includes(ANA) && !!(whole += 1);
    // The clock stands still, so its 60 s can't be what ends this.
    const { draft, answer } = await send();
    const { data } = await answer;
    expect(data).toMatchObject({ status: "unknown", refused: [] });
    expect(await lists(f, draft.thread_uuid)).toEqual(labelled("unknown"));
    for (let minute = 0; minute < 10; minute++) {
      f.clock.advance(60_000);
      const later = await send("later@example.net");
      expect((await later.answer).data.status).toBe("sent");
    }
    expect(whole).toBe(1);
    expect(reached(f)).toBe(0);
  } finally {
    await f.close();
  }
});
