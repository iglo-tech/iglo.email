// B192c: rendering in a child process: what a hostile message costs, and what is shown instead.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createRenderer,
  createRenderSlots,
  RENDER_DEADLINE_MS,
  RENDER_WAIT_MS,
  renderArgument,
} from "@/inbox/renderer";
import { hostileShapes } from "@/test/inbox/hostile-shapes";
import { TestClock } from "@/test/server/fixture";
import type { DocumentInput } from "@/inbox/render";
import { parseInChild } from "@/inbox/parser";
import { ensureProductionBuild } from "@/test/production-build";
import { childrenOf } from "@/test/progress";
import { cpuProgress } from "@/test/serve-port";
import { untilState, waitWall } from "@/test/wait";
import { stopwatch, withinCpu } from "@/test/cpu-time";
import { endsWithParent } from "@/test/ends-with-parent";

type Renderer = ReturnType<typeof createRenderer>;
const open = (renderer: Renderer, message: DocumentInput) =>
  renderer.document(
    async () => message,
    () => message.text,
    false,
  );
const inline = new Map<string, string>();
const input = (html: string, text = "") => ({ html, text, inline });
const setup = (command?: Array<string>) => {
  const clock = new TestClock();
  const slots = createRenderSlots(clock);
  return { clock, slots, renderer: createRenderer({ clock, slots, command }) };
};
const never = endsWithParent(
  process.execPath,
  "-e",
  "await new Promise((done) => setTimeout(done, 600_000))",
);
const FLOOD = "const held = []; while (held.length < 4000) held.push(Buffer.alloc(1 << 20, 1));";
const error = (caught: unknown) => caught;

test("a message that never finishes shows its text, and holds up no other for long", async () => {
  const { clock, renderer, slots } = setup(never);
  const stuck = [1, 2].map(() => open(renderer, input("<p>x</p>", "1 < 2 https://a.example")));
  const written = renderer.written("<p>x</p>").catch(error);
  const quote = renderer.quote(() => ({ html: "<p>x</p>", text: "a\nb" }));
  expect(slots.stats()).toMatchObject({ holders: 2, waiting: 2 });
  await waitWall(() => clock.sleeping === 4);
  clock.advance(RENDER_DEADLINE_MS);
  for (const response of await Promise.all(stuck)) {
    const html = await response.text();
    expect(html).toContain("could not be shown in full");
    expect(html).toContain("1 &lt; 2 https://a.example</div>");
    expect(html).not.toContain("<a ");
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
  }
  await waitWall(() => slots.stats().holders === 2 && clock.sleeping === 2);
  clock.advance(RENDER_DEADLINE_MS);
  expect(await written).toMatchObject({ status: 422 });
  expect(await quote).toBe("<p>a<br>b</p>");
  expect(slots.stats()).toMatchObject({ holders: 0, waiting: 0 });
});

test("without a place in time a page shows its text and a draft can be saved again", async () => {
  const { clock, renderer, slots } = setup(never);
  const held = [await slots.acquire(1), await slots.acquire(1)];
  const page = open(renderer, input("<p>x</p>", "words"));
  const written = renderer.written("<p>x</p>").catch(error);
  clock.advance(RENDER_WAIT_MS);
  const shown = await (await page).text();
  expect(shown).toContain("words</div>");
  expect(shown).toContain("Reload to try again");
  expect(await written).toMatchObject({ status: 429 });
  held.forEach((slot) => slot?.release());
});

test("a crash and a flood of memory are contained", async () => {
  for (const code of ["process.exit(1)", "process.kill(process.pid, 'SIGSEGV')", FLOOD]) {
    const { renderer } = setup([process.execPath, "-e", code]);
    const shown = await (await open(renderer, input("<p>x</p>", "words"))).text();
    expect(shown).toContain("words</div>");
    expect(shown).not.toContain("Reload");
    expect(await renderer.written("<p>x</p>").catch(error)).toMatchObject({ status: 422 });
  }
});

const ENDLESS =
  "const { writeSync } = require('node:fs'); const block = Buffer.alloc(1 << 20, 97); let on = true; while (on) { try { writeSync(1, block); } catch (e) { on = e.code === 'EAGAIN'; } }";
test("a child that never stops writing is ended before the server grows with it", async () => {
  // The clock never moves, so only the limit ends these.
  const command = endsWithParent(process.execPath, "-e", ENDLESS);
  const { clock, renderer } = setup(command);
  const before = process.memoryUsage().rss;
  let peak = 0;
  const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
  expect(await (await open(renderer, input("<p>x</p>", "words"))).text()).toContain("words</div>");
  expect((await parseInChild(Buffer.from("Subject: a\r\n\r\nb"), clock, command)).failed).toBe(
    true,
  );
  clearInterval(watch);
  expect((peak - before) / 2 ** 20).toBeLessThan(600);
});

