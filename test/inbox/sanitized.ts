// Writes what both sanitizers make of random hostile markup, as JSON, for the browser spec.
//   bun test/inbox/sanitized.ts <count> <seed>
import { documentBody, sanitizeFragment } from "@/inbox/render";
// @ts-expect-error Plain JavaScript, shared with the Playwright specs.
import { fuzz } from "@/test/inbox/hostile-markup.js";
import { asBody } from "@/test/read-body";

const [count = "1000", seed = "1"] = process.argv.slice(2);
const inline = new Map<string, string>();
const documents = asBody<(count: number, seed: number) => Array<string>>(fuzz);
await Bun.write(
  Bun.stdout,
  JSON.stringify(
    documents(Number(count), Number(seed)).map((html) => ({
      html,
      shown: documentBody({ html, text: "words", inline }).split("<body>")[1],
      kept: sanitizeFragment(html),
    })),
  ),
);
