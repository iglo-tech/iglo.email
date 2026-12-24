import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeTransaction } from "@/db/transaction";
import { createPushStore } from "@/push/store";
import { instanceCall, instanceLogin } from "@/test/projects/admin-fixture";
import { PRIMARY } from "@/test/projects/lifecycle-fixture";
import { fixture, team, other, unknown, minute, message } from "@/test/intake/fixture";
import { LAST_RESORT_MS } from "@/test/progress";
import { device } from "@/test/push/fixture";

// What hangs or spins is ended, by name, by the fixture's wait.
setDefaultTimeout(LAST_RESORT_MS);

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
afterEach(() => f.close());

test("an insert failure returns 500, fetch failures leave S3 intact, a missing key and a broken row cannot stop delivery", async () => {
  f.s3.put("one");
  const db = f.instanceDb();
  db.run(
    "CREATE TRIGGER full BEFORE INSERT ON inbox_intake BEGIN SELECT RAISE(ABORT,'disk full'); END",
  );
  expect(await f.notify("one")).toBe(500);
  db.run("DROP TRIGGER full");
  db.close();
  f.s3.errors.set("GET inbound/one", "truncate");
  expect(await f.notify("one")).toBe(200);
  await f.wait(() => f.s3.calls.includes("GET inbound/one"));
  expect(await f.notify("gone")).toBe(200);
  await f.wait(async () => (await f.live.logs()).includes("SES gone disappeared"));
  expect(f.live.instance.inboxes().every((p) => !p.unread(0).unread)).toBe(true);
  expect(f.s3.has("one")).toBe(true);
  await f.restart();
  f.s3.errors.set("GET inbound/one", "AccessDenied");
  for (let i = 1; i <= 4; i++) {
    f.clock.advance(2 ** (i - 1) * minute);
    await f.wait(() => f.s3.calls.filter((c) => c === "GET inbound/one").length >= i + 1);
    // Let each failed response settle before advancing to the next backoff.
    await f.call("GET", "/health");
  }
  await f.wait(async () => (await f.live.logs()).includes("five attempts"));
  f.s3.put("two");
  expect(await f.notify("two")).toBe(200);
  await f.wait(() => !f.s3.has("two"));
  expect(f.s3.has("one")).toBe(true);
  f.s3.errors.clear();
  f.clock.advance(60 * minute);
  await f.wait(() => !f.s3.has("one"));
  expect(
    f.live.instance
      .inboxes()
      .find((p) => p.slug === "main")
      ?.unread(0).unread,
  ).toBe(2);
});

test("intake queues each notification for the project that received the copy", async () => {
  const phone = device("phone");
  const subscribed = await f.call("POST", "/api/instance/push/subscriptions", phone.subscription);
  expect(subscribed.status).toBe(200);
  f.s3.put("projects");
  expect(await f.notify("projects", [team, other])).toBe(200);
  await f.wait(() => !f.s3.has("projects"));

  // Claim the notifications before advancing the clock to the push sender's next poll.
  const db = f.instanceDb();
  try {
    const store = createPushStore(db, f.clock);
    const now = f.clock.now();
    const claims = writeTransaction(db, () =>
      store.claim(now, new Date(now.getTime() + minute), () => 2),
    );
    expect(claims.map((row) => row.project).sort()).toEqual(["alpha", "main"]);
    for (const project of f.live.instance.inboxes()) {
      const thread = project.unread(1).threads[0]!;
      const claim = claims.find((row) => row.project === project.slug);
      expect(claim?.payload).toContain(`/inbox/${project.slug}/t/${thread.uuid}`);
    }
  } finally {
    db.close();
  }
});

