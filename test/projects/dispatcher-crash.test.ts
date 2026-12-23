// B141 (14-projects sections 7, 14 invariant 3, and 15, D155): at-most-once survives the dispatcher.
// The compiled executable with 20 projects, each with 30 due marketing rows, sends at rate 1/s. The
// process is stopped mid-wait, by SIGKILL or SIGTERM, and started again. Marketing rows are claimed
// only against granted slots within the 2 s horizon, so a crash leaves `unknown` at most those two
// slots plus the message in SMTP flight, and an orderly stop leaves none that never started. After
// the restart the rate is lifted, and every other row is sent, once.
//
// B183: the first start of 20 projects, their lists and their 600 subscribers are set up once, in
// an install that is stopped before any marketing row exists; each test starts a copy of it, so a
// test pays for its own sends, stop and restart only.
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
  startInstance,
} from "@/test/projects/fixture";
import type { Credentials, Session } from "@/test/projects/fixture";
import { must } from "@/invariant";
import { asBody, readJson } from "@/test/read-body";
import { instanceClient } from "@/test/settings/instance-client";
import { stopChild } from "@/test/serve-port";
import { startSink } from "@/test/tx/sink";
import { untilState } from "@/test/wait";

const PROJECTS = 20;
const ROWS = 30;
const RATE = 1;
/**
 * Each test starts the executable twice and logs in to every project twice: 7 s of CPU time, 11 s
 * on an idle 12-thread host and over 30 s on a loaded one. A wait fails when nothing moves.
 */
const LIMIT_MS = 180_000;
const STALL_MS = 20_000;
/** The 20 logins at once each check a password at its production cost. */
const ANSWER_MS = 60_000;
/** Granted, claimed and not started at most: the horizon's slots at RATE. */
const HORIZON_SLOTS = 2 * RATE;
const hosts = Array.from({ length: PROJECTS }, (_, i) =>
  i === 0 ? "127.0.0.1" : `p${String(i).padStart(2, "0")}.example.test`,
);

let prepared: Awaited<ReturnType<typeof prepareExecutable>>;
let admin: Credentials;
let sink: Awaited<ReturnType<typeof startSink>>;
/** The stopped install every test copies: projects, settings, and in each project its list. */
let template: string;
const lists = new Map<string, number>();

/** Each project's readers. */
const emails = (p: number) =>
  Array.from({ length: ROWS }, (_, i) => `crash-${p}-${i}@example.test`);

beforeAll(async () => {
  admin = await adminCredentials();
  prepared = await prepareExecutable();
  sink = await startSink();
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
  const first = await startInstance(prepared.executable, template, admin);
  try {
    const instance = await instanceSettings(first.port);
    await answered("sink settings", instance.useSink(sink.port, { max_conns: 2 }));
    await answered("send rate", instance.put("messaging.max_send_rate", RATE));
    await addReaders(first.port);
  } catch (error) {
    await first.stop();
    throw error;
  }
  // Copied only once it has stopped cleanly: its database is whole on disk.
  const stopped = await first.stop();
  if (stopped.code !== 0) {
    throw new Error(`the template install exited ${stopped.code}: ${stopped.stderr}`);
  }
}, LIMIT_MS);
afterAll(async () => {
  await sink?.close();
  await prepared?.cleanup();
});

async function json<T>(response: Response, what: string): Promise<T> {
  if (response.status !== 200) {
    throw new Error(`${what}: ${response.status} ${await response.text()}`);
  }
  return (await readJson<{ data: T }>(response)).data;
}

