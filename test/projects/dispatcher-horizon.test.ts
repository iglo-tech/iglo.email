// B141 (14-projects sections 7 and 14 invariant 3): what a stop may leave unknown. Marketing rows are
// claimed only against slots granted within the 2 s horizon, for all projects together, so a crash
// loses at most those two at rate 1, plus the message in SMTP flight, and an orderly stop none.
//
// Three projects run in this process on a test clock, and the sink keeps its answer back: at the cut
// one send has started, exactly, however slow the host. A copy of the data directory made between
// two turns of the event loop is what a crash at that moment leaves. The rows it had claimed are read
// before the copy, so what recovery makes of them is compared with something it had no part in.
//
// The mail server has two connections, and the rate is lifted after the restart: many more messages
// are under way than it can take at once, and wait inside the product while no time passes.
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createProject, openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
import { logIn, request, sessionHeaders } from "@/test/projects/fixture";
import type { Credentials } from "@/test/projects/fixture";
import { readJson } from "@/test/read-body";
import { PROJECT_DATABASE, projectDirectory } from "@/projects/layout";
import { TestClock } from "@/test/server/fixture";
import { instanceClient } from "@/test/settings/instance-client";
import { PATIENT, withoutSocketLimits } from "@/test/tx/patient";
import { startSink } from "@/test/tx/sink";
import { watchEachTest } from "@/test/watch-test";

const ROWS = 15;
const CONNECTIONS = 2;
/** The rows a project has under way at once without a rate: one batch of its outbox. */
const BATCH = 10;
/** Two seconds of slots at one message a second. */
const HORIZON_SLOTS = 2;
const hosts = [PRIMARY, "p01.example.test", "p02.example.test"];

