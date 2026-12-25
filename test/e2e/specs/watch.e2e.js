// A spec that stands still ends at the step that waits, and says so (test/e2e/watch.js).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect } from "@playwright/test";
import { part, test } from "../watch.js";

const root = new URL("../../..", import.meta.url).pathname;
const spec = "test/e2e/stalls/stalls.e2e.js";
/** The line of `spec` where the test called `title` waits for what doesn't come. */
function stallOf(title) {
  const lines = readFileSync(`${root}${spec}`, "utf-8").split("\n");
  const start = lines.findIndex((line) => line.startsWith(`test("${title}"`));
  return lines.findIndex((line, index) => index > start && line.endsWith("// stalls here")) + 1;
}

// The tests it runs spin on purpose, side by side.
test.use({ cpuMs: 300_000 });
test("each way of standing still ends the test at its step, and a slow one goes on", async ({
  browserName: _any,
}, info) => {
  const config = "test/e2e/stalls/playwright.config.js";
  const run = spawn(
    `${root}node_modules/.bin/playwright`,
    ["test", "--config", config, "--output", info.outputPath("stalls")],
    {
      cwd: root,
      env: { ...process.env, E2E_PIDS: "", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  let output = "";
  for await (const chunk of run.stdout.setEncoding("utf-8")) {
    // Each output is a step: a test of that run has ended.
    await part("the run of the stalls", () => (output += chunk));
  }
  const reports = output.split(/^ {2}\d+\) /m).slice(1);
  for (const [title, how, where = "waiting at"] of [
    ["a silent server", "hangs"],
    ["an element that never comes", "hangs"],
    ["a value that never changes", "hangs", "waiting at"],
    ["a promise that nothing keeps", "hangs", "waiting after"],
    ["a hang after a product timer whose wait failed", "hangs"],
    ["a page that spins while a product timer runs", "spins"],
    ["a hang in the middle part", "hangs"],
    ["an endless loop in the page", "spins"],
    ["an endless loop in the server", "spins"],
  ]) {
    const report = reports.find((text) => text.includes(`› ${title}`));
    expect(report, `${title}\n${output}`).toContain(`${how}, no progress in`);
    const lines = output.split("\n");
    const line = lines.findIndex((text) => text.includes(`› ${title} (`));
    expect(lines[line + 1], title).toContain(`${where} ${spec}:${stallOf(title)} (`);
    expect(report, title).toContain("trace.zip");
  }
  expect(output).toContain("(1 parts done; in the second)");
  expect(output).toContain("(a long timer: 3600000 ms were expected)");
  expect(output).toContain("9 failed");
  expect(output).toContain("3 passed");
});
