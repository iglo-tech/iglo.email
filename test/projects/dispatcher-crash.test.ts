// B141 (14-projects sections 7, 14 invariant 3, and 15, D155): at-most-once survives the dispatcher.
// The compiled executable with 20 projects, each with 10 due marketing rows, sends at rate 1/s. The
// process is stopped mid-wait, by SIGKILL or SIGTERM, and started again. Marketing rows are claimed
// only against granted slots within the 2 s horizon, so a crash leaves `unknown` at most those two
// slots plus the message in SMTP flight, and an orderly stop leaves none that never started. After
// the restart the rate is lifted, and every other row is sent, once.
//
// B183: the first start of 20 projects, their lists and their subscribers are set up once, in an
// install that is stopped before any marketing row exists; each test starts a copy of it, with the
// sessions it was set up with, so a test pays for its own sends, stop and restart only.
//
// No wait here has a time limit (test/progress.ts). What a slow host can still change is what the
// product itself cuts off: an SMTP conversation it gives up on is `unknown`, and the sink counts it.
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
import { LAST_RESORT_MS, untilProgress, whileProgress } from "@/test/progress";
import { readJson } from "@/test/read-body";
import { outputOf } from "@/test/serve-port";
import { instanceClient } from "@/test/settings/instance-client";
import { startSink } from "@/test/tx/sink";

const PROJECTS = 20;
const ROWS = 10;
const RATE = 1;
/** After the restart: few enough messages at once that none waits long for one of the connections. */
const LIFTED_RATE = 20;
/** Granted, claimed and not started at most: the horizon's slots at RATE. */
const HORIZON_SLOTS = 2 * RATE;
const hosts = Array.from({ length: PROJECTS }, (_, i) =>
  i === 0 ? "127.0.0.1" : `p${String(i).padStart(2, "0")}.example.test`,
);

