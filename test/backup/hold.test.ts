// The restore hold through the compiled executable, the SMTP sink and a webhook receiver. A
// restored database has lost later deliveries and later opt-outs, so it must send nothing, by any
// path, until an operator says so. docs/design/09-decisions.md (D67) names the paths.
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  admin,
  apiClient,
  buildExecutable,
  provisionAuthorization,
  removeDirectory,
  restoreInto,
  runBackup,
  startServer,
  temporaryDirectory,
} from "@/test/backup/fixture";
import type { Client, Server } from "@/test/backup/fixture";
import { createRealClock } from "@/clock";
import { fixtureEmailer } from "@/test/messaging/sender";
import { HttpError } from "@/server/response";
import { startSink } from "@/test/tx/sink";
import { asBody, readJson } from "@/test/read-body";
import { untilState } from "@/test/wait";
import { instanceClient } from "@/test/settings/instance-client";

const refused = async (response: Response) => {
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("30");
  const body = await readJson<{ message: string; code: string }>(response);
  expect(body.message).toContain("held");
  expect(body.code).toBe("held");
};

/** Longer than the campaign runner's scan and every sending loop's poll. */
const QUIET_MS = 6500;
const ACKNOWLEDGE = "--consent-reconciled";
const HOLD_HEADER = "x-iglo-email-hold";
let executable = "";
let build = "";
let base = "";
let dataDir = "";
let server: Server | undefined;
let sink: Awaited<ReturnType<typeof startSink>> | undefined;
let receiver: ReturnType<typeof Bun.serve> | undefined;
let hooks: Array<string> = [];

beforeAll(async () => {
  build = temporaryDirectory();
  executable = await buildExecutable(build);
});
afterAll(() => removeDirectory(build));
afterEach(async () => {
  await server?.stop();
  server = undefined;
  await sink?.close();
  sink = undefined;
  await receiver?.stop(true);
  receiver = undefined;
  hooks = [];
  if (base) {
    removeDirectory(base);
  }
  base = "";
});

const json = (value: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(value),
});
const put = (value: unknown): RequestInit => ({ ...json(value), method: "PUT" });
const data = async <T = unknown>(response: Response): Promise<T> => {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${response.url}: ${response.status} ${text}`);
  }
  return asBody<{ data: T }>(JSON.parse(text)).data;
};
const subjects = () => sink!.messages.map(({ data }) => /^Subject: (.*)$/m.exec(data)?.[1] ?? "");
const recipients = (subject: string) =>
  sink!.messages
    .filter(({ data }) => data.includes(`Subject: ${subject}`))
    .flatMap(({ to }) => to)
    .sort();
/** Waits for `condition`; it fails by name when `progress` (what the work moves) stops for 30 s. */
async function until(condition: () => boolean, what: string, progress: () => string) {
  await untilState(condition, {
    label: `Timed out waiting for ${what}`,
    progress,
    stallMs: 30_000,
  });
}
async function logIn(username: string, password: string) {
  const page = await fetch(`${server!.origin}/_/admin/login`);
  const cookie = page.headers.getSetCookie()[0]!.split(";")[0]!;
  const nonce = /name="nonce" value="([^"]+)"/.exec(await page.text())![1]!;
  return fetch(`${server!.origin}/_/admin/login`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ nonce, username, password, next: "/_/admin" }).toString(),
  });
}
async function resetPassword(stdin: string, ...args: Array<string>) {
  const child = Bun.spawn([executable, "reset-password", "--data-dir", dataDir, ...args], {
    env: { PATH: "" },
    stdin: Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}
const stopServer = async () => {
  await server!.stop();
  server = undefined;
};

/** A server with SMTP going to the sink and webhooks to the receiver. */
async function stack() {
  base = temporaryDirectory();
  dataDir = join(base, "data");
  // B138b layout: the primary project's uploads.
  registerLegacyPrimary(dataDir);
  mkdirSync(join(dataDir, "projects", "main", "uploads"), { recursive: true });
  sink = await startSink();
  receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      // Only a signed delivery counts: tools on the host probe local ports.
      if (request.headers.has("x-iglo-email-signature")) {
        hooks.push(await request.text());
      }
      return new Response("ok");
    },
  });
  server = await startServer(executable, dataDir);
  const authorization = await provisionAuthorization(server.origin);
  const client = apiClient(server.origin, authorization);
  // B139: SMTP and the private-target block are instance keys, changed with the instance session.
  const instance = await instanceClient(server.origin, admin);
  await instance.useSink(sink.port, { username: "", password: "", email_headers: [] });
  await instance.put("webhooks.block_private_addresses", false);
  await data(
    await client(
      "/api/webhooks",
      json({ url: `http://127.0.0.1:${receiver.port}/`, events: ["subscriber.unsubscribed"] }),
    ),
  );
  const list = await data<{ id: number }>(
    await client("/api/lists", json({ name: "News", type: "public", optin: "single" })),
  );
  const subscriber = async (name: string, lists: Array<number> = [list.id]) =>
    data<{ id: number; uuid: string }>(
      await client(
        "/api/subscribers",
        json({
          email: `${name}@example.test`,
          name,
          status: "enabled",
          lists,
          preconfirm_subscriptions: true,
        }),
      ),
    );
  return { authorization, client, list, subscriber };
}
const campaign = async (client: Client, list: number, subject: string, sendAt?: string) =>
  data<{ id: number; uuid: string }>(
    await client(
      "/api/campaigns",
      json({
        name: subject,
        subject,
        lists: [list],
        content_type: "plain",
        type: "regular",
        messenger: "email",
        body: "Body",
        ...(sendAt ? { send_at: sendAt } : {}),
      }),
    ),
  );
