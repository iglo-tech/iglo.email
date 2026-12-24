// B141 (14-projects sections 7, 14 invariant 3, and 15, D155): at-most-once survives the dispatcher.
// The compiled executable with 20 projects, each with 30 due marketing rows, sends at rate 1/s. The
// process is stopped mid-wait, by a real SIGKILL or SIGTERM, and started again. What the stopped
// process had claimed is unknown and never sent again, and with the rate lifted every other row is
// sent, once.
//
// The moment of the stop is fixed by the sink, not by time. The product has one connection then, and
// the signal goes out in the turn in which the sink takes a message on it without answering. So that
// message is accepted, no other conversation is open, and the rows it may lose are known: after
// SIGKILL those the stopped process had claimed, read from its database before anything recovers
// them, and after SIGTERM that one message.
//
// How many rows may be claimed at a stop, what an orderly stop does with an answer that still comes,
// and a queue for few connections are in dispatcher-horizon.test.ts, on a test clock: here a send
// starts every second, however late this process gets to look.
//
// B183: the first start of 20 projects, their lists and their subscribers are set up once, in an
// install that holds its sending and is stopped with its rows queued; each test starts a copy of it
// without the hold, and with the sessions it was set up with, so a test pays for its own sends,
// stop and restart only.
//
// No wait here has a time limit (test/progress.ts). The product has its own, and a slow host can make
// it give up on a message. The sink never ends a conversation or refuses one, so that takes the
// shortest of them, a mail server silent for 30 s. Triggers in the databases note when each row
// changed: one that ended unsent that long after its claim is excused, and any sooner is a failure.
// Whether the connection was lost says nothing. A loss that a slow host could hide here has no such
// excuse in dispatcher-horizon.test.ts, where the client has no limit.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import {
  adminCredentials,
  logIn,
  prepareExecutable,
  registerProjects,
  request,
  sessionHeaders,
  spawnInstance,
} from "@/test/projects/fixture";
import type { Credentials, Session } from "@/test/projects/fixture";
import { must } from "@/invariant";
import { PROJECT_DATABASE, projectDirectory } from "@/projects/layout";
import { holdRecord, placeRestoreHold, releaseRestoreHold } from "@/settings/hold";
import { childCpuMs } from "@/test/cpu-time";
import { LAST_RESORT_MS, untilProgress, whileProgress } from "@/test/progress";
import { asBody, readJson } from "@/test/read-body";
import { outputOf } from "@/test/serve-port";
import { instanceClient } from "@/test/settings/instance-client";
import { startSink } from "@/test/tx/sink";

const PROJECTS = 20;
const ROWS = 30;
const RATE = 1;
/**
 * After the restart as many as the product ever has under way without a rate: none waits inside the
 * product, where it ends as `failed` after 60 s, so a slow sink only takes longer.
 */
const CONNECTIONS = 200;
/**
 * What the product waits at least for a mail server before it leaves a message unsent, less a second
 * as its timers and the notes of the rows are on different clocks.
 */
const PATIENCE_MS = 29_000;
/** Idle time in a wait for a send: the product gives a silent mail server 60 s before it gives up. */
const SEND_IDLE_MS = 80_000;
/** Answered before the sink holds one: few, as the held one has 60 s from its slot. */
const ANSWERED = 1;
const hosts = Array.from({ length: PROJECTS }, (_, i) =>
  i === 0 ? "127.0.0.1" : `p${String(i).padStart(2, "0")}.example.test`,
);
const slugs = hosts.map((_, i) => (i === 0 ? "main" : `p${String(i).padStart(2, "0")}`));

let prepared: Awaited<ReturnType<typeof prepareExecutable>>;
let admin: Credentials;
let sink: Awaited<ReturnType<typeof startSink>>;
/** Called with each message the sink has taken: true keeps the answer back, so it is accepted, and the sender does not know. */
let hold: () => boolean = () => false;
/** The stopped install every test copies: projects, settings, and in each project its list. */
let template: string;
const lists = new Map<string, number>();
/** One admin session on each project's host, and the instance's: a copied install knows them too. */
const sessions = new Map<string, Session>();
let instanceSession: { cookie: string; csrf: string };
/** The mail servers as set up, with one connection. */
let smtp: Array<Record<string, unknown>>;

/** The requests not answered yet, by name, and how many have been. */
const asking = new Set<string>();
let answers = 0;
async function answered<T>(what: string, ask: () => Promise<T>): Promise<T> {
  asking.add(what);
  try {
    return await ask();
  } catch (error) {
    throw new Error(`${what}: ${String(error)}`, { cause: error });
  } finally {
    asking.delete(what);
    answers++;
  }
}
/** The requests of one step: each answer is progress. */
const step = <T>(label: string, work: Promise<T>) =>
  whileProgress(work, {
    label,
    progress: () => answers,
    describe: () => `no answer yet: ${[...asking].slice(0, 3).join(", ") || "none asked"}`,
  });