/** The answer to `asked`, or an error that names it: one that failed, or one that never came. */
async function answered<T>(what: string, asked: Promise<T>): Promise<T> {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => late.reject(new Error(`${what}: no answer within ${ANSWER_MS} ms`)),
    ANSWER_MS,
  );
  const named = asked.catch((error: unknown) => {
    throw new Error(`${what}: ${String(error)}`, { cause: error });
  });
  try {
    return await Promise.race([named, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** A project call under an admin session on its host. */
async function call(port: number, host: string, session: Session, path: string, body?: unknown) {
  return answered(
    `${path} on ${host}`,
    request(port, host, path, {
      method: body === undefined ? "GET" : "POST",
      headers: sessionHeaders(session),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

/** One admin session on each project's host. */
async function logInAll(port: number) {
  const sessions = await Promise.all(
    hosts.map((host) => answered(`login on ${host}`, logIn(port, host, admin))),
  );
  return new Map(hosts.map((host, p) => [host, must(sessions[p], `session on ${host}`)]));
}

/** The instance settings under the admin's session. */
function instanceSettings(port: number) {
  return answered("instance login", instanceClient(`http://127.0.0.1:${port}`, admin));
}

/** In each project, a list of ROWS confirmed readers. */
async function addReaders(port: number) {
  const sessions = await logInAll(port);
  await Promise.all(
    hosts.map(async (host, p) => {
      const session = must(sessions.get(host), `session on ${host}`);
      const list = await json<{ id: number }>(
        await call(port, host, session, "/api/lists", {
          name: "crash",
          type: "public",
          optin: "single",
        }),
        `list on ${host}`,
      );
      lists.set(host, list.id);
      const all = emails(p);
      for (let start = 0; start < ROWS; start += 10) {
        await Promise.all(
          all.slice(start, start + 10).map(async (email) =>
            json(
              await call(port, host, session, "/api/subscribers", {
                email,
                name: "Reader",
                lists: [list.id],
                preconfirm_subscriptions: true,
              }),
              `subscriber on ${host}`,
            ),
          ),
        );
      }
    }),
  );
}

/** In each project, one async marketing call to all its readers. */
async function queueMarketing(port: number, sessions: Map<string, Session>) {
  await Promise.all(
    hosts.map(async (host, p) => {
      const session = must(sessions.get(host), `session on ${host}`);
      const templates = await json<Array<{ id: number; type: string }>>(
        await call(port, host, session, "/api/templates"),
        `templates on ${host}`,
      );
      const template = templates.find((item) => item.type === "tx");
      await json(
        await call(port, host, session, "/api/tx", {
          subscriber_emails: emails(p),
          template_id: template?.id,
          kind: "marketing",
          list_id: lists.get(host),
          async: true,
        }),
        `tx on ${host}`,
      );
    }),
  );
}

/** Every marketing row of every project: its recipient and status. */
async function rows(port: number, sessions: Map<string, Session>) {
  const all: Array<{ to_email: string; status: string }> = [];
  for (const host of hosts) {
    const session = must(sessions.get(host), `session on ${host}`);
    const page = await json<{
      results: Array<{ to_email: string; status: string }>;
    }>(await call(port, host, session, "/api/sends?per_page=100"), `sends on ${host}`);
    all.push(...page.results);
  }
  return all;
}

async function stopMidWait(signal: "SIGKILL" | "SIGTERM", tag: string) {
  const dataDir = join(prepared.directory, `data-${tag}`);
  await cp(template, dataDir, { recursive: true });
  const first = await startInstance(prepared.executable, dataDir, admin);
  const before = sink.messages.length;
  await queueMarketing(first.port, await logInAll(first.port));
  // Stopped mid-wait: a few messages are out, and most of the 600 rows still wait for a slot.
  await untilState(() => sink.messages.length >= before + 3, {
    label: "the first sends",
    progress: () => String(sink.messages.length),
    stallMs: STALL_MS,
  });
  if (signal === "SIGKILL") {
    first.child.kill("SIGKILL");
    await first.child.exited;
  } else {
    // A stop cut short by SIGKILL would be the other test.
    expect(await stopChild(first.child, "SIGTERM", STALL_MS)).toBe(0);
  }
  const receivedBefore = new Set(sink.messages.slice(before).map((m) => m.to[0]));

  // Started again: recovery settles every row that was claimed when the process stopped.
  const second = await startInstance(prepared.executable, dataDir, admin);
  try {
    const sessions = await logInAll(second.port);
    const recovered = await rows(second.port, sessions);
    const unknown = recovered.filter((row) => row.status === "unknown");
    // Unknown and never received: claimed, and not started, when the process stopped.
    const neverStarted = unknown.filter((row) => !receivedBefore.has(row.to_email));
    const lifted = await instanceSettings(second.port);
    await answered("send rate", lifted.put("messaging.max_send_rate", 0));
    const expected = PROJECTS * ROWS - unknown.length;
    await untilState(
      async () =>
        (await rows(second.port, sessions)).filter((row) => row.status === "sent").length >=
        expected,
      {
        label: "every other row to be sent",
        progress: () => String(sink.messages.length),
        stallMs: STALL_MS,
      },
    );
    const final = await rows(second.port, sessions);
    const sent = final.filter((row) => row.status === "sent").map((row) => row.to_email);
    const received = sink.messages.slice(before).map((m) => m.to[0]);
    return { unknown, neverStarted, sent, final, received };
  } finally {
    await second.stop();
  }
}

test(
  "SIGKILL mid-wait leaves unknown at most the horizon's slots plus SMTP flight; the rest is sent once",
  async () => {
    const result = await stopMidWait("SIGKILL", "kill");
    expect(result.neverStarted.length).toBeLessThanOrEqual(HORIZON_SLOTS);
    // The in-flight count: at most the pool's two connections of this run.
    expect(result.unknown.length).toBeLessThanOrEqual(HORIZON_SLOTS + 2);
    expect(result.final.length).toBe(PROJECTS * ROWS);
    expect(result.sent.length + result.unknown.length).toBe(PROJECTS * ROWS);
    for (const email of result.sent) {
      expect({
        email,
        times: result.received.filter((to) => to === email).length,
      }).toEqual({
        email,
        times: 1,
      });
    }
  },
  LIMIT_MS,
);

test(
  "SIGTERM mid-wait leaves no unknown row that never started; the rest is sent once",
  async () => {
    const result = await stopMidWait("SIGTERM", "term");
    expect(result.neverStarted).toEqual([]);
    expect(result.sent.length + result.unknown.length).toBe(PROJECTS * ROWS);
    for (const email of result.sent) {
      expect({
        email,
        times: result.received.filter((to) => to === email).length,
      }).toEqual({
        email,
        times: 1,
      });
    }
    expect(asBody<number>(result.final.length)).toBe(PROJECTS * ROWS);
  },
  LIMIT_MS,
);