const backupTo = async (output: string) => {
  const result = await runBackup(executable, ["--data-dir", dataDir, "--output", output]);
  expect(result.exitCode).toBe(0);
  return result;
};
/** B144a (D158): the restored database here is the primary project's, released by its slug. */
const release = (...args: Array<string>) =>
  runBackup(executable, ["--release-hold", "--project", "main", "--data-dir", dataDir, ...args]);
const restart = async (authorization: string) => {
  server = await startServer(executable, dataDir);
  return apiClient(server.origin, authorization);
};

test("a restored install sends nothing to someone who opted out after the backup", async () => {
  const { authorization, client, list, subscriber } = await stack();
  const alice = await subscriber("alice");
  await subscriber("bob");
  // The real clock decides when it is due, and the backup must be made before that. When a slow host
  // made it later, another campaign gets twice as much; a refused request fails at once.
  const schedule = async (delayMs: number) => {
    const sendAt = Date.now() + delayMs;
    const subject = `Once only ${delayMs}`;
    const output = join(base, `backup-${delayMs}`);
    const { id, uuid } = await campaign(client, list.id, subject, new Date(sendAt).toISOString());
    await data(await client(`/api/campaigns/${id}/status`, put({ status: "scheduled" })));
    await backupTo(output);
    return { id, subject, output, uuid, sendAt, isInTime: Date.now() < sendAt };
  };
  let delayMs = 4000;
  let scheduled = await schedule(delayMs);
  while (!scheduled.isInTime) {
    delayMs *= 2;
    scheduled = await schedule(delayMs);
  }
  const { subject, output, sendAt } = scheduled;

  // Until it is due the server is rightly idle; only then does idle time tell a hang.
  await Bun.sleep(Math.max(0, sendAt - Date.now()));
  await until(
    () => recipients(subject).length === 2,
    "the campaign",
    () => recipients(subject).join(),
  );
  const unsubscribe = () =>
    fetch(`${server!.origin}/subscription/${scheduled.uuid}/${alice.uuid}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
  expect((await unsubscribe()).status).toBe(200);
  await stopServer();

  restoreInto(output, dataDir);
  await restart(authorization);
  await Bun.sleep(QUIET_MS);
  expect(recipients(subject)).toEqual(["alice@example.test", "bob@example.test"]);

  // The hold does not stop the operator putting the lost opt-out back. The restored backup predates
  // the campaign's delivery, so the campaign's link cannot pair (D126): the operator uses the API.
  const putBack = await fetch(`${server!.origin}/api/subscribers/lists`, {
    method: "PUT",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ ids: [alice.id], action: "unsubscribe", target_list_ids: [list.id] }),
  });
  expect(putBack.status).toBe(200);
  const running = await release(ACKNOWLEDGE);
  expect(running.exitCode).toBe(1);
  expect(running.stderr).toContain("stop");
  await stopServer();
  const unacknowledged = await release();
  expect(unacknowledged.exitCode).toBe(1);
  expect(unacknowledged.stderr).toContain(ACKNOWLEDGE);
  expect(
    (await runBackup(executable, ["--verify", join(dataDir, "projects", "main", "iglo-email.db")]))
      .stdout,
  ).toMatch(/Hold: held since /);

  // Released, the restored campaign goes on: only what the operator reapplied is honoured.
  const released = await release(ACKNOWLEDGE);
  expect(released.exitCode).toBe(0);
  expect(
    (await runBackup(executable, ["--verify", join(dataDir, "projects", "main", "iglo-email.db")]))
      .stdout,
  ).toMatch(/Hold: released at /);
  const restored = await restart(authorization);
  const open = await fetch(server!.health);
  expect(open.headers.get(HOLD_HEADER)).toBeNull();
  // B183: a finished campaign has sent all it ever will (the runner finishes it on the claim after
  // its last batch's sends are done), so its end replaces a second quiet window.
  let status = "";
  await untilState(
    async () => {
      status = (await data<{ status: string }>(await restored(`/api/campaigns/${scheduled.id}`)))
        .status;
      return status === "finished";
    },
    {
      label: "Timed out waiting for the released campaign to finish",
      progress: () => `${status} ${recipients(subject).join()}`,
      stallMs: 30_000,
    },
  );
  expect(recipients(subject)).toEqual([
    "alice@example.test",
    "bob@example.test",
    "bob@example.test",
  ]);
});

test("a held /health answers the same bytes, with the hold in a header", async () => {
  const { authorization } = await stack();
  const plain = await fetch(server!.health);
  const before = await plain.text();
  expect(plain.headers.get(HOLD_HEADER)).toBeNull();
  const output = join(base, "backup");
  await backupTo(output);
  await stopServer();
  restoreInto(output, dataDir);
  await restart(authorization);

  const held = await fetch(server!.health);
  expect(held.status).toBe(200);
  expect(held.headers.get("content-type")).toBe(plain.headers.get("content-type"));
  expect(await held.text()).toBe(before);
  const since = held.headers.get(HOLD_HEADER);
  expect((await runBackup(executable, ["--verify", output])).stdout).toContain(
    `Hold: held since ${since};`,
  );
});

test("a locked-out operator resets a password on a stopped, held install", async () => {
  const { authorization, client } = await stack();
  await data(
    await client(
      "/api/users",
      json({
        username: "second-admin",
        email: "second@example.test",
        name: "Second",
        password: admin.password,
        password_login: true,
        type: "user",
        status: "enabled",
        user_role_id: 1,
      }),
    ),
  );
  const session = await logIn(admin.user, admin.password);
  expect(session.status).toBe(302);
  const cookies = session.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const signedIn = () =>
    fetch(`${server!.origin}/_/admin`, { headers: { cookie: cookies }, redirect: "manual" });
  expect((await signedIn()).status).toBe(200);
  const output = join(base, "backup");
  await backupTo(output);
  await stopServer();
  restoreInto(output, dataDir);
  const seeded = new Database(join(dataDir, "projects", "main", "iglo-email.db"));
  seeded
    .query("UPDATE users SET twofa_type = 'totp', twofa_key = ? WHERE username = 'second-admin'")
    .run("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP");
  seeded.close();
  const fresh = "a-new-password-of-the-operator";

  // A running server, a bad password, an unknown user and a password on the command line.
  await restart(authorization);
  const running = await resetPassword(`${fresh}\n`, "--user", admin.user);
  expect(running.exitCode).toBe(1);
  expect(running.stderr).toContain("stop");
  await stopServer();
  const short = await resetPassword("short\n", "--user", admin.user);
  expect(short.exitCode).toBe(1);
  expect(short.stderr).toContain("8");
  const unknown = await resetPassword(`${fresh}\n`, "--user", "nobody");
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stderr).toContain("nobody");
  expect((await resetPassword(fresh, "--password", fresh)).exitCode).toBe(1);
  expect((await resetPassword(fresh)).exitCode).toBe(1);

  const reset = await resetPassword(`${fresh}\n`, "--user", admin.user);
  expect(reset.stderr).toBe("");
  expect(reset.exitCode).toBe(0);
  expect(reset.stdout).not.toContain(fresh);
  const second = await resetPassword(`${fresh}\r\n`, "--user", "second-admin");
  expect(second.exitCode).toBe(0);

  const verified = await runBackup(executable, [
    "--verify",
    join(dataDir, "projects", "main", "iglo-email.db"),
  ]);
  expect(verified.stdout).toMatch(/Hold: held since /);
  await restart(authorization);
  expect((await fetch(server!.health)).headers.get(HOLD_HEADER)).not.toBeNull();
  expect((await signedIn()).status).not.toBe(200);
  expect((await logIn(admin.user, admin.password)).status).toBe(200);
  const entered = await logIn(admin.user, fresh);
  expect(entered.status).toBe(302);
  expect(entered.headers.get("location")).toBe("/_/admin");
  const challenged = await logIn("second-admin", fresh);
  expect(challenged.status).toBe(302);
  expect(challenged.headers.get("location")).toStartWith("/_/admin/login/twofa?");
  expect(challenged.headers.getSetCookie().join()).not.toContain("session=");
  expect(sink!.messages).toEqual([]);
});

test("while held every path is stopped, what was queued stays, and a refusal still lands", async () => {
  const { authorization, client, list, subscriber } = await stack();
  const reader = await subscriber("reader");
  const leaver = await subscriber("leaver");
  const doubleList = await data<{ id: number }>(
    await client("/api/lists", json({ name: "Confirmed", type: "public", optin: "double" })),
  );
  const template = await data<{ id: number }>(
    await client(
      "/api/templates",
      json({ name: "Step", type: "tx", subject: "Tx subject", body: "<p>Tx body</p>" }),
    ),
  );
  const sequence = await data<{ id: number }>(
    await client(
      "/api/sequences",
      json({
        name: "Welcome",
        status: "active",
        reentry: "never",
        trigger: { event: "joined" },
        steps: [{ wait: "PT0S", kind: "transactional", template_id: template.id }],
      }),
    ),
  );
  const sent = await data<{ sends: Array<{ id: number }> }>(
    await client(
      "/api/tx",
      json({ subscriber_id: reader.id, template_id: template.id, subject: "Before" }),
    ),
  );
  await until(
    () => subjects().includes("Before"),
    "the send before the backup",
    () => subjects().join(),
  );
  // B123 (D126): the export pairs the reader through a marketing send made before the hold. The
  // list is one the reader is not on, so the send is skipped and mails nothing.
  const unpaired = await data<{ id: number }>(
    await client("/api/lists", json({ name: "Paired", type: "public", optin: "single" })),
  );
  const pairing = await data<{ sends: Array<{ id: number }> }>(
    await client(
      "/api/tx",
      json({
        subscriber_id: reader.id,
        template_id: template.id,
        kind: "marketing",
        list_id: unpaired.id,
      }),
    ),
  );
  const pairedSend = await data<{ uuid: string }>(
    await client(`/api/sends/${pairing.sends[0]!.id}`),
  );
  const exportPath = `/m/${pairedSend.uuid}/export/${reader.uuid}`;
  // B123 (D126): the leaver's one-click pairs through a marketing send to them, made and delivered
  // before the hold; a held campaign has delivered nothing to anyone.
  const leaverSend = await data<{ sends: Array<{ id: number }> }>(
    await client(
      "/api/tx",
      json({
        subscriber_id: leaver.id,
        template_id: template.id,
        kind: "marketing",
        list_id: list.id,
      }),
    ),
  );
  const leaverSendId = leaverSend.sends[0]!.id;
  let leaverSendRow = await data<{ status: string; uuid: string }>(
    await client(`/api/sends/${leaverSendId}`),
  );
  await untilState(
    async () => {
      leaverSendRow = await data<{ status: string; uuid: string }>(
        await client(`/api/sends/${leaverSendId}`),
      );
      return leaverSendRow.status === "sent";
    },
    {
      label: "the leaver's send",
      progress: () => leaverSendRow.status,
      stallMs: 30_000,
      intervalMs: 25,
    },
  );
  expect(leaverSendRow.status).toBe("sent");
  const leaverSendUuid = leaverSendRow.uuid;
  const running = await campaign(client, list.id, "Was running");
  const paused = await campaign(client, list.id, "Was paused");
  const admin = await data<{ total: number }>(await client("/api/subscribers?per_page=1"));
  expect(admin.total).toBe(2);
  const output = join(base, "backup");
  await backupTo(output);
  await stopServer();
  restoreInto(output, dataDir);
  // A campaign the snapshot caught running.
  const seeded = new Database(join(dataDir, "projects", "main", "iglo-email.db"));
  seeded.query("UPDATE campaigns SET status = 'running' WHERE id = ?").run(running.id);
  seeded.close();
  const before = sink!.messages.length;
  const held = await restart(authorization);

  // Each path that hands a message to the emailer. A refused one says so and leaves no row.
  const tx = { subscriber_id: reader.id, template_id: template.id };
  await refused(await held("/api/tx", json(tx)));
  await refused(await held(`/api/sends/${sent.sends[0]!.id}/resend`, { method: "POST" }));
  await refused(
    await held(
      `/api/campaigns/${paused.id}/test`,
      json({ ...paused, lists: [list.id], subscribers: ["reader@example.test"] }),
    ),
  );
  await refused(await held(`/api/campaigns/${paused.id}/status`, put({ status: "running" })));
  await refused(
    await held(
      "/api/settings/smtp/test",
      json({
        email: "reader@example.test",
        host: "127.0.0.1",
        port: sink!.port,
        auth_protocol: "none",
        tls_type: "none",
        max_conns: 1,
      }),
    ),
  );
  await refused(await held(`/api/subscribers/${reader.id}/optin`, { method: "POST" }));
  await refused(
    await held(
      "/api/enrollments",
      json({ sequence_id: sequence.id, subscriber_id: reader.id, test: true }),
    ),
  );
  const forgot = await fetch(`${server!.origin}/_/admin/forgot`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "email=admin%40example.test",
  });
  expect(forgot.status).toBe(503);
  // The HTML 503s of a hold send Retry-After too (D138), as the API's do.
  expect(forgot.headers.get("Retry-After")).toBe("30");
  const exported = await fetch(`${server!.origin}${exportPath}`, {
    method: "POST",
  });
  expect(exported.status).toBe(503);
  expect(exported.headers.get("Retry-After")).toBe("30");

  // These are accepted and wait: queued rows, a due sequence step, opt-in mail and a webhook.
  await data(await held("/api/tx", json({ ...tx, subject: "Queued", async: true })));
  await data(
    await held(
      "/api/tx",
      json({
        ...tx,
        subject: "Queued marketing",
        kind: "marketing",
        list_id: list.id,
        async: true,
      }),
    ),
  );
  await data(
    await held(
      "/api/subscriber-events",
      json({ name: "joined", subscriber: { email: "reader@example.test" }, data: {} }),
    ),
  );
  await data(
    await held(
      "/api/subscribers",
      json({ email: "confirm@example.test", name: "c", status: "enabled", lists: [doubleList.id] }),
    ),
  );

  // Reading, consent and paused work go on.
  expect((await held("/api/campaigns")).status).toBe(200);
  const leaving = await fetch(`${server!.origin}/m/${leaverSendUuid}/unsubscribe/${leaver.uuid}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "List-Unsubscribe=One-Click",
  });
  expect(leaving.status).toBe(200);
  const left = await data<{ lists: Array<{ subscription_status: string }> }>(
    await held(`/api/subscribers/${leaver.id}`),
  );
  expect(left.lists.map(({ subscription_status }) => subscription_status)).toEqual([
    "unsubscribed",
  ]);

  // The settings API can neither see nor clear a hold.
  const settings = await data<Record<string, any>>(await held("/api/settings"));
  expect(JSON.stringify(settings)).not.toContain("restore.hold");
  // B139 (D154): a key that is no project setting is a 400 that names it, and nothing is written.
  const clearing = await held("/api/settings", put({ ...settings, "restore.hold": null }));
  expect(clearing.status).toBe(400);
  expect(await clearing.text()).toContain("restore.hold");

  await Bun.sleep(QUIET_MS);
  expect(sink!.messages.length).toBe(before);
  expect(hooks).toEqual([]);

  const health = await fetch(server!.health);
  expect(await health.json()).toEqual({ data: true });
  const since = health.headers.get(HOLD_HEADER);
  expect(since).not.toBeNull();
  const login = await held("/_/admin");
  expect(await login.text()).toContain("restore-hold");

  // Nothing was marked failed.
  const queued = await data<{ total: number }>(await held("/api/sends?status=queued"));
  expect(queued.total).toBeGreaterThanOrEqual(2);
  expect((await data<{ total: number }>(await held("/api/sends?status=failed"))).total).toBe(0);

  // A backup of a held install is held too, since the same moment.
  const second = join(base, "second");
  await backupTo(second);
  const report = await runBackup(executable, ["--verify", second]);
  expect(report.stdout).toContain(`Hold: held since ${since}`);
  await stopServer();

  // A release lets the waiting work go, and the refused requests left nothing behind.
  expect((await release(ACKNOWLEDGE)).exitCode).toBe(0);
  await restart(authorization);
  await until(
    () => ["Queued", "Queued marketing"].every((subject) => subjects().includes(subject)),
    "the queued sends",
    () => subjects().join(),
  );
  await until(
    () => subjects().includes("Tx subject"),
    "the sequence step",
    () => subjects().join(),
  );
  await until(
    () => hooks.length > 0,
    "the webhook",
    () => String(hooks.length),
  );
  await until(
    () => sink!.messages.some(({ to }) => to.includes("confirm@example.test")),
    "opt-in",
    () => String(sink!.messages.length),
  );
  expect(readdirSync(join(dataDir, "projects", "main"))).toContain("iglo-email.db");
});

