// B141 (14-projects sections 7 and 14 invariant 3): what a stop may leave unknown. Marketing rows are
// claimed only against slots granted within the 2 s horizon, for all projects together, so a crash
// loses at most those two at rate 1, plus the message in SMTP flight, and an orderly stop none.
//
// Three projects run in this process on a test clock, and the sink keeps its answer back: at the cut
// one send has started, exactly, however slow the host. A copy of the data directory made between
// two turns of the event loop is what a crash at that moment leaves.
import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAST_RESORT_MS, untilProgress, whileProgress } from "@/test/progress";
import { createProject, openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
import { logIn, request, sessionHeaders } from "@/test/projects/fixture";
import type { Credentials } from "@/test/projects/fixture";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { instanceClient } from "@/test/settings/instance-client";
import { startSink } from "@/test/tx/sink";

const ROWS = 5;
/** Two seconds of slots at one message a second. */
const HORIZON_SLOTS = 2;
const hosts = [PRIMARY, "p01.example.test", "p02.example.test"];

/** Logs in to every project and returns a call that gives its data. */
async function connect(port: number, admin: Credentials) {
  const sessions = await Promise.all(hosts.map((host) => logIn(port, host, admin)));
  return async <T>(host: number, path: string, body?: unknown) => {
    const response = await request(port, hosts[host]!, path, {
      method: body === undefined ? "GET" : "POST",
      headers: sessionHeaders(sessions[host]!),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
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

async function scenario() {
  let holding = true;
  const sink = await startSink({ hold: () => holding });
  const clock = new TestClock();
  const root = mkdtempSync(join(tmpdir(), "iglo-horizon-"));
  const [stopped, crashed] = [join(root, "stopped"), join(root, "crashed")];
  const until = (label: string, done: () => boolean | Promise<boolean>) =>
    untilProgress(
      () => {
        // The loops yield through the clock between two batches; no time passes.
        clock.advance(0);
        return done();
      },
      { label },
    );
  const open = (dataDir: string) => openLifecycle(clock, { dataDir });
  /** Reopens a data directory, sends the rest unpaced and returns what recovery found. */
  const recover = async (dataDir: string) => {
    const f = await open(dataDir);
    try {
      const call = await connect(f.port, f.admin);
      const found = await statuses(call);
      const instance = await instanceClient(`http://${PRIMARY}:${f.port}`, f.admin);
      await instance.put("messaging.max_send_rate", 0);
      let now = found;
      await until("the rest to be sent", async () => {
        clock.advance(1000);
        now = await statuses(call);
        return now("queued").length + now("sending").length === 0;
      });
      return { found, final: now };
    } finally {
      await f.close(true);
    }
  };
  try {
    const f = await open(stopped);
    const names = ["p01", "p02"];
    for (const [i, slug] of names.entries()) {
      await createProject(f, { slug, name: slug, hostname: hosts[i + 1]! });
    }
    const instance = await instanceClient(`http://${PRIMARY}:${f.port}`, f.admin);
    await instance.useSink(sink.port);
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
    const claimed = async () => (await statuses(call))("sending").length;
    await until("the horizon to fill", async () => (await claimed()) >= HORIZON_SLOTS);
    // The one second to the first start. Its slot is granted again.
    clock.advance(1000);
    await until(
      "a message without its answer",
      async () => sink.heldOpen() > 0 && (await claimed()) >= HORIZON_SLOTS + 1,
    );
    cpSync(stopped, crashed, { recursive: true });
    // The orderly stop hands the two slots back and waits for the message in flight, just short of
    // its 5 s: the answer comes in time, and the row says sent.
    const closing = f.close(true);
    clock.advance(4900);
    await until("the stop to wait for the answer", async () => {
      await Bun.sleep(250);
      return true;
    });
    holding = false;
    const [accepted] = sink.release().map((message) => message.to[0] ?? "");
    await whileProgress(closing, { label: "the orderly stop" });
    expect(f.failures).toEqual([]);

    const all = hosts.flatMap((_, p) =>
      Array.from({ length: ROWS }, (_unused, i) => `reader-${p}-${i}@example.test`),
    );
    const orderly = await recover(stopped);
    expect(orderly.found("unknown")).toEqual([]);
    expect(orderly.found("sent")).toEqual([accepted!]);
    expect(orderly.final("sent")).toEqual(all);
    expect(sink.messages.map((m) => m.to[0] ?? "").sort()).toEqual(all);

    const received = sink.messages.length;
    const crash = await recover(crashed);
    const unknown = crash.found("unknown");
    expect(unknown).toContain(accepted!);
    expect(unknown).toHaveLength(HORIZON_SLOTS + 1);
    expect(crash.final("unknown")).toEqual(unknown);
    const rest = all.filter((email) => !unknown.includes(email));
    expect(crash.final("sent")).toEqual(rest);
    expect(
      sink.messages
        .slice(received)
        .map((m) => m.to[0] ?? "")
        .sort(),
    ).toEqual(rest);
  } finally {
    await sink.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test(
  "a crash leaves the horizon's slots and the message in flight unknown, and an orderly stop none",
  () => whileProgress(scenario(), { label: "the scenario", idleMs: 60_000, cpuMs: 300_000 }),
  LAST_RESORT_MS,
);