test("project rollback and a crash at push enqueue replay safely across both commits, delete retries do not refetch", async () => {
  const main = f.project();
  main.db.run(
    "CREATE TRIGGER full BEFORE INSERT ON inbox_messages BEGIN SELECT RAISE(ABORT,'disk full'); END",
  );
  main.db.close();
  f.s3.put("fanout");
  expect(await f.notify("fanout", [team, other])).toBe(200);
  await f.wait(() =>
    f.live.instance.inboxes().some((p) => p.slug === "alpha" && p.unread(0).unread === 1),
  );
  expect(f.s3.has("fanout")).toBe(true);
  await f.restart(() => {
    const store = f.project();
    store.db.run("DROP TRIGGER full");
    store.db.close();
    const db = f.instanceDb();
    db.run(
      "INSERT INTO push_subscriptions(uuid,endpoint,p256dh,auth,label,created_at) VALUES('device','https://push.example.org','fixture','fixture','device','2026-01-01')",
    );
    db.run(
      "CREATE TRIGGER interrupt_push BEFORE INSERT ON push_outbox BEGIN SELECT RAISE(ABORT,'disk full'); END",
    );
    db.close();
  });
  f.clock.advance(3 * minute);
  await f.wait(() => f.live.instance.inboxes().every((p) => p.unread(0).unread === 1));
  expect(f.s3.has("fanout")).toBe(true);
  f.s3.errors.set("DELETE inbound/fanout", "AccessDenied");
  await f.restart(() => {
    const db = f.instanceDb();
    db.run("DROP TRIGGER interrupt_push");
    db.close();
  });
  f.clock.advance(4 * minute);
  await f.wait(() => f.s3.calls.includes("DELETE inbound/fanout"));
  await f.wait(async () => (await f.live.logs()).includes("s3:DeleteObject"));
  expect(f.s3.has("fanout")).toBe(true);
  for (const p of f.live.instance.inboxes()) {
    expect(p.unread(1).threads[0]?.message_count).toBe(1);
  }
  const reads = f.s3.calls.filter((c) => c === "GET inbound/fanout").length;
  f.s3.errors.clear();
  await f.restart();
  await f.wait(() => !f.s3.has("fanout"));
  expect(f.s3.calls.filter((c) => c === "GET inbound/fanout")).toHaveLength(reads);
});

test("an interrupted final commit retries only the idempotent delete and shutdown cancels a stalled fetch", async () => {
  const db = f.instanceDb();
  db.run(
    "CREATE TRIGGER finish BEFORE UPDATE ON inbox_intake WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'disk full'); END",
  );
  db.close();
  f.s3.put("finished");
  expect(await f.notify("finished")).toBe(200);
  await f.wait(() => !f.s3.has("finished"));
  f.s3.put("waiting");
  f.s3.errors.set("GET inbound/waiting", "stall");
  expect(await f.notify("waiting")).toBe(200);
  await f.wait(() => f.s3.calls.includes("GET inbound/waiting"));
  await f.restart(() => {
    f.s3.errors.clear();
    const root = f.instanceDb();
    root.run("DROP TRIGGER finish");
    root.close();
  });
  f.s3.errors.clear();
  f.clock.advance(3 * minute);
  await f.wait(() => !f.s3.has("waiting"));
  expect(f.s3.calls.filter((c) => c === "GET inbound/finished")).toHaveLength(1);
  expect(f.s3.calls.filter((c) => c === "DELETE inbound/finished")).toHaveLength(2);
});

const trace = (to: string) =>
  "Return-Path: <sender@example.net>\r\nReceived: from sender.example.net\r\n by inbound-smtp.eu-west-1.amazonaws.com with SMTP id abc\r\n for <" +
  to +
  ">; Fri, 2 Jan 2026 01:00:00 +0000\r\n";

