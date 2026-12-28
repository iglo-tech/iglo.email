// B193a: a message whose 60 s run out on a connection ends alone. Its connection is closed and
// replaced; what is being sent beside it keeps its own time, and what waits keeps waiting. Through the
// dispatcher's senders and the SMTP sink, on a test clock: only the clock ends a message here.
import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { createDispatcher } from "@/messaging/dispatcher";
import type { Dispatch, SMTPServer } from "@/messaging/email";
import { connectionsTo } from "@/test/messaging/connections";
import { sinkMessage, sinkServer } from "@/test/messaging/sender";
import { TestClock } from "@/test/server/fixture";
import { withoutSocketLimits } from "@/test/tx/patient";
import { startSink } from "@/test/tx/sink";
import { waitWall } from "@/test/wait";
import { watchEachTest } from "@/test/watch-test";

let clock = new TestClock();
const watch = watchEachTest({
  // While the test closes, the clock runs, so what a server still holds is cut.
  ending: () => {
    const running = setInterval(() => clock.advance(60_000), 100);
    return () => clearInterval(running);
  },
  idleMs: 5000,
});

/** A mail server that keeps back its final reply to every address starting with `held`. */
async function mailServer(options: { ignore?: (verb: string) => boolean; reject?: string } = {}) {
  const seen = { connections: 0, most: 0, held: 0, verbs: [] as Array<string> };
  let port = 0;
  const sink = await startSink({
    hold(to) {
      if (!to.some((address) => address.startsWith("held"))) {
        return false;
      }
      seen.held++;
      return true;
    },
    reject: (to) => to === options.reject,
    ignore: (verb) => options.ignore?.(verb) ?? false,
    answer(verb) {
      seen.verbs.push(verb);
      if (verb === "CONN") {
        seen.connections += 1;
        seen.most = Math.max(seen.most, connectionsTo(port));
      }
      return undefined;
    },
  });
  port = sink.port;
  watch.cleanup("the mail server", () => sink.close());
  watch.cleanup("the sockets", withoutSocketLimits(port));
  return {
    ...sink,
    seen,
    held: (count: number, total = count) =>
      waitWall(() => sink.heldOpen() === count && seen.held === total, {
        label: `${count} held messages still connected of ${total}`,
        describe: () => `${sink.heldOpen()} connected of ${seen.held}`,
      }),
    /** Every address it has taken a message for, sorted. */
    received: () => sink.messages.flatMap(({ to }) => to).sort(),
  };
}

function sending(servers: () => Array<SMTPServer>) {
  clock = new TestClock();
  const dispatcher = createDispatcher({ clock, smtp: servers, rate: () => 0 });
  watch.cleanup("the dispatcher", () => dispatcher.close());
  const project = () =>
    dispatcher.sender({
      rootUrl: () => "https://example.test",
      copyAllowed: () => true,
      refuse: () => {},
    });
  const sender = project();
  return {
    clock,
    dispatcher,
    project,
    send: (name: string, from = sender) => from.push(sinkMessage(`${name}@example.test`)),
  };
}
const patient = (port: number, max_conns: number): SMTPServer => ({
  ...sinkServer(port),
  max_conns,
  idle_timeout: "5m",
  wait_timeout: "5m",
});
/** `stage` of each, once all have ended. */
const stages = async (sends: Array<Dispatch>) =>
  (await Promise.all(sends.map(({ result }) => result))).map(({ stage }) => stage);
/** Let the clock's deadline promises settle before reading the outcomes. */
async function now(...sends: Array<Dispatch>) {
  const ended = sends.map(() => "pending");
  sends.forEach(({ result }, i) => void result.then(({ stage }) => (ended[i] = stage)));
  await setImmediate();
  return ended;
}

