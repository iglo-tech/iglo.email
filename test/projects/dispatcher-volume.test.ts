// B192: with as many messages under way as the product ever has, none is lost. 20 projects send without
// a rate, on a test clock that stands still, and the SMTP client's own limits are off: no time limit
// can end a message, so each one has to be sent, once. The compiled executable's crash test cannot
// ask for that, as its clock runs (dispatcher-crash.test.ts).
import { expect, setDefaultTimeout, test } from "bun:test";
import { LAST_RESORT_MS } from "@/test/progress";
import { logIn, request, sessionHeaders } from "@/test/projects/fixture";
import { createProject, openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { instanceClient } from "@/test/settings/instance-client";
import { PATIENT, withoutSocketLimits } from "@/test/tx/patient";
import { startSink } from "@/test/tx/sink";
import { watchEachTest } from "@/test/watch-test";

// What hangs or spins is ended by the watch.
setDefaultTimeout(LAST_RESORT_MS);

/** All the product has under way without a rate: ten for each of 20 projects. */
const UNDER_WAY = 200;
const PROJECTS = 20;
/** Two and a half rounds of that. */
const ROWS = 25;

const clock = new TestClock();
const watch = watchEachTest({
  // While the test closes, the clock runs, so what hangs is cut.
  ending: () => {
    const running = setInterval(() => clock.advance(60_000), 100);
    return () => clearInterval(running);
  },
});

test("200 messages under way at once and all that follow are sent, each once", async () => {
  let holding = true;
  const sink = await startSink({ hold: () => holding, discardData: true });
  watch.cleanup("the mail server", () => sink.close());
  watch.cleanup("the sockets", withoutSocketLimits(sink.port));
  const f = await watch.named("the start", () => openLifecycle(clock, { cleanup: watch.cleanup }));
  const instance = await watch.named("the login", () =>
    instanceClient(`http://${PRIMARY}:${f.port}`, f.admin),
  );
  await instance.useSink(sink.port, { max_conns: UNDER_WAY, ...PATIENT });
  await instance.put("messaging.max_send_rate", 0);
  const projects = await Promise.all(
    Array.from({ length: PROJECTS }, async (_, p) => {
      const slug = `p${String(p).padStart(2, "0")}`;
      const host = p === 0 ? PRIMARY : `${slug}.example.test`;
      if (p > 0) {
        await createProject(f, { slug, name: slug, hostname: host });
      }
      const session = await watch.named(`the login on ${host}`, () => logIn(f.port, host, f.admin));
      const call = async <T>(path: string, body?: unknown) => {
        const response = await watch.named(`${path} on ${host}`, () =>
          request(f.port, host, path, {
            method: body === undefined ? "GET" : "POST",
            headers: sessionHeaders(session),
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        );
        expect(response.status, path).toBe(200);
        return (await readJson<{ data: T }>(response)).data;
      };
      const readers = Array.from({ length: ROWS }, (_unused, i) => `reader-${p}-${i}@example.test`);
      return { call, readers };
    }),
  );
  await Promise.all(
    projects.map(async ({ call, readers }) => {
      const list = await call<{ id: number }>("/api/lists", {
        name: "news",
        type: "public",
        optin: "single",
      });
      for (const email of readers) {
        await call("/api/subscribers", {
          email,
          name: "Reader",
          lists: [list.id],
          preconfirm_subscriptions: true,
        });
      }
      const templates = await call<Array<{ id: number; type: string }>>("/api/templates");
      await call("/api/tx", {
        subscriber_emails: readers,
        template_id: templates.find((item) => item.type === "tx")?.id,
        kind: "marketing",
        list_id: list.id,
        async: true,
      });
    }),
  );
  const until = (label: string, done: () => boolean | Promise<boolean>) =>
    watch.until(label, () => {
      // The loops yield through the clock between two batches; no time passes.
      clock.advance(0);
      return done();
    });
  // The loops look again after a second.
  clock.advance(1000);
  await until("all that can be under way at once", () => sink.heldOpen() === UNDER_WAY);
  holding = false;
  sink.release();
  const rows = async () =>
    (
      await Promise.all(
        projects.map(({ call }) =>
          call<{ results: Array<{ to_email: string; status: string }> }>("/api/sends?per_page=100"),
        ),
      )
    ).flatMap((page) => page.results);
  let now = await rows();
  await until("every row to end", async () => {
    now = await rows();
    return now.every((row) => !["queued", "sending"].includes(row.status));
  });
  const all = projects.flatMap(({ readers }) => readers).sort();
  expect(now.filter((row) => row.status !== "sent")).toEqual([]);
  expect(now.map((row) => row.to_email).sort()).toEqual(all);
  expect(sink.messages.map((message) => message.to[0] ?? "").sort()).toEqual(all);
});