/** Logs in to every project and returns a call that gives its data. */
async function connect(port: number, admin: Credentials) {
  const sessions = await Promise.all(hosts.map((host) => logIn(port, host, admin)));
  return async <T>(host: number, path: string, body?: unknown) => {
    const response = await watch.named(`${path} on ${hosts[host]}`, () =>
      request(port, hosts[host]!, path, {
        method: body === undefined ? "GET" : "POST",
        headers: sessionHeaders(sessions[host]!),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    expect(response.status, path).toBe(200);
    return (await readJson<{ data: T }>(response)).data;
  };
}
type Call = Awaited<ReturnType<typeof connect>>;

/** Each project's marketing rows, by recipient. */
async function statuses(call: Call) {
  const pages = await Promise.all(
    hosts.map((_, p) =>
      call<{ results: Array<{ to_email: string; status: string }> }>(p, "/api/sends?per_page=100"),
    ),
  );
  const all = pages.flatMap((page) => page.results);
  return (status: string) =>
    all
      .filter((row) => row.status === status)
      .map((row) => row.to_email)
      .sort();
}

const clock = new TestClock();
const watch = watchEachTest({
  // While the test closes, the clock runs, so what hangs is cut.
  ending: () => {
    const running = setInterval(() => clock.advance(60_000), 100);
    return () => clearInterval(running);
  },
});

/**
 * Three projects with due rows, stopped while one message is accepted and not answered and the
 * horizon is claimed. `crash` copies the data directory at that moment; `accepted` gives the answer.
 */
async function stoppedAtHorizon() {
  let holding = true;
  const root = mkdtempSync(join(tmpdir(), "iglo-horizon-"));
  watch.cleanup("the data", () => rmSync(root, { recursive: true, force: true }));
  let arrived = 0;
  const sink = await startSink({
    hold: () => {
      arrived++;
      return holding;
    },
  });
  watch.cleanup("the mail server", () => sink.close());
  watch.cleanup("the sockets", withoutSocketLimits(sink.port));
  const [stopped, crashed] = [join(root, "stopped"), join(root, "crashed")];
  const until = (label: string, done: () => boolean | Promise<boolean>) =>
    watch.until(label, () => {
      // The loops yield through the clock between two batches; no time passes.
      clock.advance(0);
      return done();
    });
  const answer = () => {
    holding = false;
    return sink.release().map((message) => message.to[0] ?? "");
  };
  const hold = () => {
    holding = true;
  };
  const open = (dataDir: string) =>
    watch.named("the start", () => openLifecycle(clock, { dataDir, cleanup: watch.cleanup }));
  /** Reopens a data directory, lifts the rate and returns what recovery found. `lifted` runs before time passes. */
  const reopen = async (dataDir: string, lifted = async () => {}) => {
    const f = await open(dataDir);
    const call = await connect(f.port, f.admin);
    const found = await statuses(call);
    const instance = await instanceClient(`http://${PRIMARY}:${f.port}`, f.admin);
    await instance.put("messaging.max_send_rate", 0);
    await lifted();
    // The loops look again after a second. Then the time stands still, so no message runs out of it.
    clock.advance(1000);
    return { f, call, found };
  };
  /** Reopens a data directory, sends the rest and returns what recovery found and how it ended. */
  const recover = async (dataDir: string) => {
    // Sending starts with the product. No answer comes before what recovery found has been read.
    hold();
    const { f, call, found } = await reopen(dataDir);
    answer();
    let now = found;
    await until("the rest to be sent", async () => {
      now = await statuses(call);
      return now("queued").length + now("sending").length === 0;
    });
    await watch.named("the stop after the rest", () => f.close(true));
    return { found, final: now };
  };
  registerLegacyPrimary(stopped);
  const f = await open(stopped);
  const names = ["p01", "p02"];
  for (const [i, slug] of names.entries()) {
    await createProject(f, { slug, name: slug, hostname: hosts[i + 1]! });
  }
  const instance = await instanceClient(`http://${PRIMARY}:${f.port}`, f.admin);
  await instance.useSink(sink.port, { max_conns: CONNECTIONS, ...PATIENT });
  await instance.put("messaging.max_send_rate", 1);
  const call = await connect(f.port, f.admin);
  for (const p of hosts.keys()) {
    const list = await call<{ id: number }>(p, "/api/lists", {
      name: "news",
      type: "public",
      optin: "single",
    });
    const emails = Array.from({ length: ROWS }, (_, i) => `reader-${p}-${i}@example.test`);
    for (const email of emails) {
      await call(p, "/api/subscribers", {
        email,
        name: "Reader",
        lists: [list.id],
        preconfirm_subscriptions: true,
      });
    }
    const templates = await call<Array<{ id: number; type: string }>>(p, "/api/templates");
    await call(p, "/api/tx", {
      subscriber_emails: emails,
      template_id: templates.find((item) => item.type === "tx")?.id,
      kind: "marketing",
      list_id: list.id,
      async: true,
    });
  }
  let claimed: Array<string> = [];
  const claims = async () => (claimed = (await statuses(call))("sending")).length;
  await until("the horizon to fill", async () => (await claims()) >= HORIZON_SLOTS);
  // The one second to the first start. Its slot is granted again.
  clock.advance(1000);
  await until(
    "a message without its answer",
    async () => sink.heldOpen() > 0 && (await claims()) >= HORIZON_SLOTS + 1,
  );
  cpSync(stopped, crashed, { recursive: true });
  // No row was claimed or settled between that look and the copy: the slots are taken, and no time
  // has passed.
  expect((await statuses(call))("sending")).toEqual(claimed);
  return {
    f,
    sink,
    arrived: () => arrived,
    claimed,
    answer,
    hold,
    until,
    reopen,
    recover,
    stopped,
    crashed,
  };
}

const all = hosts
  .flatMap((_, p) => Array.from({ length: ROWS }, (_unused, i) => `reader-${p}-${i}@example.test`))
  .sort();
/** The recipients a stopped copy has claimed, read before anything recovers it. */
const claimedIn = (dataDir: string) =>
  ["main", "p01", "p02"]
    .flatMap((slug) => {
      const db = new Database(join(projectDirectory(dataDir, slug), PROJECT_DATABASE));
      try {
        return db
          .query<{ to_email: string }, []>("SELECT to_email FROM sends WHERE status = 'sending'")
          .all();
      } finally {
        db.close();
      }
    })
    .map((row) => row.to_email)
    .sort();
/** Turns of the event loop in which a stop that does not wait would show. */
const settle = () => Bun.sleep(250);
const receivedBy = (messages: ReadonlyArray<{ to: Array<string> }>) =>
  messages.map((m) => m.to[0] ?? "").sort();

test("a crash leaves the horizon's slots and the message in flight unknown, and nothing else", async () => {
  const { f, sink, claimed, answer, recover, crashed } = await stoppedAtHorizon();
  expect(claimed).toHaveLength(HORIZON_SLOTS + 1);
  const accepted = answer();
  expect(accepted).toHaveLength(1);
  expect(claimed).toContain(accepted[0]!);
  // The copy is the crash. The original is out of the way before it sends more.
  await watch.named("the original's stop", () => f.close(true));
  expect(receivedBy(sink.messages)).toEqual(accepted);
  const { found, final } = await recover(crashed);
  expect(found("unknown")).toEqual(claimed);
  expect(final("unknown")).toEqual(claimed);
  const rest = all.filter((email) => !claimed.includes(email));
  expect(final("sent")).toEqual(rest);
  expect(receivedBy(sink.messages)).toEqual([...accepted, ...rest].sort());
});

test("an orderly stop hands the horizon's slots back and waits 5 s for the message in flight", async () => {
  const { f, sink, answer, recover, stopped } = await stoppedAtHorizon();
  const closing = f.close(true);
  clock.advance(4900);
  await settle();
  const accepted = answer();
  await watch.named("the orderly stop", () => closing);
  expect(f.failures).toEqual([]);
  const { found, final } = await recover(stopped);
  expect(found("unknown")).toEqual([]);
  expect(found("sent")).toEqual(accepted);
  expect(final("sent")).toEqual(all);
  expect(receivedBy(sink.messages)).toEqual(all);
});

test("a message accepted without an answer when an orderly stop cuts it is never sent again", async () => {
  const { f, sink, answer, recover, stopped } = await stoppedAtHorizon();
  const closing = f.close(true);
  clock.advance(4900);
  await settle();
  clock.advance(200);
  await watch.named("the stop that cuts a message", () => closing);
  const accepted = answer();
  expect(accepted).toHaveLength(1);
  const { found, final } = await recover(stopped);
  expect(found("unknown")).toEqual(accepted);
  expect(final("unknown")).toEqual(accepted);
  expect(final("sent")).toEqual(all.filter((email) => email !== accepted[0]));
  expect(receivedBy(sink.messages)).toEqual(all);
});

/** After a crash, the rate lifted: many more messages under way than the two connections can take. */
async function queuedForConnections() {
  const at = await stoppedAtHorizon();
  const before = at.answer();
  await watch.named("the original's stop", () => at.f.close(true));
  at.hold();
  // The first messages start with the slots they had been granted. No other is older than these.
  const since = clock.now().getTime();
  const { f, call } = await at.reopen(at.crashed, () =>
    at.until("the connections to be taken", () => at.sink.heldOpen() === CONNECTIONS),
  );
  let underWay: Array<string> = [];
  // The slots granted before the rate was lifted belong to one or two projects, which ask for more
  // once these are answered. Any other has a whole batch under way.
  await at.until("a queue for the connections", async () => {
    underWay = (await statuses(call))("sending");
    return at.sink.heldOpen() >= CONNECTIONS && underWay.length > BATCH;
  });
  expect(at.sink.open()).toBe(CONNECTIONS);
  return { ...at, f, call, before, underWay, since };
}

test("a stop sends what waits for a connection when the mail server answers in time", async () => {
  const { f, sink, claimed, before, underWay, answer, recover, crashed } =
    await queuedForConnections();
  const closing = f.close(true);
  await settle();
  expect(answer()).toHaveLength(CONNECTIONS);
  await watch.named("the stop that sends its queue", () => closing);
  expect(f.failures).toEqual([]);
  const sent = receivedBy(sink.messages.slice(before.length));
  expect(underWay.filter((email) => !sent.includes(email))).toEqual([]);
  const { found, final } = await recover(crashed);
  expect(found("unknown")).toEqual(claimed);
  expect(found("sent")).toEqual(sent);
  const rest = all.filter((email) => !claimed.includes(email));
  expect(final("unknown")).toEqual(claimed);
  expect(final("sent")).toEqual(rest);
  expect(receivedBy(sink.messages)).toEqual([...before, ...rest].sort());
});

test("a stop that runs out of time hands back what waits for a connection; only what has one is unknown", async () => {
  const { f, sink, claimed, before, answer, recover, crashed } = await queuedForConnections();
  const closing = f.close(true);
  clock.advance(4900);
  await settle();
  clock.advance(200);
  await watch.named("the stop that cuts its queue", () => closing);
  expect(f.failures).toEqual([]);
  const accepted = answer();
  expect(accepted).toHaveLength(CONNECTIONS);
  const unknown = [...claimed, ...accepted].sort();
  const { found, final } = await recover(crashed);
  expect(found("unknown")).toEqual(unknown);
  expect(found("sent")).toEqual([]);
  const rest = all.filter((email) => !unknown.includes(email));
  expect(final("unknown")).toEqual(unknown);
  expect(final("sent")).toEqual(rest);
  expect(receivedBy(sink.messages)).toEqual([...before, ...accepted, ...rest].sort());
});

/**
 * The time a message has from its slot, waiting for a connection included (D49). The client's own
 * shorter limits are off here, so only the product's deadline can end one.
 */
const DEADLINE_MS = 60_000;

test("one start per second across projects: the oldest times out alone and the next two keep their slots", async () => {
  const { f, sink, arrived, answer, until, recover, stopped } = await stoppedAtHorizon();
  clock.advance(1000);
  await until("both connections in use", () => sink.heldOpen() === CONNECTIONS);
  clock.advance(1000);
  await setImmediate();
  expect(arrived()).toBe(2);
  clock.advance(DEADLINE_MS - 2000);
  await until(
    "the oldest to time out and its connection to be replaced",
    () => arrived() === 3 && sink.heldOpen() === CONNECTIONS,
  );
  const closing = f.close(true);
  const accepted = answer();
  expect(accepted).toHaveLength(3);
  await watch.named("the stop after the first deadline", () => closing);
  // The slot granted at the deadline can drain too, after the two replies.
  const sent = receivedBy(sink.messages.slice(1));
  expect(sent).toEqual(expect.arrayContaining(accepted.slice(1)));
  const { found, final } = await recover(stopped);
  expect(found("unknown")).toEqual([accepted[0]!]);
  expect(found("sent")).toEqual(sent);
  expect(found("failed")).toEqual([]);
  expect(final("unknown")).toEqual([accepted[0]!]);
  expect(final("sent")).toEqual(all.filter((email) => email !== accepted[0]));
  expect(receivedBy(sink.messages)).toEqual(all);
});

/** Many messages under way, the oldest of them for a millisecond less than it has. */
async function almostOverdue() {
  const at = await queuedForConnections();
  clock.advance(at.since + DEADLINE_MS - 1 - clock.now().getTime());
  await settle();
  const now = await statuses(at.call);
  // Not one has ended.
  expect(at.underWay.filter((email) => !now("sending").includes(email))).toEqual([]);
  expect(now("unknown")).toEqual(at.claimed);
  expect([...now("failed"), ...now("sent")]).toEqual([]);
  return at;
}

test("a message that waits just under 60 s for a connection is still sent", async () => {
  const { sink, call, claimed, before, answer, until } = await almostOverdue();
  answer();
  let now = await statuses(call);
  await until("the rest to be sent", async () => {
    now = await statuses(call);
    return now("queued").length + now("sending").length === 0;
  });
  expect(now("unknown")).toEqual(claimed);
  expect(now("sent")).toEqual(all.filter((email) => !claimed.includes(email)));
  expect(receivedBy(sink.messages)).toEqual([...before, ...now("sent")].sort());
});

test("at 60 s a message with a connection is unknown, one without goes back in the queue and is sent when the server answers", async () => {
  const { sink, call, claimed, before, underWay, answer, until } = await almostOverdue();
  // The oldest two have connections (timing out at +1 ms -> `unknown`). The next two waiters
  // started 1 s later, so they have >= 1 s left and take the replacement connections with a fresh
  // 60 s send deadline; the remaining waiters hit `wait-timeout` at +1000 ms and return to `queued`.
  clock.advance(1);
  await settle();
  clock.advance(1000);
  await settle();
  // Release the held connections: the two timed-out ones were already cut (`unknown`), the two on
  // replacement connections finish `sent`, and `finishAll` commits the `wait-timeout` requeues.
  const accepted = answer();
  expect(accepted.filter((email) => underWay.includes(email)).length).toBeGreaterThanOrEqual(
    CONNECTIONS,
  );
  let now = await statuses(call);
  await until("the timed-out connections to settle unknown and waiters to requeue", async () => {
    now = await statuses(call);
    return now("unknown").length === claimed.length + CONNECTIONS;
  });
  expect(now("failed")).toEqual([]);
  // Advance past the 1 s wait-retry backoff so every requeued message is claimed and delivered once.
  clock.advance(1000);
  await until("the rest to be sent", async () => {
    now = await statuses(call);
    return now("queued").length + now("sending").length === 0;
  });
  const unknown = now("unknown");
  expect(unknown).toHaveLength(claimed.length + CONNECTIONS);
  expect(now("failed")).toEqual([]);
  const rest = all.filter((email) => !unknown.includes(email));
  expect(now("sent")).toEqual(rest);
  expect(receivedBy(sink.messages)).toEqual(
    [...before, ...unknown.filter((email) => !claimed.includes(email)), ...rest].sort(),
  );
});

test("a crash with messages in every phase, just after a final reply, loses what was claimed and nothing else", async () => {
  const { f, sink, claimed, before, answer, hold, until, recover, crashed } =
    await queuedForConnections();
  // The replies are on their way and the product has had no turn since: nothing is settled. The other
  // rows under way, of several projects, have no connection yet or not even their turn.
  const late = `${crashed}-late`;
  const accepted = answer();
  cpSync(crashed, late, { recursive: true });
  hold();
  const lost = claimedIn(late);
  expect(accepted).toHaveLength(CONNECTIONS);
  expect(lost.filter((email) => accepted.includes(email))).toEqual(accepted.sort());
  expect(lost.length).toBeGreaterThan(BATCH);
  expect(new Set(lost.map((email) => email.split("-")[1])).size).toBeGreaterThan(1);
  // The original is out of the way, with what it still sends.
  const closing = f.close(true);
  await until("the original to have its stop cut", () => {
    clock.advance(1000);
    return sink.open() === 0;
  });
  await watch.named("the original's stop", () => closing);
  answer();
  const received = sink.messages.length;
  const { found, final } = await recover(late);
  const unknown = [...claimed, ...lost].sort();
  expect(found("unknown")).toEqual(unknown);
  expect(found("sent")).toEqual([]);
  const rest = all.filter((email) => !unknown.includes(email));
  expect(final("unknown")).toEqual(unknown);
  expect(final("sent")).toEqual(rest);
  expect(receivedBy(sink.messages.slice(received))).toEqual(rest);
  expect(receivedBy(sink.messages.slice(0, before.length))).toEqual(before);
});