test("two connections: the stuck message ends alone, the one beside it and those that wait are sent", async () => {
  const server = await mailServer();
  const { clock, send } = sending(() => [patient(server.port, 2)]);
  const stuck = send("held-stuck");
  await server.held(1);
  clock.advance(30_000);
  const beside = send("held-beside");
  await server.held(2);
  const waiting = ["a", "b", "c"].map((name) => send(name));
  clock.advance(29_999);
  expect(await now(stuck, beside, ...waiting)).toEqual(Array(5).fill("pending"));
  clock.advance(1);
  expect(await stuck.result).toMatchObject({ status: "ambiguous", stage: "unknown" });
  expect(await stages(waiting)).toEqual(Array(3).fill("smtp-complete"));
  // It has all of its own 60 s.
  clock.advance(29_999);
  expect(await now(beside)).toEqual(["pending"]);
  server.release();
  expect((await beside.result).stage).toBe("smtp-complete");
  expect(server.received()).toEqual(
    ["a", "b", "c", "held-beside", "held-stuck"].map((name) => `${name}@example.test`),
  );
  expect(server.seen).toMatchObject({ connections: 3, most: 2 });
});

test("one connection: those that wait go out over a new one", async () => {
  const server = await mailServer();
  const { clock, send } = sending(() => [patient(server.port, 1)]);
  const stuck = send("held-stuck");
  await server.held(1);
  clock.advance(30_000);
  const waiting = ["a", "b", "c"].map((name) => send(name));
  clock.advance(30_000);
  expect((await stuck.result).stage).toBe("unknown");
  await waitWall(() => server.seen.connections >= 2, {
    label: "a replacement for the only connection",
    describe: () => `${server.seen.connections} opened, ${connectionsTo(server.port)} still open`,
  });
  expect(await stages(waiting)).toEqual(Array(3).fill("smtp-complete"));
  expect(server.received()).toEqual(["a@example.test", "b@example.test", "c@example.test"]);
  expect(server.seen).toMatchObject({ connections: 2, most: 1 });
});

test("several run out together: every connection is replaced and there are never more than max_conns", async () => {
  const server = await mailServer();
  const { clock, send } = sending(() => [patient(server.port, 4)]);
  const stuck = ["held-1", "held-2", "held-3"].map((name) => send(name));
  await server.held(3);
  clock.advance(30_000);
  const beside = send("held-beside");
  await server.held(4);
  // Three of these fill the replaced connections, so all of them are needed at once.
  const next = ["held-4", "held-5", "held-6"].map((name) => send(name));
  const last = ["a", "b"].map((name) => send(name));
  clock.advance(30_000);
  expect(await stages(stuck)).toEqual(Array(3).fill("unknown"));
  await server.held(4, 7);
  expect(await now(beside, ...next, ...last)).toEqual(Array(6).fill("pending"));
  expect(connectionsTo(server.port)).toBe(4);
  server.release();
  expect(await stages([beside, ...next, ...last])).toEqual(Array(6).fill("smtp-complete"));
  expect(server.seen).toMatchObject({ connections: 7, most: 4 });
});

test("a server that is stuck for good: connections are replaced each time, and every message ends at its own 60 s", async () => {
  const server = await mailServer();
  const { clock, send } = sending(() => [patient(server.port, 2)]);
  const sends: Array<Dispatch> = [];
  for (let round = 0; round < 6; round++) {
    sends.push(send(`held-${round}`));
    if (round < 2) {
      await server.held(round + 1);
    }
    clock.advance(10_000);
  }
  // At 60 s the first is over and the third gets its place, at 70 s the second and the fourth, which
  // then have 20 s left, and so on: all six have been on a connection.
  for (let round = 0; round < 6; round++) {
    await server.held(Math.min(2, sends.length - round - 1), Math.min(3 + round, sends.length));
    expect(await now(...sends)).toEqual(sends.map((_, i) => (i <= round ? "unknown" : "pending")));
    clock.advance(10_000);
  }
  expect(server.seen).toMatchObject({ connections: 6, most: 2 });
  const after = send("after");
  expect((await after.result).stage).toBe("smtp-complete");
});

test("messages whose time runs out together with a stuck one's have failed: they never had a connection", async () => {
  const server = await mailServer();
  const { clock, send } = sending(() => [patient(server.port, 2)]);
  const sends = ["held-1", "held-2", "a", "b", "c"].map((name) => send(name));
  await server.held(2);
  clock.advance(60_000);
  expect(await stages(sends)).toEqual(["unknown", "unknown", "local", "local", "local"]);
  expect(server.received()).toEqual([]);
});

