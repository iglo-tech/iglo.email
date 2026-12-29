// A 1:1 message on a mail server that is slow or stuck, with campaigns and transactional mail on the
// same connections: what the API stores in each case, and what reached the server.
//
// Nothing here waits for a fixed time. The clock stands still until what has to happen first can be
// seen, and then moves once. A message that reads as `sending` is already in the queue for a
// connection, with its own 60 s running.
import { expect, test } from "bun:test";
import type { Message, ThreadSummary } from "@/inbox/types";
import { ANA, slowServer, STUCK, until } from "@/test/inbox/slow-fixture";
import type { Wired } from "@/test/inbox/wired";

// One of the tests waits for the SMTP client's own 30 s, in real time.
const slow = slowServer(45_000);
const TOO_SLOW = "The mail server was too slow to take this message. It wasn't sent.";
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
test("1 and 2: waits behind messages that are stuck until its own 60 s are over: stored as not sent, and never goes out", async () => {
  const { f, send } = await slow({ max_conns: 1 });
  try {
    let held = 0;
    f.endpoint.hold = (to) => {
      if (to.includes(STUCK)) {
        held++;
        return true;
      }
      return false;
    };
    await send(STUCK);
    await until(() => f.sink.heldOpen() === 1);
    f.clock.advance(20_000);
    // It gets the connection of the first, and has it for as long as this one can wait.
    await send(STUCK);
    const { draft, answer, stored } = await send();
    f.clock.advance(40_000);
    await until(() => held === 2 && f.sink.heldOpen() === 1);
    f.clock.advance(19_000);
    expect((await stored()).status).toBe("sending");
    f.clock.advance(1000);
    const { data } = await answer;
    expect(data).toMatchObject({ status: "failed", status_detail: TOO_SLOW });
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

test("1: gets its connection with seconds of its wait left: gets a full 60 s on the connection, succeeds when the server answers and ends unknown only after 60 s on the connection", async () => {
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
    // 59 s on the connection (well past the original 60 s from enqueue): still sending.
    f.clock.advance(59_000);
    expect((await stored()).status).toBe("sending");
    f.clock.advance(1000);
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
  test(`3: on a second connection when another message is cut, it keeps its own 60 s, and ${what}`, async () => {
    const { f, send } = await slow({ max_conns: 2 });
    try {
      let isIgnoring = false;
      f.endpoint.hold = (to) => to.includes(STUCK) || hasAll;
      await send(STUCK);
      await until(() => f.sink.heldOpen() === 1);
      f.clock.advance(30_000);
      f.endpoint.ignore = (verb) => !hasAll && verb === "RCPT" && (isIgnoring = true);
      const { draft, answer, stored } = await send();
      await until(() => (hasAll ? f.sink.heldOpen() === 2 : isIgnoring));
      f.clock.advance(30_000);
      await until(() => f.sink.heldOpen() === (hasAll ? 1 : 0));
      f.clock.advance(29_000);
      expect((await stored()).status).toBe("sending");
      f.clock.advance(1000);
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
    expect(result).toMatchObject({ status: "failed", status_detail: TOO_SLOW });
    expect(f.sink.messages.length).toBeGreaterThan(50);
    expect(reached(f)).toBe(0);
    expect(await lists(f, draft.thread_uuid)).toEqual(labelled("failed"));
    f.endpoint.hold = () => false;
    f.sink.release();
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