let prepared: Awaited<ReturnType<typeof prepareExecutable>>;
let admin: Credentials;
let sink: Awaited<ReturnType<typeof startSink>>;
/** Whether the sink takes messages without answering: accepted, and the sender does not know. */
let holding = false;
/** The stopped install every test copies: projects, settings, and in each project its list. */
let template: string;
const lists = new Map<string, number>();
/** One admin session on each project's host, and the instance's: a copied install knows them too. */
const sessions = new Map<string, Session>();
let instanceSession: { cookie: string; csrf: string };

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
    const port = await whileProgress(outputOf(child).port, { label: "the start names its port" });
    const health = await whileProgress(fetch(`http://127.0.0.1:${port}/health`), {
      label: "the first answer",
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

/** Stops a process and returns its exit code; one that does not end is killed and fails the test. */
async function stop({ child }: Running, signal: "SIGKILL" | "SIGTERM" = "SIGTERM") {
  child.kill(signal);
  try {
    return await whileProgress(child.exited, { label: `the exit after ${signal}` });
  } finally {
    child.kill("SIGKILL");
  }
}

/** Each project's readers. */
const emails = (p: number) =>
  Array.from({ length: ROWS }, (_, i) => `crash-${p}-${i}@example.test`);

beforeAll(async () => {
  admin = await adminCredentials();
  prepared = await prepareExecutable();
  sink = await startSink({ hold: () => holding });
  template = join(prepared.directory, "template");
  registerProjects(
    template,
    hosts.map((hostname, i) => ({
      slug: i === 0 ? "main" : `p${String(i).padStart(2, "0")}`,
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
  } finally {
    first.child.kill("SIGKILL");
  }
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
    instance.useSink(sink.port, { max_conns: 2, wait_timeout: "60s" }),
  );
  await answered("send rate", () => instance.put("messaging.max_send_rate", RATE));
  // One at a time: each checks a password at its production cost, and the server ends a request
  // that stays silent for 10 s.
  for (const host of hosts) {
    sessions.set(host, await answered(`login on ${host}`, () => logIn(port, host, admin)));
  }
  await addReaders(port);
}

/** Sets the send rate with the session of the setup. */
const setRate = (port: number, rate: number) =>
  answered("send rate", async () => {
    const response = await fetch(
      `http://127.0.0.1:${port}/api/instance/settings/messaging.max_send_rate`,
      {
        method: "PUT",
        headers: {
          cookie: instanceSession.cookie,
          "x-csrf-token": instanceSession.csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify(rate),
      },
    );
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

/** In each project, one async marketing call to all its readers. */
async function queueMarketing(port: number) {
  await Promise.all(
    hosts.map(async (host, p) => {
      const templates = await call<Array<{ id: number; type: string }>>(
        port,
        host,
        "/api/templates",
      );
      const template = templates.find((item) => item.type === "tx");
      await call(port, host, "/api/tx", {
        subscriber_emails: emails(p),
        template_id: template?.id,
        kind: "marketing",
        list_id: lists.get(host),
        async: true,
      });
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

/** Once the sink has read everything a stopped process sent it. */
const drained = () => untilProgress(() => sink.open() === 0, { label: "the sink to finish" });

async function stopMidWait(signal: "SIGKILL" | "SIGTERM", tag: string) {
  const dataDir = join(prepared.directory, `data-${tag}`);
  await cp(template, dataDir, { recursive: true });
  const [before, cutBefore] = [sink.messages.length, sink.cutShort()];
  const messages = () => sink.messages.length;
  const first = await start(dataDir);
  try {
    await step("the marketing calls", queueMarketing(first.port));
    // Stopped mid-wait: a few messages are out, and most of the rows still wait for a slot.
    await untilProgress(() => messages() >= before + 3, {
      label: "the first sends",
      progress: messages,
    });
    if (signal === "SIGKILL") {
      // Killed at the worst moment: a message is accepted, and its row does not say so yet.
      holding = true;
      await untilProgress(() => sink.heldOpen() > 0, {
        label: "a message without its answer",
        progress: messages,
      });
    }
    const code = await stop(first, signal);
    if (signal === "SIGTERM") {
      expect(code).toBe(0);
    }
  } finally {
    holding = false;
    first.child.kill("SIGKILL");
  }
  await drained();
  const unanswered = sink.release().map((message) => message.to[0]);
  const receivedBefore = new Set(sink.messages.slice(before).map((m) => m.to[0]));
  const cut = sink.cutShort() - cutBefore;

  // Started again: recovery settles every row that was claimed when the process stopped.
  const second = await start(dataDir);
  try {
    const recovered = await step("the rows after the restart", rows(second.port));
    const unknown = recovered.filter((row) => row.status === "unknown");
    // Unknown and never received: claimed, and not started, when the process stopped.
    const neverStarted = unknown.filter((row) => !receivedBefore.has(row.to_email));
    await step("the lifted rate", setRate(second.port, LIFTED_RATE));
    let final = recovered;
    await untilProgress(
      async () => {
        final = await rows(second.port);
        return final.every((row) => !["queued", "sending"].includes(row.status));
      },
      { label: "every other row to be sent", progress: messages },
    );
    expect(await stop(second)).toBe(0);
    await drained();
    const sent = final.filter((row) => row.status === "sent").map((row) => row.to_email);
    const received = sink.messages.slice(before).map((m) => m.to[0]);
    const cutLater = sink.cutShort() - cutBefore - cut;
    return { unknown, neverStarted, unanswered, cut, cutLater, sent, final, received };
  } finally {
    second.child.kill("SIGKILL");
  }
}

type Result = Awaited<ReturnType<typeof stopMidWait>>;
/** Every row is sent once, but those the stop left unknown and those whose conversation was cut. */
function expectSentOnce({ sent, final, received, unknown, cutLater }: Result) {
  expect(final.length).toBe(PROJECTS * ROWS);
  const left = final.filter((row) => row.status !== "sent");
  expect(left.filter((row) => row.status !== "unknown")).toEqual([]);
  expect(left.length).toBeGreaterThanOrEqual(unknown.length);
  expect(left.length).toBeLessThanOrEqual(unknown.length + cutLater);
  const times = new Map<string | undefined, number>();
  for (const email of received) {
    times.set(email, (times.get(email) ?? 0) + 1);
  }
  expect(sent.filter((email) => times.get(email) !== 1)).toEqual([]);
  // At most once also for the others.
  expect([...times].filter(([, count]) => count > 1)).toEqual([]);
}

test(
  "SIGKILL mid-wait leaves unknown at most the horizon's slots plus SMTP flight; the rest is sent once",
  async () => {
    const result = await stopMidWait("SIGKILL", "kill");
    // A message that was accepted before the kill is never sent again: its row says unknown.
    expect(result.unanswered.length).toBeGreaterThan(0);
    const unknown = new Set(result.unknown.map((row) => row.to_email));
    expect(result.unanswered.filter((email) => !unknown.has(email ?? ""))).toEqual([]);
    expect(result.neverStarted.length).toBeLessThanOrEqual(
      HORIZON_SLOTS + result.cut - result.unanswered.length,
    );
    // The kill cuts at most the pool's two connections; any other was cut before it.
    expect(result.unknown.length).toBeLessThanOrEqual(HORIZON_SLOTS + Math.max(2, result.cut));
    expectSentOnce(result);
  },
  LAST_RESORT_MS,
);

test(
  "SIGTERM mid-wait leaves no unknown row that never started; the rest is sent once",
  async () => {
    const result = await stopMidWait("SIGTERM", "term");
    // One whose conversation the product cut at its own limit had started.
    expect(result.neverStarted.length).toBeLessThanOrEqual(result.cut);
    expectSentOnce(result);
  },
  LAST_RESORT_MS,
);
