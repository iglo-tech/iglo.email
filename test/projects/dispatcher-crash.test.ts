// B141 (14-projects sections 7, 14 invariant 3, and 15, D155): at-most-once survives the dispatcher.
// The compiled executable with 20 projects, each with 30 due marketing rows, sends at rate 1/s. The
// process is stopped mid-wait, by a real SIGKILL or SIGTERM, and started again. What the stopped
// process had claimed is unknown and never sent again, and with the rate lifted no other row is lost
// or sent twice.
//
// The moment of the stop is a state, not a time: the sink has accepted a message without answering,
// and its row is still claimed. Once the sink has one, the process is frozen and its database read.
// By then the product may have given up on that message, for example because the sink got no CPU for
// 30 s. Then it goes on, and a later message is taken. Else the frozen process gets the signal, so
// nothing can change in between. What it may lose is what its database had claimed, read before
// anything recovers it.
//
// How many rows may be claimed at a stop, what an orderly stop does with an answer that still comes,
// and a queue for few connections are in dispatcher-horizon.test.ts, on a test clock: here a send
// starts every second, however late this process gets to look.
//
// B183: the starts of 20 projects, their lists and their subscribers are set up once, in an
// install that holds its sending and is stopped with its rows queued; each test starts a copy of it
// without the hold, and with the sessions it was set up with, so a test pays for its own sends,
// stop and restart only.
//
// No wait here has a time limit (test/progress.ts), but the product has, on the real clock: on a slow
// host or with a slow mail server it can give up on a message, and on others with it. So this file
// asks only for what holds at any speed. A row that ends `failed` or `unknown` after the restart is
// allowed, whatever the reason: that nothing is lost without one is in dispatcher-horizon.test.ts
// and dispatcher-volume.test.ts, on a clock that stands still.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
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
import { IDLE_SECONDS } from "@/server/server";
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
/** Idle time in a wait for a send: the product gives a silent mail server 60 s before it gives up. */
const SEND_IDLE_MS = 80_000;
/** Answered before the sink holds one. */
const ANSWERED = 1;
const hosts = Array.from({ length: PROJECTS }, (_, i) =>
  i === 0 ? "127.0.0.1" : `p${String(i).padStart(2, "0")}.example.test`,
);
const slugs = hosts.map((_, i) => (i === 0 ? "main" : `p${String(i).padStart(2, "0")}`));

let prepared: Awaited<ReturnType<typeof prepareExecutable>>;
let admin: Credentials;
let sink: Awaited<ReturnType<typeof startSink>>;
/** Called with each message the sink has taken: true keeps the answer back, so it is accepted, and the sender does not know. */
let hold: (to: Array<string>) => boolean = () => false;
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
/**
 * The server closes a connection that stays silent for 10 s, so a request this process had no CPU to
 * send fails. It is asked again then, and each `ask` can be: a repeated one changes nothing.
 */
