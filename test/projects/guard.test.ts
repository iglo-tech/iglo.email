// B145b (14-projects sections 7, 14 invariants 3, 4, 7 and 15 "Rate" and "Guard", D161): the
// dispatcher runs at the effective rate, the lower of messaging.max_send_rate and SES's MaxSendRate,
// and the last-resort guard holds marketing and campaign starts while the latest snapshot leaves at
// most max(2% of Max24HourSend, effective rate × 60 s) of the quota. Each test runs an instance in
// this process on a test clock, with a stand-in for SES v2 GetAccount and a loopback SMTP sink that
// stamps receipts with the test clock. Everything is driven through the HTTP API, the sink and the
// instance's stderr; the guard's campaign lease and the queued rows' claim are read from the
// project's database, read-only, because no API shows a lease.
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInstance } from "@/projects/instance";
import { serveRouted } from "@/server/server";
import { TestClock } from "@/test/server/fixture";
import { instanceCall, instanceLogin } from "@/test/projects/admin-fixture";
import { adminCredentials, api, createApiUser, logIn } from "@/test/projects/fixture";
import { asBody } from "@/test/read-body";
import { startSink } from "@/test/tx/sink";
import { waitWall } from "@/test/wait";

const HOST = "127.0.0.1";
const GUARD = "[instance] SES quota guard: ";

interface Quota {
  max: number;
  sent: number;
  rate: number;
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }
});

const turns = async (count = 10) => {
  for (let i = 0; i < count; i++) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
};

/**
 * An instance with one project, its loops started on a test clock. `quota` is what the stand-in
 * answers and may be changed between reads; `credentials: false` saves no SES API keys.
 */