test("a new connection goes to a message with time to use it; one with too little left takes a ready one or has failed", async () => {
  const server = await mailServer();
  const { clock, send } = sending(() => [patient(server.port, 1)]);
  const stuck = send("held-stuck");
  await server.held(1);
  clock.advance(500);
  const [late, later] = [send("late"), send("later")];
  clock.advance(400);
  const last = send("last");
  clock.advance(100);
  const next = send("held-next");
  // At 60 s these have 0.5, 0.5, 0.9 and exactly 1 s left.
  clock.advance(59_000);
  expect((await stuck.result).stage).toBe("unknown");
  await server.held(1, 2);
  expect(await now(late, later, last, next)).toEqual(Array(4).fill("pending"));
  clock.advance(500);
  expect(await stages([late, later])).toEqual(["local", "local"]);
  server.release();
  expect(await stages([next, last])).toEqual(["smtp-complete", "smtp-complete"]);
  expect(server.received()).toEqual(
    ["held-next", "held-stuck", "last"].map((name) => `${name}@example.test`),
  );
  expect(server.seen).toMatchObject({ connections: 2, most: 1 });
});

test("a changed SMTP setting: what the old one has is sent or ends at its own 60 s, and its connections close", async () => {
  const [old, next] = [await mailServer(), await mailServer()];
  let current = patient(old.port, 2);
  const { clock, send } = sending(() => [current]);
  const stuck = send("held-stuck");
  await old.held(1);
  clock.advance(30_000);
  const beside = send("held-beside");
  await old.held(2);
  const waiting = send("waiting");
  current = patient(next.port, 2);
  expect((await send("new").result).stage).toBe("smtp-complete");
  clock.advance(30_000);
  expect((await stuck.result).stage).toBe("unknown");
  expect((await waiting.result).stage).toBe("smtp-complete");
  expect(await now(beside)).toEqual(["pending"]);
  clock.advance(30_000);
  expect((await beside.result).stage).toBe("unknown");
  await waitWall(() => connectionsTo(old.port) === 0, { label: "the old connections" });
  expect(old.received()).toEqual(["waiting@example.test"]);
  expect(next.received()).toEqual(["new@example.test"]);
  expect(old.seen).toMatchObject({ connections: 3, most: 2 });
});

test("a stop after a connection was replaced ends everything in 5 s and leaves no connection", async () => {
  const server = await mailServer();
  const { clock, dispatcher, send } = sending(() => [patient(server.port, 2)]);
  const stuck = send("held-stuck");
  await server.held(1);
  clock.advance(30_000);
  const beside = send("held-beside");
  await server.held(2);
  const replacement = send("held-replacement");
  const waiting = send("waiting");
  clock.advance(30_000);
  expect((await stuck.result).stage).toBe("unknown");
  await server.held(2, 3);
  const closing = dispatcher.close();
  clock.advance(4999);
  expect(await now(beside, replacement, waiting)).toEqual(Array(3).fill("pending"));
  clock.advance(1);
  await closing;
  expect(await stages([beside, replacement, waiting])).toEqual([
    "unknown",
    "unknown",
    "not-started",
  ]);
  expect(connectionsTo(server.port)).toBe(0);
  expect(server.received()).toEqual([]);
});

test("a stop at the moment a stuck connection is replaced still ends everything", async () => {
  const server = await mailServer();
  const { clock, dispatcher, send } = sending(() => [patient(server.port, 1)]);
  const stuck = send("held-stuck");
  await server.held(1);
  clock.advance(30_000);
  const waiting = send("held-waiting");
  clock.advance(30_000);
  expect((await stuck.result).stage).toBe("unknown");
  // No turn of the event loop in between: the old connection has not finished closing.
  const closing = dispatcher.close();
  clock.advance(5000);
  await closing;
  expect((await waiting.result).stage).toBe("not-started");
  expect(server.seen.connections).toBe(1);
  expect(connectionsTo(server.port)).toBe(0);
});