async function answered<T>(what: string, ask: (isRepeated: boolean) => Promise<T>): Promise<T> {
  asking.add(what);
  try {
    let isRepeated = false;
    let result: { value: T } | undefined;
    while (!result) {
      const asked = performance.now();
      try {
        result = { value: await ask(isRepeated) };
      } catch (error) {
        const isCut = error instanceof Error && "code" in error && error.code === "ECONNRESET";
        if (!isCut || performance.now() - asked < IDLE_SECONDS * 1000) {
          throw error;
        }
        isRepeated = true;
      }
    }
    return result.value;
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
      const health = await answered("health", () => fetch(`http://127.0.0.1:${port}/health`));
      return { port, health };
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

/** A step of the setup on the template, which then stops cleanly: its databases are whole on disk. */
async function whileRunning(work: (port: number) => Promise<void>) {
  const running = await start(template);
  try {
    await step("the setup", work(running.port));
    expect(await stop(running)).toBe(0);
  } finally {
    running.child.kill("SIGKILL");
  }
}

beforeAll(async () => {
  admin = await adminCredentials();
  prepared = await prepareExecutable();
  sink = await startSink({ hold: (to) => hold(to) });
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
  await whileRunning(setUp);
  // The queue is there before anything is sent: on a slow disk, writing it would keep the product
  // from a conversation for longer than the 60 s a message has. The hold is placed and released with
  // the product stopped, which waits only 5 s for a database that another process is writing.
  inEveryProject(template, (db) => placeRestoreHold(db, new Date().toISOString()));
  await whileRunning(queueMarketing);
  inEveryProject(template, (db) =>
    releaseRestoreHold(db, must(holdRecord(db), "a hold"), new Date().toISOString()),
  );
}, LAST_RESORT_MS);
afterAll(async () => {
  await sink?.close();
  await prepared?.cleanup();
});

/** The sink, the rate, and in each project a session and its readers. */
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
async function call<T>(
  port: number,
  host: string,
  path: string,
  body?: unknown,
  /** The answer to a repeated request when the first got through: what it asked for is there. */
  existing = 200,
) {
  return answered(`${path} on ${host}`, async (isRepeated) => {
    const response = await request(port, host, path, {
      method: body === undefined ? "GET" : "POST",
      headers: sessionHeaders(must(sessions.get(host), `session on ${host}`)),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status !== 200 && !(isRepeated && response.status === existing)) {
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
          all
            .slice(start, start + 10)
            .map(async (email) =>
              call(
                port,
                host,
                "/api/subscribers",
                { email, name: "Reader", lists: [list.id], preconfirm_subscriptions: true },
                409,
              ),
            ),
        );
      }
    }),
  );
}

/** In each project a due message to each of its readers: an async marketing call. */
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
          idempotency_key: email,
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
 * The recipients by status in the databases of a stopped or frozen process, read from a copy:
 * opening the files themselves would already recover what a kill left in them.
 */
async function rowsIn(dataDir: string) {
  const copy = `${dataDir}-read`;
  await rm(copy, { recursive: true, force: true });
  await cp(dataDir, copy, { recursive: true });
  const all = inEveryProject(copy, (db) =>
    db.query<{ to_email: string; status: string }, []>("SELECT to_email, status FROM sends").all(),
  ).flat();
  return (status: string) =>
    all
      .filter((row) => row.status === status)
      .map((row) => row.to_email)
      .sort();
}

/** The recipients recovery found claimed by a process that was gone, in a stopped process's databases. */
const interruptedIn = (dataDir: string) =>
  inEveryProject(dataDir, (db) =>
    db
      .query<{ to_email: string }, []>(
        "SELECT to_email FROM sends WHERE status = 'unknown' AND error = 'interrupted'",
      )
      .all(),
  )
    .flatMap((found) => found.map((row) => row.to_email))
    .sort();

/** Once the sink has read everything a stopped process sent it. */
const drained = () => untilProgress(() => sink.open() === 0, { label: "the sink to finish" });

/** Whether every thread of a process has stopped after SIGSTOP. */
const isFrozen = (pid: number) =>
  readdirSync(`/proc/${pid}/task`).every((thread) =>
    /\) T [^)]*$/.test(readFileSync(`/proc/${pid}/task/${thread}/stat`, "utf-8")),
  );

async function stopMidWait(signal: "SIGKILL" | "SIGTERM", tag: string) {
  const dataDir = join(prepared.directory, `data-${tag}`);
  await cp(template, dataDir, { recursive: true });
  // What a failed test before this one held back is not this one's.
  sink.release();
  const before = sink.messages.length;
  const messages = () => sink.messages.length;
  let first: Running | undefined;
  /** Accepted without an answer since the process was last frozen. */
  let held: Array<string> = [];
  /** Accepted without an answer, and given up by the product before it was frozen. */
  const skipped: Array<string> = [];
  try {
    hold = (to) => {
      if (!first || messages() < before + ANSWERED) {
        return false;
      }
      if (held.length === 0) {
        first.child.kill("SIGSTOP");
      }
      held.push(...to);
      return true;
    };
    const running = (first = await start(dataDir));
    const { child } = running;
    let isMidWait = false;
    while (!isMidWait) {
      await untilProgress(() => held.length > 0, {
        label: "a message to hold",
        progress: messages,
        idleMs: SEND_IDLE_MS,
      });
      await untilProgress(() => isFrozen(child.pid), { label: "the process to freeze" });
      const claimed = (await rowsIn(dataDir))("sending");
      isMidWait = held.some((email) => claimed.includes(email));
      if (!isMidWait) {
        held = [];
        skipped.push(...sink.release().flatMap((message) => message.to));
        child.kill("SIGCONT");
      }
    }
    child.kill(signal);
    child.kill("SIGCONT");
    const code = await exitOf(running, signal);
    if (signal === "SIGTERM") {
      expect(code).toBe(0);
    }
    // What the sink reads only now gets no answer either.
    await drained();
  } finally {
    hold = () => false;
    first?.child.kill("SIGKILL");
  }
  const unanswered = sink.release().map((message) => message.to[0] ?? "");
  const restarted = sink.messages.length;
  const rowsAtStop = await rowsIn(dataDir);
  const stopped = {
    sending: rowsAtStop("sending"),
    unknown: rowsAtStop("unknown"),
    queued: rowsAtStop("queued"),
    sent: rowsAtStop("sent"),
    failed: rowsAtStop("failed"),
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
      skipped,
      unanswered,
      stopped,
      interrupted: interruptedIn(dataDir),
      final,
      received: sink.messages.slice(before).map((m) => m.to[0] ?? ""),
      receivedLater: sink.messages.slice(restarted).map((m) => m.to[0] ?? ""),
    };
  } finally {
    second.child.kill("SIGKILL");
  }
}