async function guarded(options: { setting: number; quota: Quota; credentials?: boolean }) {
  // Every stderr line, kept for the guard's attention lines and not printed.
  const errors = spyOn(console, "error").mockImplementation(() => {});
  cleanup.push(() => errors.mockRestore());
  const lines = () =>
    errors.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith(GUARD))
      .map((line) => line.slice(GUARD.length));
  const clock = new TestClock();
  const sink = await startSink({ clock });
  cleanup.push(() => sink.close());
  const quota = { ...options.quota };
  let reads = 0;
  /** When each read began, on the test clock: its signed `x-amz-date`, to the second. */
  const begun: Array<number> = [];
  /** How long the stand-in takes to answer, on the test clock. */
  let latency = 0;
  /** Aborted by `answerIn`: a held read answers at once instead of outliving the change. */
  let holding = new AbortController();
  const ses = Bun.serve({
    port: 0,
    hostname: HOST,
    fetch: async (request) => {
      reads++;
      const stamp = request.headers.get("x-amz-date") ?? "";
      begun.push(
        Date.parse(
          stamp.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"),
        ),
      );
      if (latency > 0) {
        await clock.sleep(latency, holding.signal).catch(() => {});
      }
      return Response.json({
        SendQuota: {
          Max24HourSend: quota.max,
          MaxSendRate: quota.rate,
          SentLast24Hours: quota.sent,
        },
        ProductionAccessEnabled: true,
        SendingEnabled: true,
      });
    },
  });
  cleanup.push(() => ses.stop(true));
  const admin = await adminCredentials();
  const dataDir = await mkdtemp(join(tmpdir(), "iglo-email-b145b-guard-"));
  registerLegacyPrimary(dataDir);
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const instance = await openInstance(
    {
      dataDir,
      rootUrl: `http://${HOST}`,
      listen: { host: HOST, port: 0 },
      seed: { admin: { user: admin.user, password: admin.password } },
      sesEndpoint: () => `http://${HOST}:${ses.port}`,
    },
    clock,
  );
  const server = serveRouted({ host: HOST, port: 0 }, (incoming, peer) =>
    instance.dispatch(incoming, peer),
  );
  instance.attach(server);
  cleanup.push(async () => {
    await Promise.allSettled(instance.stop());
    await server.stop(true);
    await instance.close();
  });
  const port = server.port!;
  const operator = (await instanceLogin(port, HOST, admin)).session!;
  const current = await instanceCall(port, HOST, operator, "GET", "/api/instance/settings");
  const { data } = asBody<{ data: Record<string, unknown> }>(await current.json());
  const smtp = asBody<Array<Record<string, unknown>>>(data.smtp).map((item, index) =>
    index === 0
      ? {
          ...item,
          enabled: true,
          host: HOST,
          port: sink.port,
          tls_type: "none",
          auth_protocol: "none",
        }
      : item,
  );
  const saved = await instanceCall(port, HOST, operator, "PUT", "/api/instance/settings", {
    ...data,
    smtp,
    "messaging.max_send_rate": options.setting,
    ...(options.credentials === false
      ? {}
      : {
          "ses.api_region": "eu-west-1",
          "ses.api_access_key_id": "AKIAIOSFODNN7EXAMPLE",
          "ses.api_secret_access_key": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        }),
  });
  expect(saved.status).toBe(200);
  const key = await createApiUser(port, HOST, await logIn(port, HOST, admin), "guard");
  let failed: unknown;
  instance.start((failure) => {
    failed = failure ?? new Error("a loop failed");
  });
  cleanup.push(() => {
    expect(failed).toBeUndefined();
  });

  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await api(port, HOST, key, method, path, body);
    if (response.status !== 200) {
      throw new Error(`${method} ${path}: ${response.status} ${response.text}`);
    }
    return asBody<{ data: T }>(JSON.parse(response.text)).data;
  };

  /** Waits until the sink has taken no message for three quiet polls. */
  const settle = async () => {
    let last = -1;
    let quiet = 0;
    while (quiet < 3) {
      await turns();
      await Bun.sleep(2);
      const now = sink.messages.length;
      quiet = now === last ? quiet + 1 : 0;
      last = now;
    }
  };
  /** Moves the clock `ms` in steps of `step`, settling after each. */
  const run = async (ms: number, step: number) => {
    for (let moved = 0; moved < ms; moved += step) {
      clock.advance(step);
      await settle();
    }
  };
  /** Steps the clock until `done`; fails when no message comes in 20 s of idle or CPU time. */
  const until = (done: () => boolean | Promise<boolean>, step: number, what: string) =>
    waitWall(
      async () => {
        await settle();
        return done();
      },
      {
        label: what,
        advance: clock.advance.bind(clock),
        step,
        progress: () => sink.messages.length,
        idleMs: 20_000,
        cpuMs: 20_000,
      },
    );

  /** A single opt-in list with `count` confirmed members; their addresses. */
  const audience = async (name: string, count: number) => {
    const list = await call<{ id: number }>("POST", "/api/lists", {
      name,
      type: "public",
      optin: "single",
    });
    const emails: Array<string> = [];
    for (let i = 0; i < count; i++) {
      const email = `${name}-${i}@example.test`;
      await call("POST", "/api/subscribers", {
        email,
        name: `${name} ${i}`,
        status: "enabled",
        lists: [list.id],
        preconfirm_subscriptions: true,
      });
      emails.push(email);
    }
    return { id: list.id, emails };
  };
  const templates = await call<Array<{ id: number; type: string }>>("GET", "/api/templates");
  const template = templates.find((item) => item.type === "tx")!.id;

  /** The send log's statuses by kind. */
  const sends = async () => {
    const page = await call<{ results: Array<{ kind: string; status: string }> }>(
      "GET",
      "/api/sends?per_page=100",
    );
    return (kind: string, status: string) =>
      page.results.filter((row) => row.kind === kind && row.status === status).length;
  };
  /** Reads the project's database, read-only: what no API shows. */
  const peek = <T>(sql: string): T => {
    const db = new Database(join(dataDir, "projects", "main", "iglo-email.db"), {
      readonly: true,
    });
    try {
      return asBody<T>(db.query(sql).get());
    } finally {
      db.close();
    }
  };
  const received = (emails: ReadonlyArray<string>) =>
    sink.messages.filter((message) => emails.includes(message.to[0] ?? "")).length;

  // The first read happens at start; wait for it to land before anything is measured.
  if (options.credentials !== false) {
    await until(
      async () =>
        reads > 0 && (await call<{ available: boolean }>("GET", "/api/sending/capacity")).available,
      0,
      "the first SES read",
    );
  }

  return {
    clock,
    sink,
    quota,
    reads: () => reads,
    /** When each read so far began, in ms on the test clock (to the second). */
    begun: () => [...begun],
    /**
     * Makes the stand-in answer each later read `ms` later on the test clock; a read it holds now
     * answers at once.
     */
    answerIn: (ms: number) => {
      latency = ms;
      holding.abort();
      holding = new AbortController();
    },
    lines,
    call,
    run,
    until,
    settle,
    audience,
    template,
    sends,
    peek,
    received,
    check: () => instanceCall(port, HOST, operator, "POST", "/api/instance/settings/ses/check", {}),
    /** The instance Settings page as the admin gets it. */
    settingsPage: async () =>
      (await instanceCall(port, HOST, operator, "GET", "/_/admin/instance/settings")).text(),
  };
}
type Guarded = Awaited<ReturnType<typeof guarded>>;

