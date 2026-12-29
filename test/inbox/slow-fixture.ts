// An instance for 1:1 mail on a mail server that is slow or stuck, with campaigns and transactional
// mail on the same connections (slow-server.test.ts, shared-pool.test.ts).
import { expect } from "bun:test";
import { must } from "@/invariant";
import { TEAM } from "@/test/inbox/mail";
import { read, wired } from "@/test/inbox/wired";
import { TestClock } from "@/test/server/fixture";
import { waitWall } from "@/test/wait";
import { watchEachTest } from "@/test/watch-test";

export const ANA = "ana@example.net";
export const STUCK = "stuck@example.net";
/** The clock of the test that runs. */
let clock = new TestClock();
/**
 * Waits for what can happen while the time stands still. The product's loops yield through the clock
 * between two batches, so they get their turns.
 */
export const until = (done: () => boolean | Promise<boolean>) =>
  waitWall(() => {
    clock.advance(0);
    return done();
  });

/**
 * Called once by each test file. It gives what opens an instance, which is closed after its test,
 * however that ended: the clock runs then, so what a server still holds is cut. A test hangs once it
 * was idle for `idleMs`.
 */
export function slowServer(idleMs = 5000) {
  const watch = watchEachTest({
    idleMs,
    ending: () => {
      const running = setInterval(() => clock.advance(60_000), 100);
      return () => clearInterval(running);
    },
  });
  return (smtp: Record<string, unknown>, more?: Record<string, unknown>, socketLimit = false) => {
    clock = new TestClock();
    return slow(smtp, more, { alone: true, socketLimit, clock, cleanup: watch.cleanup });
  };
}

async function slow(
  smtp: Record<string, unknown>,
  more: Record<string, unknown> | undefined,
  options: Parameters<typeof wired>[0],
) {
  const f = await wired(options);
  const { data } = await read<{ smtp: Array<Record<string, unknown>> }>(
    await f.call("GET", "/api/instance/settings"),
  );
  await f.settings({ smtp: [{ ...data.smtp[0], password: "", ...smtp }], ...more });
  const team = await f.mailbox("main", TEAM);
  const call = async <T = { id: number }>(method: string, path: string, body?: unknown) => {
    const answer = await f.project<T>("main", method, path, body);
    expect([path, answer.status, answer.message]).toEqual([path, 200, ""]);
    return answer.data;
  };
  /** Presses Send on a new message, and goes on once it is claimed. It may be sent by then. */
  const send = async (to = ANA) => {
    const { data: draft } = await f.draft("main", team, { to: [{ name: "", address: to }] });
    const answer = f.send("main", draft.uuid);
    const stored = async () =>
      must(
        (await f.thread("main", draft.thread_uuid)).messages.find((m) => m.uuid === draft.uuid),
        "message",
      );
    await until(async () => (await stored()).status !== "draft");
    return { draft, answer, stored };
  };
  /** A campaign to `count` people, started. Returns its id. */
  const campaign = async (count: number) => {
    const list = await call("POST", "/api/lists", {
      name: "News",
      type: "private",
      optin: "single",
    });
    for (let n = 0; n < count; n++) {
      await call("POST", "/api/subscribers", {
        email: `reader${n}@example.net`,
        name: "Reader",
        status: "enabled",
        lists: [list.id],
        preconfirm_subscriptions: true,
      });
    }
    const { id } = await call("POST", "/api/campaigns", {
      name: "News",
      subject: "News",
      lists: [list.id],
      content_type: "html",
      body: "<p>Hi</p>",
    });
    await call("PUT", `/api/campaigns/${id}/status`, { status: "running" });
    return id;
  };
  return { f, team, call, send, campaign };
}