type Result = Awaited<ReturnType<typeof stopMidWait>>;
/** What holds at any speed. `lost` was claimed when the process stopped. */
function expectNoneLostOrRepeated(lost: Array<string>, result: Result) {
  const { final, received, receivedLater, skipped, stopped } = result;
  const ended = (status: string) =>
    final.filter((row) => row.status === status).map((row) => row.to_email);
  expect(final.map((row) => row.to_email).sort()).toEqual(
    hosts.flatMap((_, p) => emails(p)).sort(),
  );
  expect(ended("sent").length + ended("unknown").length + ended("failed").length).toBe(
    final.length,
  );
  const times = new Map<string, number>();
  for (const email of received) {
    times.set(email, (times.get(email) ?? 0) + 1);
  }
  expect([...times].filter(([, count]) => count > 1)).toEqual([]);
  expect(ended("sent").filter((email) => !times.has(email))).toEqual([]);
  // It is proven not to have been accepted.
  expect(ended("failed").filter((email) => times.has(email))).toEqual([]);
  // The stop comes only after a message the product had not given up on. The others never got an
  // answer either, so they had ended as unknown by then.
  expect(skipped.filter((email) => !stopped.unknown.includes(email))).toEqual([]);
  // What had ended by the stop stays as it was.
  for (const status of ["sent", "failed", "unknown"] as const) {
    expect(stopped[status].filter((email) => !ended(status).includes(email))).toEqual([]);
  }
  expect(lost.filter((email) => !ended("unknown").includes(email))).toEqual([]);
  expect(lost.filter((email) => receivedLater.includes(email))).toEqual([]);
}

test(
  "SIGKILL mid-wait: exactly what the process had claimed is unknown and never sent again; the rest is not lost or sent twice",
  async () => {
    const result = await stopMidWait("SIGKILL", "kill");
    const { unanswered, stopped, interrupted } = result;
    expect(unanswered.some((email) => stopped.sending.includes(email))).toBe(true);
    const lost = [...stopped.sending, ...stopped.unknown];
    expect(unanswered.filter((email) => !lost.includes(email))).toEqual([]);
    expect(stopped.queued.length).toBeGreaterThan(0);
    expect(interrupted).toEqual(stopped.sending);
    expectNoneLostOrRepeated(lost, result);
  },
  LAST_RESORT_MS,
);

test(
  "SIGTERM mid-wait: nothing stays claimed, and the message that never got its answer is unknown and never sent again; the rest is not lost or sent twice",
  async () => {
    const result = await stopMidWait("SIGTERM", "term");
    const { unanswered, stopped, interrupted } = result;
    expect(unanswered).not.toEqual([]);
    expect(stopped.sending).toEqual([]);
    expect(unanswered.filter((email) => !stopped.unknown.includes(email))).toEqual([]);
    expect(stopped.queued.length).toBeGreaterThan(0);
    expect(interrupted).toEqual([]);
    expectNoneLostOrRepeated(stopped.unknown, result);
  },
  LAST_RESORT_MS,
);