/** Async transactional sends to `emails`: rows the outbox paces through the dispatcher. */
const transactional = (f: Guarded, emails: Array<string>) =>
  f.call("POST", "/api/tx", { subscriber_emails: emails, template_id: f.template, async: true });

// --- Rate ---

test("the effective rate is SES's MaxSendRate when it is lower than the setting, and follows a new snapshot", async () => {
  // Setting 10/s, SES 2/s: two starts a second. A large quota, far from any line.
  const f = await guarded({ setting: 10, quota: { max: 1_000_000, sent: 0, rate: 2 } });
  const people = await f.audience("rate", 40);
  await transactional(f, people.emails);
  await f.run(3000, 100);
  const first = f.sink.messages.length;
  expect(first).toBeGreaterThanOrEqual(4);
  expect(first).toBeLessThanOrEqual(7);
  // A new snapshot with SES at 5/s: the dispatcher re-reads the rate at once.
  f.quota.rate = 5;
  expect((await f.check()).status).toBe(200);
  await f.run(3000, 100);
  const second = f.sink.messages.length - first;
  expect(second).toBeGreaterThanOrEqual(13);
  expect(second).toBeLessThanOrEqual(16);
  // Instance settings shows SES's rate beside the setting, and the warning while it is higher.
  const page = await f.settingsPage();
  expect(page).toContain("SES allows 5/s.");
  expect(page).toContain('data-testid="ses-rate-warning"');
  expect(page).toContain("The setting is higher than the rate SES allows: sending runs at 5/s.");
});

test("the effective rate is the setting when it is lower than SES's MaxSendRate", async () => {
  const f = await guarded({ setting: 2, quota: { max: 1_000_000, sent: 0, rate: 10 } });
  const people = await f.audience("rate", 30);
  await transactional(f, people.emails);
  await f.run(3000, 100);
  expect(f.sink.messages.length).toBeGreaterThanOrEqual(4);
  expect(f.sink.messages.length).toBeLessThanOrEqual(7);
});

// --- Guard ---

/**
 * The guard at its line: marketing rows stay queued with no claim, a running campaign keeps its
 * cursor and its heartbeat, a transactional call is delivered; three minutes of unchanged reads
 * do not lift it; a newer snapshot one above the line does, and everything is sent. One attention
 * line marks the start and one the end.
 */