/** The executable on `dataDir`, once it answers. */
async function start(dataDir: string) {
  const child = spawnInstance(prepared.executable, dataDir, admin);
  try {
    // A start shows nothing until it is done, so its work is the progress: its first 40 s of CPU
    // time, and 20 s more without any. One that spins is found after these 60 s, and one that hangs
    // uses too little to count.
    let named = "no port yet";
    const answer = async () => {
      const port = await outputOf(child).port;
      named = `port ${port}, no answer yet`;
      return { port, health: await fetch(`http://127.0.0.1:${port}/health`) };
    };
    const { port, health } = await whileProgress(answer(), {
      label: "the start",
      progress: () => Math.min(160, Math.floor(childCpuMs(child.pid) / 250)),
      cpuMs: 20_000,
      describe: () => named,
    });
    expect(health.status).toBe(200);
    return { child, port };
  } catch (error) {
    child.kill("SIGKILL");
    throw new Error(`${String(error)}: ${await new Response(child.stderr).text()}`, {
      cause: error,
    });
  }
}
type Running = Awaited<ReturnType<typeof start>>;

/** The exit code of a process that was told to stop; one that does not end is killed. */
async function exitOf({ child }: Running, signal: string) {
  try {
    return await whileProgress(child.exited, { label: `the exit after ${signal}` });
  } finally {
    child.kill("SIGKILL");
  }
}
function stop(running: Running) {
  running.child.kill("SIGTERM");
  return exitOf(running, "SIGTERM");
}

/** Each project's readers. */
const emails = (p: number) =>
  Array.from({ length: ROWS }, (_, i) => `crash-${p}-${i}@example.test`);

beforeAll(async () => {
  admin = await adminCredentials();
  prepared = await prepareExecutable();
  sink = await startSink({ hold: () => hold() });
  template = join(prepared.directory, "template");
  registerProjects(
    template,
    hosts.map((hostname, i) => ({
      slug: must(slugs[i], "a slug"),
      name: hostname,
      hostname,
      primary: i === 0,
    })),
  );
  const first = await start(template);
  try {
    await step("the setup", setUp(first.port));
    // Copied only once it has stopped cleanly: its database is whole on disk.
    expect(await stop(first)).toBe(0);
    inEveryProject(template, (db) => {
      releaseRestoreHold(db, must(holdRecord(db), "a hold"), new Date().toISOString());
      noteChanges(db);
    });
  } finally {
    first.child.kill("SIGKILL");
  }
}, LAST_RESORT_MS);
afterAll(async () => {
  await sink?.close();
  await prepared?.cleanup();
});

/** The sink, the rate, and in each project a session, its readers and a due message to each. */
async function setUp(port: number) {
  const instance = await answered("instance login", () =>
    instanceClient(`http://127.0.0.1:${port}`, admin),
  );
  instanceSession = instance.credentials();
  await answered("sink settings", () =>
    instance.useSink(sink.port, { max_conns: 1, wait_timeout: "60s", idle_timeout: "60s" }),
  );
  ({ smtp } = asBody<{ smtp: typeof smtp }>(await answered("settings", () => instance.read())));
  await answered("send rate", () => instance.put("messaging.max_send_rate", RATE));
  // One at a time: each checks a password at its production cost, and the server ends a request
  // that stays silent for 10 s.
  for (const host of hosts) {
    sessions.set(host, await answered(`login on ${host}`, () => logIn(port, host, admin)));
  }
  await addReaders(port);
  // The queue is there before anything is sent: on a slow disk, writing it would keep the product
  // from a conversation for longer than the 60 s a message has.
  inEveryProject(template, (db) => placeRestoreHold(db, new Date().toISOString()));
  await queueMarketing(port);
}

/** Runs `work` on each project's database in `dataDir`. */
function inEveryProject<T>(dataDir: string, work: (db: Database) => T): Array<T> {
  return slugs.map((slug) => {
    const db = new Database(join(projectDirectory(dataDir, slug), PROJECT_DATABASE));
    try {
      db.run("PRAGMA busy_timeout = 60000");
      return work(db);
    } finally {
      db.close();
    }
  });
}

