// A 1:1 message on a mail server that is slow or stuck, with campaigns and transactional mail on the
// same connections: what the API stores in each case, and what reached the server.
import { expect, setDefaultTimeout, test } from "bun:test";
import { must } from "@/invariant";
import type { Message, ThreadSummary } from "@/inbox/types";
import { TEAM } from "@/test/inbox/mail";
import { read, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import { waitWall } from "@/test/wait";

setDefaultTimeout(120_000);
const ANA = "ana@example.net";
const STUCK = "stuck@example.net";

async function slow(smtp: Record<string, unknown>, more: Record<string, unknown> = {}) {
  const f = await wired({ alone: true });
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
  /** Presses Send on a new message, and says which it is before the answer comes. */
  const send = async (to = ANA) => {
    const { data: draft } = await f.draft("main", team, { to: [{ name: "", address: to }] });
    const answer = f.send("main", draft.uuid);
    const stored = async () =>
      must(
        (await f.thread("main", draft.thread_uuid)).messages.find((m) => m.uuid === draft.uuid),
        "message",
      );
    await waitWall(async () => (await stored()).status === "sending");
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
/** Moves the clock on in small steps, so what was woken runs before the next. */
async function pass(f: Wired, ms: number, each: () => unknown = () => undefined) {
  for (let left = ms; left > 0; left -= 1000) {
    f.clock.advance(Math.min(1000, left));
    await Bun.sleep(5);
    await each();
  }
}

test("1 and 2: waits behind a message that is stuck: stored as not sent, and never goes out", async () => {
  const { f, send } = await slow({ max_conns: 1 });
  try {
    f.endpoint.hold = (to) => to.includes(STUCK);
    await send(STUCK);
    await waitWall(() => f.sink.heldOpen() === 1);
    await pass(f, 20_000);
    const { draft, answer, stored } = await send();
    await pass(f, 39_000);
    expect((await stored()).status).toBe("sending");
    await pass(f, 1000);
    const { data } = await answer;
    expect(data).toMatchObject({ status: "failed", status_detail: UNREACHED });
    expect(await lists(f, draft.thread_uuid)).toEqual(labelled("failed"));
    f.endpoint.hold = () => false;
    await pass(f, 600_000);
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
    await waitWall(() => f.sink.heldOpen() === 1);
    await pass(f, 5000);
    const { answer, stored } = await send();
    await pass(f, 54_000);
    f.sink.release();
    await waitWall(() => f.sink.heldOpen() === 1);
    await pass(f, 5000);
    expect((await stored()).status).toBe("sending");
    await pass(f, 2000);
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
      await waitWall(() => f.sink.heldOpen() === 1);
      await pass(f, 30_000);
      f.endpoint.ignore = (verb) => !hasAll && verb === "RCPT" && (isIgnoring = true);
      const { draft, answer } = await send();
      await waitWall(() => (hasAll ? f.sink.heldOpen() === 2 : isIgnoring));
      await pass(f, 31_000);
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
    await waitWall(async () => {
      f.clock.advance(100);
      await Bun.sleep(10);
      return f.sink.heldOpen() === 1;
    });
    await Bun.sleep(300);
    const { draft, answer } = await send();
    let result: Message | undefined;
    void answer.then(({ data }) => (result = data));
    for (let seconds = 0; !result && seconds < 70; seconds++) {
      // One message a second.
      await waitWall(() => f.sink.heldOpen() === 1 || !!result);
      f.sink.release();
      await pass(f, 1000);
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
    await campaign(20);
    await pass(f, 5000);
    const { answer } = await send();
    await pass(f, 3000);
    expect((await answer).data.status).toBe("sent");
    expect(f.sink.messages.length).toBeLessThan(12);
  } finally {
    await f.close();
  }
});
