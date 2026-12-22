// B192c: rendering in a child process: what a hostile message costs, and what is shown instead.
import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  createRenderer,
  createRenderSlots,
  RENDER_DEADLINE_MS,
  renderArgument,
} from "@/inbox/renderer";
import { hostileShapes } from "@/test/inbox/hostile-shapes";
import { TestClock } from "@/test/server/fixture";
import { ensureProductionBuild } from "@/test/production-build";
import { waitWall } from "@/test/wait";

const inline = new Map<string, string>();
const input = (html: string, text = "") => ({ html, text, inline });
const setup = (command?: Array<string>) => {
  const clock = new TestClock();
  const slots = createRenderSlots(clock);
  return { clock, slots, renderer: createRenderer({ clock, slots, command }) };
};
const never = [process.execPath, "-e", "await new Promise((done) => setTimeout(done, 600_000))"];
const FLOOD = "const held = []; while (held.length < 4000) held.push(Buffer.alloc(1 << 20, 1));";
const error = (caught: unknown) => caught;

test("a message that never finishes shows its text, and holds up no other for long", async () => {
  const { clock, renderer, slots } = setup(never);
  const stuck = [1, 2].map(() =>
    renderer.document(input("<p>x</p>", "1 < 2 https://a.example"), true),
  );
  const written = renderer.written("<p>x</p>").catch(error);
  const quote = renderer.quote("<p>x</p>", "a\nb");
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
  const page = renderer.document(input("<p>x</p>", "words"), false);
  const written = renderer.written("<p>x</p>").catch(error);
  clock.advance(10_000);
  expect(await (await page).text()).toContain("words</div>");
  expect(await written).toMatchObject({ status: 429 });
  held.forEach((slot) => slot?.release());
});

test("a crash and a flood of memory are contained", async () => {
  for (const code of ["process.exit(1)", "process.kill(process.pid, 'SIGSEGV')", FLOOD]) {
    const { renderer } = setup([process.execPath, "-e", code]);
    expect(await (await renderer.document(input("<p>x</p>", "words"), false)).text()).toContain(
      "words</div>",
    );
    expect(await renderer.written("<p>x</p>").catch(error)).toMatchObject({ status: 422 });
  }
});

test("hostile shapes leave the server responsive", async () => {
  const { clock, renderer } = setup();
  for (const { name, html, text } of hostileShapes(1024 * 1024)) {
    let longest = 0;
    let last = performance.now();
    const tick = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 1);
    let done = false;
    const work = Promise.all([
      renderer.document(input(html, text), false),
      html ? renderer.quote(html, "") : undefined,
    ]).finally(() => (done = true));
    // The injected clock stands for the deadline once a shape has had a moment of real time.
    const deadline = setTimeout(() => !done && clock.advance(RENDER_DEADLINE_MS), 500);
    const [response] = await work;
    clearTimeout(deadline);
    clearInterval(tick);
    expect({ name, status: response.status }).toEqual({ name, status: 200 });
    expect({ name, longest: longest < 1000 }).toEqual({ name, longest: true });
  }
}, 60_000);

test("the two patterns a sender could blow up are linear", async () => {
  const { renderer } = setup();
  const shapes = hostileShapes(1024 * 1024);
  for (const name of ["punctuation", "nested cid"]) {
    const shape = shapes.find((item) => item.name === name);
    // The clock never moves, so only an answer ends this.
    const page = await renderer.document(input(shape?.html ?? "", shape?.text), false);
    expect(await page.text()).not.toContain("could not be shown");
  }
}, 20_000);

test("the production executable renders", async () => {
  await ensureProductionBuild();
  const executable = resolve(import.meta.dir, "../../dist/iglo.email");
  const { renderer } = setup([executable, renderArgument]);
  const page = await renderer.document(input("<p onclick=x>Zażółć</p>"), false);
  expect(await page.text()).toContain("<p>Zażółć</p>");
  expect(await renderer.written("<p>a</p><script>1</script>")).toBe("<p>a</p>");
  expect(await renderer.written(" ")).toBe("");
});