/** Sets an instance setting with the session of the setup. */
const set = (port: number, key: string, value: unknown) =>
  answered(key, async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/instance/settings/${key}`, {
      method: "PUT",
      headers: {
        cookie: instanceSession.cookie,
        "x-csrf-token": instanceSession.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify(value),
    });
    if (response.status !== 200) {
      throw new Error(`${response.status} ${await response.text()}`);
    }
  });

/** The data a project call under an admin session on its host answers. */
async function call<T>(port: number, host: string, path: string, body?: unknown) {
  return answered(`${path} on ${host}`, async () => {
    const response = await request(port, host, path, {
      method: body === undefined ? "GET" : "POST",
      headers: sessionHeaders(must(sessions.get(host), `session on ${host}`)),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status !== 200) {
      throw new Error(`${response.status} ${await response.text()}`);
    }
    return (await readJson<{ data: T }>(response)).data;
  });
}

/** In each project, a list of ROWS confirmed readers. */
async function addReaders(port: number) {
  await Promise.all(
    hosts.map(async (host, p) => {
      const list = await call<{ id: number }>(port, host, "/api/lists", {
        name: "crash",
        type: "public",
        optin: "single",
      });
      lists.set(host, list.id);
      const all = emails(p);
      for (let start = 0; start < ROWS; start += 10) {
        await Promise.all(
          all.slice(start, start + 10).map(async (email) =>
            call(port, host, "/api/subscribers", {
              email,
              name: "Reader",
              lists: [list.id],
              preconfirm_subscriptions: true,
            }),
          ),
        );
      }
    }),
  );
}

/** In each project, an async marketing call to each of its readers. */
async function queueMarketing(port: number) {
  await Promise.all(
    hosts.map(async (host, p) => {
      const templates = await call<Array<{ id: number; type: string }>>(
        port,
        host,
        "/api/templates",
      );
      const template = templates.find((item) => item.type === "tx");
      for (const email of emails(p)) {
        await call(port, host, "/api/tx", {
          subscriber_emails: [email],
          template_id: template?.id,
          kind: "marketing",
          list_id: lists.get(host),
          async: true,
        });
      }
    }),
  );
}

/** Every marketing row of every project: its recipient and status. */
async function rows(port: number) {
  const all: Array<{ to_email: string; status: string }> = [];
  for (const host of hosts) {
    const page = await call<{
      results: Array<{ to_email: string; status: string }>;
    }>(port, host, "/api/sends?per_page=100");
    all.push(...page.results);
  }
  return all;
}

/**
 * The recipients with `status` in the database of every project of a stopped process, read from a
 * copy: opening the files themselves would already recover what a kill left in them.
 */
async function stoppedWith(dataDir: string, status: string) {
  const copy = `${dataDir}-read`;
  await cp(dataDir, copy, { recursive: true });
  return inEveryProject(copy, (db) =>
    db
      .query<{ to_email: string }, [string]>("SELECT to_email FROM sends WHERE status = ?")
      .all(status),
  )
    .flatMap((found) => found.map((row) => row.to_email))
    .sort();
}

/** From here on the database notes each change of a send's status, whoever makes it, and when. */
function noteChanges(db: Database) {
  db.run("CREATE TABLE test_changes (to_email TEXT, status TEXT, error TEXT, at INTEGER)");
  db.run(`CREATE TRIGGER test_note_change AFTER UPDATE OF status ON sends
    WHEN NEW.status <> OLD.status BEGIN
      INSERT INTO test_changes
      VALUES (NEW.to_email, NEW.status, NEW.error, CAST(unixepoch('subsec') * 1000 AS INTEGER));
    END`);
}

/** What the notes in the databases of a stopped process say of the messages left unsent. */
function leftUnsent(dataDir: string) {
  /** Claimed by a process that was gone at the next start. */
  const interrupted: Array<string> = [];
  /** Given up by the process that had claimed them, after it had waited as long as it does. */
  const gaveUp: Array<string> = [];
  inEveryProject(dataDir, (db) => {
    const claimed = new Map<string, number>();
    const changes = db
      .query<{ to_email: string; status: string; error: string | null; at: number }, []>(
        "SELECT * FROM test_changes ORDER BY rowid",
      )
      .all();
    for (const { to_email, status, error, at } of changes) {
      if (status === "sending") {
        claimed.set(to_email, at);
      } else if (status === "unknown" && error === "interrupted") {
        interrupted.push(to_email);
      } else if (status === "unknown" || status === "failed") {
        if (at - (claimed.get(to_email) ?? at) >= PATIENCE_MS) {
          gaveUp.push(to_email);
        }
      }
    }
  });
  return { interrupted: interrupted.sort(), gaveUp };
}

/** Once the sink has read everything a stopped process sent it. */
const drained = () => untilProgress(() => sink.open() === 0, { label: "the sink to finish" });

async function stopMidWait(signal: "SIGKILL" | "SIGTERM", tag: string) {
  const dataDir = join(prepared.directory, `data-${tag}`);
  await cp(template, dataDir, { recursive: true });
  // What a failed test before this one held back is not this one's.
  sink.release();
  const before = sink.messages.length;
  const messages = () => sink.messages.length;
  let first: Running | undefined;
  let signalled = false;
  try {
    // Stopped mid-wait: some messages are out, one is accepted, and its row does not say so yet.
    hold = () => {
      if (first && !signalled && messages() >= before + ANSWERED) {
        signalled = true;
        first.child.kill(signal);
      }
      return signalled;
    };
    first = await start(dataDir);
    await untilProgress(() => signalled, {
      label: "a message to hold",
      progress: messages,
      idleMs: SEND_IDLE_MS,
    });
    const code = await exitOf(first, signal);
    if (signal === "SIGTERM") {
      expect(code).toBe(0);
    }
  } finally {
    hold = () => false;
    first?.child.kill("SIGKILL");
  }
  await drained();
  const unanswered = sink.release().map((message) => message.to[0] ?? "");
  const stopped = {
    sending: await stoppedWith(dataDir, "sending"),
    unknown: await stoppedWith(dataDir, "unknown"),
    queued: await stoppedWith(dataDir, "queued"),
  };

  // Started again: recovery settles every row that was claimed when the process stopped.
  const second = await start(dataDir);
  try {
    await step(
      "a login after the restart",
      answered("login", () => logIn(second.port, must(hosts[0], "a host"), admin)),
    );
    const wide = smtp.map((server) => ({ ...server, max_conns: CONNECTIONS }));
    await step("the connections", set(second.port, "smtp", wide));
    await step("the lifted rate", set(second.port, "messaging.max_send_rate", 0));
    let final: Awaited<ReturnType<typeof rows>> = [];
    await untilProgress(
      async () => {
        final = await rows(second.port);
        return final.every((row) => !["queued", "sending"].includes(row.status));
      },
      { label: "every other row to be sent", progress: messages, idleMs: SEND_IDLE_MS },
    );
    expect(await stop(second)).toBe(0);
    await drained();
    return {
      unanswered,
      stopped,
      ...leftUnsent(dataDir),
      final,
      received: sink.messages.slice(before).map((m) => m.to[0] ?? ""),
    };
  } finally {
    second.child.kill("SIGKILL");
  }
}

type Result = Awaited<ReturnType<typeof stopMidWait>>;
/** `lost` stay unknown, and every other row is sent unless given up; none is received twice. */
function expectSentOnce(lost: Array<string>, { gaveUp, final, received }: Result) {
  expect(final.map((row) => row.to_email).sort()).toEqual(
    hosts.flatMap((_, p) => emails(p)).sort(),
  );
  const status = new Map(final.map((row) => [row.to_email, row.status]));
  expect(lost.filter((email) => status.get(email) !== "unknown")).toEqual([]);
  const excused = new Set([...lost, ...gaveUp]);
  expect(final.filter((row) => row.status !== "sent" && !excused.has(row.to_email))).toEqual([]);
  const times = new Map<string, number>();
  for (const email of received) {
    times.set(email, (times.get(email) ?? 0) + 1);
  }
  expect([...times].filter(([, count]) => count > 1)).toEqual([]);
  expect(final.filter((row) => row.status === "sent" && !times.has(row.to_email))).toEqual([]);
}

test(
  "SIGKILL mid-wait: what the process had claimed is unknown and never sent again; the rest is sent once",
  async () => {
    const result = await stopMidWait("SIGKILL", "kill");
    const { unanswered, stopped, interrupted, gaveUp } = result;
    expect(unanswered).toHaveLength(1);
    expect(stopped.sending).toContain(unanswered[0]!);
    expect(stopped.unknown.filter((email) => !gaveUp.includes(email))).toEqual([]);
    expect(stopped.queued.length).toBeGreaterThan(0);
    expect(interrupted).toEqual(stopped.sending);
    expectSentOnce(stopped.sending, result);
  },
  LAST_RESORT_MS,
);

test(
  "SIGTERM mid-wait: only the message that never got its answer is unknown; the rest is sent once",
  async () => {
    const result = await stopMidWait("SIGTERM", "term");
    const { unanswered, stopped, interrupted, gaveUp } = result;
    expect(unanswered).toHaveLength(1);
    expect(stopped.sending).toEqual([]);
    expect(stopped.unknown).toContain(unanswered[0]!);
    expect(
      stopped.unknown.filter((email) => !unanswered.includes(email) && !gaveUp.includes(email)),
    ).toEqual([]);
    expect(stopped.queued.length).toBeGreaterThan(0);
    expect(interrupted).toEqual([]);
    expectSentOnce(unanswered, result);
  },
  LAST_RESORT_MS,
);