test("sixty messages opened at once are all shown, and wait without their contents", async () => {
  const { renderer, slots } = setup([
    process.execPath,
    "-e",
    "await Bun.stdin.bytes(); console.log('<p>shown</p>')",
  ]);
  let loaded = 0;
  const pages = Array.from({ length: 60 }, () =>
    renderer.document(
      async () => {
        loaded++;
        return input("<p>x</p>", "words");
      },
      () => "words",
      false,
    ),
  );
  expect(slots.stats()).toMatchObject({ holders: 2, waiting: 58 });
  await waitWall(() => loaded > 0);
  expect(loaded).toBeLessThan(5);
  for (const page of await Promise.all(pages)) {
    expect(await page.text()).toContain("<p>shown</p>");
  }
});

/** What the kernel says of a process after its name; empty once it is gone, also while asking. */
function status(pid: string) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf-8").split(") ")[1] ?? "";
  } catch {
    return "";
  }
}
/** Whether a child has taken its message, of 0.9 MB or more: before that it asks to end with us. */
function atWork(pid: string) {
  try {
    const read = /^rchar: (\d+)/m.exec(readFileSync(`/proc/${pid}/io`, "utf-8"))?.[1];
    return Number(read) > 500_000;
  } catch {
    return false;
  }
}
const running = (pid: string) => !["", "Z"].includes(status(pid).split(" ")[0] ?? "");
/** A child that is held stays as it is until something kills it: it cannot finish by itself. */
const isHeld = (pid: string) => status(pid).startsWith("T");
test("the children end with a server that is killed", async () => {
  await ensureProductionBuild();
  const server = Bun.spawn(
    [
      process.execPath,
      resolve(import.meta.dir, "render-parent.ts"),
      resolve(import.meta.dir, "../../dist/iglo.email"),
    ],
    { stdout: "ignore" },
  );
  const children = new Set<string>();
  try {
    await untilState(
      () => {
        expect(server.exitCode).toBeNull();
        for (const pid of childrenOf(server.pid).map(String)) {
          children.add(pid);
          if (atWork(pid)) {
            process.kill(Number(pid), "SIGSTOP");
          }
        }
        return children.size === 2 && [...children].every(isHeld);
      },
      {
        label: "both children at work",
        progress: () => [server.pid, ...children].map((pid) => cpuProgress(Number(pid))).join(),
        stallMs: 15_000,
        intervalMs: 5,
      },
    );
    server.kill("SIGKILL");
    await server.exited;
    await waitWall(() => ![...children].some(running), {
      label: "the children to end",
      describe: () => [...children].map((pid) => status(pid).slice(0, 1) || "gone").join(),
    });
  } finally {
    server.kill("SIGKILL");
    [...children].filter(running).forEach((pid) => process.kill(Number(pid), "SIGKILL"));
  }
});

test("hostile shapes leave the server responsive", async () => {
  const { clock, renderer } = setup();
  for (const { name, html, text } of hostileShapes(1024 * 1024)) {
    let longest = 0;
    let last = 0;
    // Without the time the host kept this thread waiting for a CPU.
    const elapsed = stopwatch();
    const tick = setInterval(() => {
      const now = elapsed();
      longest = Math.max(longest, now - last);
      last = now;
    }, 1);
    let done = false;
    const work = Promise.all([
      open(renderer, input(html, text)),
      html ? renderer.quote(() => ({ html, text: "" })) : undefined,
    ]).finally(() => (done = true));
    // The injected clock stands for the deadline once a shape has had a moment of real time.
    const deadline = setTimeout(() => !done && clock.advance(RENDER_DEADLINE_MS), 500);
    const [response] = await work;
    clearTimeout(deadline);
    clearInterval(tick);
    expect({ name, status: response.status }).toEqual({ name, status: 200 });
    expect({ name, longest: longest < 1000 }).toEqual({ name, longest: true });
  }
});

// Each takes about 0.1 s of CPU time, and minutes once its pattern is quadratic. Mutation: "(" allowed
// in the cid pattern of src/inbox/render.ts.
test("the two patterns a sender could blow up are linear", async () => {
  const { clock, renderer } = setup();
  const shapes = hostileShapes(1024 * 1024);
  for (const name of ["punctuation", "nested cid"]) {
    const shape = shapes.find((item) => item.name === name);
    const message = input(shape?.html ?? "", shape?.text);
    try {
      // The clock does not move meanwhile, so the renderer's own deadline does not end this.
      const page = await withinCpu(name, 10_000, async () =>
        (await open(renderer, message)).text(),
      );
      expect(page).not.toContain("could not be shown");
    } finally {
      // Ends a child that still computes.
      clock.advance(RENDER_DEADLINE_MS);
    }
  }
});

test("the production executable renders", async () => {
  await ensureProductionBuild();
  const executable = resolve(import.meta.dir, "../../dist/iglo.email");
  const { renderer } = setup([executable, renderArgument]);
  const page = await open(renderer, input("<p onclick=x>Zażółć</p>"));
  expect(await page.text()).toContain("<p>Zażółć</p>");
  expect(await renderer.written("<p>a</p><script>1</script>")).toBe("<p>a</p>");
  expect(await renderer.written(" ")).toBe("");
});
