// Stands in for the server in renderer.test.ts, which kills it: starts one renderer and one parser
// on input that keeps them busy. Its clock stands still, so no deadline ends them.
//   bun test/inbox/render-parent.ts <executable>
import { parseInChild, parserArgument } from "@/inbox/parser";
import { createRenderer, createRenderSlots, renderArgument } from "@/inbox/renderer";
import { hostileShapes } from "@/test/inbox/hostile-shapes";
import { mail } from "@/test/inbox/mail";
import { TestClock } from "@/test/server/fixture";
import { must } from "@/invariant";

const executable = must(process.argv[2], "executable");
const clock = new TestClock();
const shapes = hostileShapes(1.9 * 1024 * 1024);
const html = (name: string) =>
  must(
    shapes.find((shape) => shape.name === name),
    name,
  ).html;
const renderer = createRenderer({
  clock,
  slots: createRenderSlots(clock),
  command: [executable, renderArgument],
});
await Promise.all([
  renderer.quote(() => ({ html: html("many attributes"), text: "" })),
  parseInChild(Buffer.from(mail({ html: html("unmatched end tags") })), clock, [
    executable,
    parserArgument,
  ]),
]);