test("the emailer's last gate refuses a push and a test before any connection", async () => {
  sink = await startSink();
  const server = asBody<Parameters<ReturnType<typeof fixtureEmailer>["test"]>[0]>({
    enabled: true,
    host: "127.0.0.1",
    port: sink.port,
    auth_protocol: "none",
    tls_type: "none",
    max_conns: 1,
  });
  const emailer = fixtureEmailer({
    clock: createRealClock(),
    settings: () => ({ smtp: [server], rootUrl: "http://localhost" }),
    refuse() {
      throw new HttpError(503, "held");
    },
  });
  const message = {
    from: "a@example.test",
    to: ["b@example.test"],
    subject: "Never",
    contentType: "plain" as const,
    body: Buffer.from("x"),
  };
  expect(() => emailer.push(message)).toThrow("held");
  expect(() => emailer.test(server, message, "http://localhost")).toThrow("held");
  await emailer.close();
  expect(sink.messages).toEqual([]);
});

test("backup and --verify report a hold", async () => {
  await stack();
  const output = join(base, "backup");
  expect((await backupTo(output)).stdout).toMatch(/Hold: held since /);
  expect((await runBackup(executable, ["--verify", output])).stdout).toMatch(/Hold: held since /);
});

test("--release-hold says what it needs and refuses a directory it cannot read", async () => {
  await stack();
  await stopServer();
  const none = await release(ACKNOWLEDGE);
  expect(none.exitCode).toBe(0);
  expect(none.stdout).toContain("No hold");
  const absent = await runBackup(executable, [
    "--release-hold",
    ACKNOWLEDGE,
    "--data-dir",
    join(base, "absent"),
  ]);
  expect(absent.exitCode).toBe(1);
  expect(absent.stderr).toContain("No database");
  const combined = await runBackup(executable, ["--release-hold", "--verify", "x"]);
  expect(combined.exitCode).toBe(1);
  const alone = await runBackup(executable, [ACKNOWLEDGE, "--data-dir", dataDir]);
  expect(alone.exitCode).toBe(1);
});