async function holdAndResume(quota: Quota, line: number) {
  const atLine = quota.max - line;
  const f = await guarded({ setting: 14, quota: { ...quota, sent: atLine } });
  expect(f.lines()).toEqual([
    `holding marketing and campaign sends: ${line} of the 24-hour quota of ${quota.max} left, at or below the hold line of ${line} (snapshot read at ${f.clock.now().toISOString()})`,
  ]);
  const news = await f.audience("news", 5);
  const letter = await f.audience("letter", 5);
  const people = await f.audience("people", 1);
  await f.call("POST", "/api/tx", {
    subscriber_emails: news.emails,
    template_id: f.template,
    kind: "marketing",
    list_id: news.id,
    async: true,
  });
  const campaign = await f.call<{ id: number }>("POST", "/api/campaigns", {
    name: "Held",
    subject: "Held",
    lists: [letter.id],
    from_email: "Guard <guard@example.test>",
    content_type: "plain",
    type: "regular",
    messenger: "email",
    body: "Hello",
  });
  await f.call("PUT", `/api/campaigns/${campaign.id}/status`, { status: "running" });
  // Transactional mail is never held: a synchronous call is delivered while the guard holds.
  let answered: { sends: Array<{ status: string }> } | undefined;
  const sync = f
    .call<{ sends: Array<{ status: string }> }>("POST", "/api/tx", {
      subscriber_emails: people.emails,
      template_id: f.template,
    })
    .then((data) => {
      answered = data;
    });
  await f.until(() => answered !== undefined, 50, "the transactional call");
  await sync;
  expect(answered!.sends.map((send) => send.status)).toEqual(["sent"]);
  expect(f.received(people.emails)).toBe(1);
  // The campaign has opened: it holds its lease and waits for slots.
  await f.until(
    () =>
      f.peek<{ lease: string | null }>(`SELECT runner_lease AS lease FROM campaigns`).lease !==
      null,
    100,
    "the campaign's lease",
  );
  const leaseAt = () =>
    Date.parse(
      f.peek<{ until: string }>(`SELECT runner_lease_until AS until FROM campaigns`).until,
    );
  const cursor = () =>
    f.peek<{ cursor: number }>(`SELECT last_subscriber_id AS cursor FROM campaigns`).cursor;
  const startCursor = cursor();
  const firstLease = leaseAt();
  // Three minutes pass with the same answer from SES, read every minute: still held. SES answers
  // each read two seconds late, as a slow GetAccount may (up to its 10 s timeout): the refresh
  // counts from when a read began, so a read still begins every minute (B151, D175).
  f.answerIn(2000);
  const readsBefore = f.reads();
  await f.run(180_000, 1000);
  // A read that began in a step reaches the stand-in in real time: wait for it with the clock
  // still. Two reads began well before the last step; their gaps are checked before the third.
  const gaps = async (count: number) => {
    await f.until(() => f.reads() >= readsBefore + count, 0, `the hold's read ${count}`);
    const begun = f.begun().slice(readsBefore - 1, readsBefore + count);
    return begun.slice(1).map((at, index) => at - begun[index]!);
  };
  const [first, second] = await gaps(2);
  // The first gap counts from a read before the 1 s steps began, so it ends at the step after.
  expect(first).toBeGreaterThanOrEqual(60_000);
  expect(first).toBeLessThanOrEqual(61_000);
  expect(second).toBe(60_000);
  const third = (await gaps(3))[2];
  // The third read is held on the test clock while GetAccount's timeout runs in real time: answer
  // it now, and every later read at once, so no held read outlives the checks below.
  f.answerIn(0);
  expect(third).toBe(60_000);
  let count = await f.sends();
  expect(count("marketing", "queued")).toBe(5);
  expect(count("marketing", "sending")).toBe(0);
  expect(
    f.peek<{ claimed: number }>(
      `SELECT count(*) AS claimed FROM sends WHERE kind = 'marketing' AND claimed_until IS NOT NULL`,
    ).claimed,
  ).toBe(0);
  const held = await f.call<{ status: string; sent: number }>(
    "GET",
    `/api/campaigns/${campaign.id}`,
  );
  expect({ status: held.status, sent: held.sent }).toEqual({ status: "running", sent: 0 });
  expect(cursor()).toBe(startCursor);
  // The heartbeat renewed the lease past the three minutes.
  expect(leaseAt()).toBeGreaterThan(firstLease);
  expect(leaseAt()).toBeGreaterThan(f.clock.now().getTime());
  expect(f.received([...news.emails, ...letter.emails])).toBe(0);
  expect(f.lines()).toHaveLength(1);
  // A newer snapshot one above the line: the guard lifts, and everything held is sent.
  f.quota.sent = atLine - 1;
  await f.until(
    () => f.received([...news.emails, ...letter.emails]) === 10,
    200,
    "the held mail after the guard lifted",
  );
  expect(f.lines()).toHaveLength(2);
  expect(f.lines()[1]).toStartWith(
    `resuming marketing and campaign sends: ${line + 1} of the 24-hour quota of ${quota.max} left, above the hold line of ${line} (snapshot read at `,
  );
  await f.until(
    async () =>
      (await f.call<{ status: string }>("GET", `/api/campaigns/${campaign.id}`)).status ===
      "finished",
    200,
    "the campaign's end",
  );
  count = await f.sends();
  expect(count("marketing", "sent")).toBe(5);
  // Each message once: nothing granted before or during the hold was sent twice.
  expect(f.sink.messages).toHaveLength(11);
  expect(f.lines()).toHaveLength(2);
}

test("guard, 2% term: a 1,000,000 quota holds at 20,000 left and resumes at 20,001", async () => {
  // max(2% of 1,000,000 = 20,000, 14 × 60 = 840) = 20,000.
  await holdAndResume({ max: 1_000_000, sent: 0, rate: 14 }, 20_000);
});

test("guard, rate term: a 10,000 quota at rate 14 holds at 840 left and resumes at 841", async () => {
  // max(2% of 10,000 = 200, 14 × 60 = 840) = 840: the 2% term alone would let SES refuse mail.
  await holdAndResume({ max: 10_000, sent: 0, rate: 14 }, 840);
});

