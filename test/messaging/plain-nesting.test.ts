// Deeply nested lists in the text/plain alternative (B135 review, blocker 3, D118). An item is indented by
// its list depth, capped at eight levels. When the indented text would be longer than the HTML, the text is
// written without indentation, as main writes it, so the message keeps its text part (D134). Each pass stops
// growing once it passes the HTML's size, so the time and memory stay linear in the input.
import { expect, test } from "bun:test";
import { plainText } from "@/messaging/plain";
import { createMessageBudget } from "@/templates/renderer";
import { cpuMs } from "@/test/cpu-time";
import { asBody } from "@/test/read-body";

const text = (html: string) => plainText(html, createMessageBudget());

/** `depth` lists open, then `items` items: the worst shape for an indent that grows with depth. */
const deepLists = (size: number) =>
  "<ul>".repeat(1000) + "<li>x</li>".repeat(Math.floor(size / 11));

type Method = (this: unknown, ...args: Array<unknown>) => unknown;
const lengthOf = (value: unknown) =>
  typeof value === "string" || Array.isArray(value) ? value.length : 0;
/** Methods that go over the whole array or string they are called on. */
const ARRAY_WALKS = [
  ..."join slice splice concat indexOf lastIndexOf includes find findIndex findLast".split(" "),
  ..."findLastIndex filter map flatMap some every forEach reduce reduceRight sort".split(" "),
  ..."reverse shift unshift".split(" "),
  Symbol.iterator,
];
const STRING_WALKS =
  "replace replaceAll split match matchAll search includes indexOf lastIndexOf slice trim toLowerCase".split(
    " ",
  );

/**
 * The array items and characters that the converter's own code goes over while `run` runs: the length
 * of every array or string it calls a walking method on, and of every string it repeats or pushes. A
 * count is the same on any host, whatever else it does. It doesn't see a loop by index, a
 * regular expression's test or native code such as `Buffer.byteLength`: `cpuOf` does. Past `most` it stops the
 * converter, which would take minutes were its work quadratic.
 */
async function workOf(run: () => Promise<unknown>, most = Infinity): Promise<number> {
  let work = 0;
  let isCounting = true;
  const undo: Array<() => void> = [];
  const count = (
    owner: typeof Array.prototype | typeof String.prototype,
    name: PropertyKey,
    cost: (self: unknown, args: Array<unknown>, result: unknown) => number,
  ) => {
    const original = Object.getOwnPropertyDescriptor(owner, name)!;
    const method = asBody<Method>(original.value);
    undo.push(() => Object.defineProperty(owner, name, original));
    Object.defineProperty(owner, name, {
      ...original,
      value(this: unknown, ...args: Array<unknown>) {
        const result = method.apply(this, args);
        if (isCounting) {
          work += 1 + cost(this, args, result);
        }
        if (isCounting && work > most) {
          throw new Error("too much work");
        }
        return result;
      },
    });
  };
  try {
    for (const name of ARRAY_WALKS) {
      count(Array.prototype, name, lengthOf);
    }
    for (const name of STRING_WALKS) {
      count(String.prototype, name, lengthOf);
    }
    count(String.prototype, "repeat", (_self, _args, result) => lengthOf(result));
    count(Array.prototype, "push", (_self, args) => lengthOf(args[0]));
    await run();
  } finally {
    isCounting = false;
    for (const restore of undo) {
      restore();
    }
  }
  return work;
}

/** Pairs of runs whose cheapest are compared. */
const ROUNDS = 5;

/**
 * The CPU time of the cheapest of several runs for each size, in ms, small and large by turns. It sees
 * all work, whatever does it. The rest of the host can only add to a run, by the caches and cores they
 * share, so the cheapest run is the closest to the work itself.
 */
async function cpuOf(small: string, large: string) {
  const least = { small: Infinity, large: Infinity };
  // The first runs also compile the converter.
  await text(small);
  for (let round = 0; round < ROUNDS; round++) {
    for (const [size, html] of [["small", small] as const, ["large", large] as const]) {
      const started = process.cpuUsage();
      await text(html);
      least[size] = Math.min(least[size], cpuMs(started));
    }
  }
  return least;
}

/** One item inside `levels` open lists. */
const nestedItem = (levels: number) =>
  "<ul>".repeat(levels) + "<li>x</li>" + "</ul>".repeat(levels);

test("a list nested past the indent cap is indented as at the cap: eight levels, two spaces each", async () => {
  // Nine and twelve levels deep indent alike, and that indent is the eight-level cap.
  expect(await text(nestedItem(9))).toBe(await text(nestedItem(12)));
  expect(await text(nestedItem(12))).toBe(" ".repeat(16) + "- x");
});

test("1 MB of deeply nested lists costs at most 32x the work of 64 KB, for 16x the input", async () => {
  const small = await workOf(() => text(deepLists(64 * 1024)));
  const large = await workOf(() => text(deepLists(1024 * 1024)), 32 * small);
  expect(small).toBeGreaterThan(64 * 1024);
  expect(large / small).toBeLessThanOrEqual(32);
});

test("1 MB of deeply nested lists costs at most 32x the CPU time of 64 KB, for 16x the input", async () => {
  const { small, large } = await cpuOf(deepLists(64 * 1024), deepLists(1024 * 1024));
  expect(large / small).toBeLessThanOrEqual(32);
});

/** The unindented text of `count` short items, one bullet per line, as main writes a list. */
const bullets = (count: number) => Array.from({ length: count }, () => "- x").join("\n");

test("short items in deep lists: indented, the text would be longer than the HTML, so it is written unindented", async () => {
  // 1000 open lists and 400 items: indented, the output is about 10,000 characters against 8,400 bytes of
  // HTML; unindented, about 3,600. The text part is the unindented one, as main writes it.
  const html = "<ul>".repeat(1000) + "<li>x</li>".repeat(400);
  expect(await text(html)).toBe(bullets(400));
});

test("1 MB of deeply nested lists keeps its text part, unindented, as main writes it", async () => {
  const items = Math.floor((1024 * 1024) / 11);
  expect(await text(deepLists(1024 * 1024))).toBe(bullets(items));
});
