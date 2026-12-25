// Adapted from listmonk tests/playwright.config.js at 6fcd95f. test/e2e/run.ts starts the servers
// and supplies their addresses. Spec files end in .e2e.js because `bun test` claims .spec.js.
import { defineConfig, devices } from "@playwright/test";
import { LAST_RESORT_MS } from "../progress.ts";

export default defineConfig({
  testDir: "./specs",
  testMatch: "**/*.e2e.js",
  outputDir: "../../dist/e2e-results",
  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  // Neither decides a test: test/e2e/watch.js ends one that hangs or spins. This is the last resort.
  timeout: LAST_RESORT_MS,
  expect: { timeout: 0 },
  reporter: [["list"], [new URL("pending.js", import.meta.url).pathname]],
  use: {
    baseURL: process.env.E2E_ORIGIN,
    // Playwright scrolls an element that is still moving, and a menu fixed to its button moves away with the page.
    contextOptions: { reducedMotion: "reduce" },
    // A failure keeps the DOM snapshots, network and console; the screencast frames are left out,
    // since recording them cost a quarter of the CPU of a run (the failure screenshot stays).
    trace: { mode: "retain-on-failure", screenshots: false, snapshots: true },
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1400, height: 950 } },
    },
  ],
});