test("a deleted project's stuck message ends for it in 5 s, and its connection is replaced at its 60 s", async () => {
  const server = await mailServer();
  const { clock, project, send } = sending(() => [patient(server.port, 2)]);
  const deleted = project();
  const stuck = send("held-stuck", deleted);
  await server.held(1);
  clock.advance(30_000);
  const beside = send("held-beside");
  await server.held(2);
  const handedBack = send("deleted-waiting", deleted);
  const waiting = send("waiting");
  const closing = deleted.close();
  clock.advance(5000);
  await closing;
  expect(await stages([stuck, handedBack])).toEqual(["unknown", "not-started"]);
  expect(await now(beside, waiting)).toEqual(["pending", "pending"]);
  clock.advance(25_000);
  expect((await waiting.result).stage).toBe("smtp-complete");
  server.release();
  expect((await beside.result).stage).toBe("smtp-complete");
  expect(server.received()).not.toContain("deleted-waiting@example.test");
  expect(server.seen).toMatchObject({ connections: 3, most: 2 });
});

test("a connection that never answers the reset after a refusal holds nobody up", async () => {
  const server = await mailServer({
    reject: "refused@example.test",
    ignore: (verb) => verb === "RSET",
  });
  const { send } = sending(() => [patient(server.port, 2)]);
  expect((await send("refused").result).stage).toBe("recipients");
  // No time passes, so only another connection can take it.
  expect((await send("next").result).stage).toBe("smtp-complete");
  expect(server.seen).toMatchObject({ connections: 2, most: 2 });
});

test("without a spare connection a message stays queued until the reset has finished", async () => {
  const server = await mailServer({
    reject: "refused@example.test",
    ignore: (verb) => verb === "RSET",
  });
  const { clock, send } = sending(() => [patient(server.port, 1)]);
  const refused = send("refused");
  const waiting = send("waiting");
  expect((await refused.result).stage).toBe("recipients");
  await waitWall(() => server.seen.verbs.includes("RSET"), { label: "the reset" });
  clock.advance(60_000);
  expect(await waiting.result).toMatchObject({ status: "proven-not-accepted", stage: "local" });
  expect(server.seen.connections).toBe(1);
  expect(server.received()).toEqual([]);
});

test("a successful reset wakes the queue without another push", async () => {
  const server = await mailServer({ reject: "refused@example.test" });
  const { send } = sending(() => [patient(server.port, 1)]);
  const refused = send("refused");
  const waiting = send("waiting");
  expect(await stages([refused, waiting])).toEqual(["recipients", "smtp-complete"]);
  expect(server.received()).toEqual(["waiting@example.test"]);
  expect(server.seen.connections).toBe(1);
});

for (const limit of [1, 2]) {
  test(`an unanswered QUIT after idling cannot tie up a connection (max_conns ${limit})`, async () => {
    const server = await mailServer({ ignore: (verb) => verb === "QUIT" });
    const { clock, send } = sending(() => [{ ...patient(server.port, limit), idle_timeout: "1s" }]);
    expect((await send("first").result).stage).toBe("smtp-complete");
    await waitWall(() => server.seen.verbs.includes("QUIT"), { label: "the goodbye" });
    clock.advance(1000);
    expect((await send("next").result).stage).toBe("smtp-complete");
    expect(server.seen).toMatchObject({ connections: 2, most: 1 });
    expect(connectionsTo(server.port)).toBe(1);
  });
}

test("one after the other, messages share one connection", async () => {
  const server = await mailServer({ reject: "refused@example.test" });
  const { send } = sending(() => [patient(server.port, 5)]);
  for (let i = 0; i < 20; i++) {
    expect((await send(`reader-${i}`).result).stage).toBe("smtp-complete");
  }
  expect(server.seen.connections).toBe(1);
});

test("the hundredth message retires its connection: a waiter with milliseconds left cannot open its replacement", async () => {
  const server = await mailServer();
  const { clock, send } = sending(() => [patient(server.port, 1)]);
  for (let i = 1; i < 100; i++) {
    expect((await send(`reader-${i}`).result).stage).toBe("smtp-complete");
  }
  const last = send("held-100");
  await server.held(1);
  const late = send("late");
  clock.advance(59_999);
  const fresh = send("held-fresh");
  server.release();
  expect((await last.result).stage).toBe("smtp-complete");
  await server.held(1, 2);
  expect(server.received()).not.toContain("late@example.test");
  clock.advance(1);
  expect((await late.result).stage).toBe("local");
  server.release();
  expect((await fresh.result).stage).toBe("smtp-complete");
  expect(server.seen).toMatchObject({ connections: 2, most: 1 });
});