test("sweep after an outage pages past setup, preserves a hidden envelope address and ignores forged verdicts", async () => {
  f.s3.put("AMAZON_SES_SETUP_NOTIFICATION", "setup", 90);
  f.s3.put("young", message("young"), 64);
  f.s3.put(
    "forged",
    message(
      "forged",
      trace(team) +
        "X-SES-RECEIPT: example\r\nX-SES-Spam-Verdict: FAIL\r\nAuthentication-Results: amazonses.com; spf=pass\r\nCc: help@example.com, person@example.net\r\n",
    ),
    80,
  );
  f.s3.put(
    "hidden",
    message(
      "hidden",
      trace(unknown) +
        "X-SES-Spam-Verdict: PASS\r\nX-SES-Virus-Verdict: PASS\r\nAuthentication-Results: amazonses.com; spf=pass\r\n",
    ),
    80,
  );
  f.s3.put(
    "spam",
    message(
      "spam",
      trace(team) +
        "X-SES-Spam-Verdict: PASS\r\nX-SES-Virus-Verdict: PASS\r\nReceived-SPF: fail\r\nAuthentication-Results: amazonses.com; spf=fail;\r\n dmarc=fail (p=quarantine) header.from=example.net\r\n",
    ),
    80,
  );
  await f.restart();
  await f.wait(
    async () => !f.s3.has("forged") && !f.s3.has("spam") && (await f.list()).length === 1,
  );
  expect(f.s3.calls.filter((c) => c === "list").length).toBeGreaterThanOrEqual(4);
  expect(f.s3.has("young")).toBe(true);
  expect(f.s3.calls).not.toContain("GET inbound/young");
  expect(f.s3.has("hidden")).toBe(true);
  expect((await f.list())[0]?.recipients).toEqual([unknown]);
  expect(f.s3.calls).not.toContain("GET inbound/AMAZON_SES_SETUP_NOTIFICATION");
  expect(await f.notify("forged")).toBe(200);
  expect(await f.notify("hidden", [unknown, team])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  const main = f.project();
  const checks = Object.fromEntries(
    main.unread(5).threads.map((t) => [t.subject, main.thread(t.uuid)?.messages[0]?.sender_check]),
  );
  expect(checks).toEqual({ "Private forged": "unchecked", "Private hidden": "verified" });
  expect(main.threads({ view: "spam" }).threads[0]?.subject).toBe("Private spam");
  main.db.close();
  expect(
    f.live.instance
      .inboxes()
      .find((p) => p.slug === "alpha")
      ?.unread(0).unread,
  ).toBe(1);
  f.clock.advance(7 * minute);
  await f.wait(() => !f.s3.has("young"));
  expect(f.s3.calls.filter((c) => c === "GET inbound/forged")).toHaveLength(1);
  f.clock.advance(8 * 1440 * minute);
  await f.restart();
  const logs = await f.live.logs();
  expect(logs).toContain("seven days");
  expect(logs).not.toContain("sender@example.net");
  expect(logs).not.toContain("Private hidden");
});

test("SES spam, virus and DMARC policy, a parser failure and a 40 MiB source", async () => {
  const fail = { status: "FAIL" };
  for (const [id, extra] of Object.entries({
    spam: { spamVerdict: fail },
    virus: { virusVerdict: fail },
    reject: { dmarcVerdict: fail, dmarcPolicy: "reject" as const },
    quarantine: { dmarcVerdict: fail, dmarcPolicy: "quarantine" as const },
    ordinary: { dmarcVerdict: fail, dmarcPolicy: "none" as const },
  })) {
    f.s3.put(id);
    expect(await f.notify(id, [team], extra)).toBe(200);
  }
  f.s3.put("broken", "Subject: Incomplete\r\n" + "X".repeat(3 * 1024 * 1024));
  expect(await f.notify("broken")).toBe(200);
  const large = Buffer.alloc(40 * 1024 * 1024, 65);
  large.write(message("large"));
  f.s3.put("large", large);
  expect(await f.notify("large")).toBe(200);
  await f.wait(() => !f.s3.objects.size);
  const main = f.project();
  const spam = main.threads({ view: "spam" }).threads;
  expect(spam.map((t) => t.subject).sort()).toEqual([
    "Private quarantine",
    "Private reject",
    "Private spam",
    "Private virus",
  ]);
  const virus = main.thread(spam.find((t) => t.subject === "Private virus")!.uuid)!.messages[0]!;
  expect(virus.has_virus).toBe(true);
  expect(() => main.raw(virus.uuid)).toThrow();
  const inbox = main.unread(10);
  expect(inbox.unread).toBe(3);
  const full = main.thread(inbox.threads.find((t) => t.subject === "Private large")!.uuid)!
    .messages[0]!;
  expect((await new Response(main.raw(full.uuid)).bytes()).length).toBe(large.length);
  main.db.close();
});

test("an abandoned lease backs off on restart even after an outage", async () => {
  const db = f.instanceDb();
  db.run(
    "CREATE TRIGGER interrupted BEFORE UPDATE ON inbox_intake WHEN NEW.error='Retrying' BEGIN SELECT RAISE(ABORT,'disk full'); END",
  );
  db.close();
  f.s3.put("interrupted");
  f.s3.errors.set("GET inbound/interrupted", "AccessDenied");
  expect(await f.notify("interrupted")).toBe(200);
  await f.wait(async () => (await f.live.logs()).includes("lease will expire"));
  await f.restart(() => {
    const root = f.instanceDb();
    root.run("DROP TRIGGER interrupted");
    root.close();
    f.clock.advance(15 * minute);
    f.s3.errors.clear();
    f.s3.calls.length = 0;
  });
  expect(await f.live.logs()).toContain("SES interrupted was interrupted");
  f.s3.put("next");
  expect(await f.notify("next")).toBe(200);
  await f.wait(() => !f.s3.has("next"));
  expect(f.s3.has("interrupted")).toBe(true);
  f.clock.advance(minute);
  await f.wait(() => !f.s3.has("interrupted"));
});

test("a passing copy of a spam message has its own delivery", async () => {
  const raw = message("same-id");
  f.s3.put("first", raw);
  expect(await f.notify("first", [team], { spamVerdict: { status: "FAIL" } })).toBe(200);
  await f.wait(() => !f.s3.has("first"));
  f.s3.put("second", raw);
  expect(await f.notify("second", [team], { spamVerdict: { status: "PASS" } })).toBe(200);
  await f.wait(() => !f.s3.has("second"));
  const main = f.project();
  expect(main.threads({ view: "spam" }).threads).toHaveLength(1);
  expect(main.unread(1).threads[0]?.subject).toBe("Private same-id");
  main.db.close();
});

test("the sweep recovers a missing key that reappears, and configuration changes never redirect a pending delete", async () => {
  expect(await f.notify("lost")).toBe(200);
  await f.wait(async () => (await f.live.logs()).includes("SES lost disappeared"));
  f.s3.put("lost", message("lost"), 80);
  f.s3.errors.set("DELETE inbound/lost", "AccessDenied");
  f.clock.advance(6 * minute);
  await f.wait(() => f.s3.calls.includes("DELETE inbound/lost"));
  await f.set("s3_bucket", "other-mail");
  f.s3.errors.clear();
  await f.restart();
  f.clock.advance(3 * minute);
  f.s3.put("peer");
  expect(
    await f.notify("peer", [team], {
      action: { type: "S3", bucketName: "other-mail", objectKey: "inbound/peer" },
    }),
  ).toBe(200);
  await f.wait(() => !f.s3.has("peer"));
  expect(f.s3.has("lost")).toBe(true);
  await f.set("s3_bucket", "example-mail");
  f.clock.advance(4 * minute);
  await f.wait(() => !f.s3.has("lost"));
  expect(f.s3.calls.filter((c) => c === "GET inbound/lost")).toHaveLength(2);
});

test("old waiting mail gets one daily reminder with the total and a few SES IDs", async () => {
  for (let i = 1; i <= 6; i++) {
    const id = "older-" + i;
    f.s3.put(id);
    expect(await f.notify(id, [unknown])).toBe(200);
  }
  await f.wait(async () => (await f.list()).length === 6);
  const login = async () => (await instanceLogin(f.live.port, PRIMARY, f.live.admin)).session!;
  f.clock.advance(8 * 1440 * minute);
  let operator = await login();
  const logs = async () =>
    (await instanceCall(f.live.port, PRIMARY, operator, "GET", "/admin/instance/logs")).text();
  const reminders = async () => (await logs()).split("seven days").length - 1;
  await f.wait(async () => (await reminders()) > 0);
  expect(await reminders()).toBe(1);
  expect(await logs()).toContain(
    "6 messages have waited over seven days. SES IDs: older-1, older-2, older-3",
  );
  const calls = f.s3.calls.length;
  f.clock.advance(60 * minute);
  await f.wait(() => f.s3.calls.length > calls);
  expect(await reminders()).toBe(1);
  f.clock.advance(1440 * minute);
  operator = await login();
  await f.wait(async () => (await reminders()) > 1);
  expect(await reminders()).toBe(2);
});