test("without SES API credentials there is no guard: marketing at the would-be line is sent", async () => {
  const f = await guarded({
    setting: 14,
    quota: { max: 10_000, sent: 9160, rate: 14 },
    credentials: false,
  });
  const news = await f.audience("news", 5);
  await f.call("POST", "/api/tx", {
    subscriber_emails: news.emails,
    template_id: f.template,
    kind: "marketing",
    list_id: news.id,
    async: true,
  });
  await f.until(() => f.received(news.emails) === 5, 200, "the marketing sends");
  expect(f.reads()).toBe(0);
  expect(f.lines()).toEqual([]);
  // Instance settings says the setting alone applies, with no forecast and no guard.
  const page = await f.settingsPage();
  expect(page).toContain("No SES API credentials are saved: the setting alone applies");
  expect(page).not.toContain("SES allows");
});

/** Async marketing sends to `audience`: rows the outbox claims only against granted slots. */
const marketing = (f: Guarded, audience: { id: number; emails: Array<string> }, async = true) =>
  f.call<{ sends: Array<{ status: string }> }>("POST", "/api/tx", {
    subscriber_emails: audience.emails,
    template_id: f.template,
    kind: "marketing",
    list_id: audience.id,
    async,
  });

test("a hold that starts with marketing sends in flight: what was granted finishes once, the rest waits", async () => {
  // B149b (B145b r1). Rate 2, a 10,000 quota: the line is max(200, 2 × 60) = 200 left.
  const f = await guarded({ setting: 2, quota: { max: 10_000, sent: 0, rate: 14 } });
  const news = await f.audience("news", 20);
  await marketing(f, news);
  await f.until(() => f.received(news.emails) >= 3, 100, "the first marketing sends");
  // The line is reached while rows are claimed and their pushes wait in granted slots.
  f.quota.sent = 9800;
  expect((await f.check()).status).toBe(200);
  expect(f.lines()).toHaveLength(1);
  const atHold = f.received(news.emails);
  await f.run(60_000, 500);
  const afterHold = f.received(news.emails);
  // Only slots granted before the hold still start: at most the 2 s horizon, 4 at rate 2.
  expect(afterHold - atHold).toBeLessThanOrEqual(4);
  await f.run(60_000, 1000);
  expect(f.received(news.emails)).toBe(afterHold);
  let count = await f.sends();
  expect(count("marketing", "sending")).toBe(0);
  expect(count("marketing", "sent")).toBe(afterHold);
  expect(count("marketing", "queued")).toBe(20 - afterHold);
  // The guard lifts: the rest is sent, and nothing that started before or during the hold twice.
  f.quota.sent = 0;
  expect((await f.check()).status).toBe(200);
  await f.until(() => f.received(news.emails) === 20, 200, "the rest after the guard lifted");
  await f.run(5000, 500);
  expect(f.sink.messages).toHaveLength(20);
  expect(new Set(f.sink.messages.map((message) => message.to[0])).size).toBe(20);
  count = await f.sends();
  expect(count("marketing", "sent")).toBe(20);
  expect(f.lines()).toHaveLength(2);
});

test("a long hold: marketing asked for three hours into it waits until the guard lifts", async () => {
  // B149b (B145b r1): a hold has no timer of its own; only a newer snapshot lifts it.
  const f = await guarded({ setting: 2, quota: { max: 10_000, sent: 9800, rate: 14 } });
  expect(f.lines()).toHaveLength(1);
  await f.run(3 * 3_600_000, 60_000);
  const late = await f.audience("late", 3);
  const sync = await f.audience("sync", 1);
  await marketing(f, late);
  // A synchronous call waits its bounded 7 s for a grant and answers its row queued.
  let answered: { sends: Array<{ status: string }> } | undefined;
  const call = marketing(f, sync, false).then((data) => {
    answered = data;
  });
  await f.until(() => answered !== undefined, 500, "the synchronous marketing call");
  await call;
  expect(answered!.sends.map((send) => send.status)).toEqual(["queued"]);
  await f.run(120_000, 1000);
  const count = await f.sends();
  expect(count("marketing", "queued")).toBe(4);
  expect(f.received([...late.emails, ...sync.emails])).toBe(0);
  expect(f.lines()).toHaveLength(1);
  f.quota.sent = 0;
  expect((await f.check()).status).toBe(200);
  await f.until(
    () => f.received([...late.emails, ...sync.emails]) === 4,
    200,
    "the held mail after the guard lifted",
  );
  expect(f.lines()).toHaveLength(2);
});
