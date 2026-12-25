// What each of these does on purpose is stand still; test/e2e/specs/watch.e2e.js runs them and reads
// what the report says. The limits are short, since nothing here is expected to go on.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { expect } from "@playwright/test";
import { part, productTimer, test } from "../watch.js";

// Starting a browser takes CPU time too, which counts.
test.use({ idleMs: 3000, cpuMs: 15_000 });

const PAGE = "<!doctype html><title>Still</title><p>Here</p>";
/** A server that takes every request and answers none. */
async function silentServer() {
  const server = createServer(() => undefined);
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("a silent server", async ({ page }) => {
  await page.goto(`${await silentServer()}/never`); // stalls here
});

test("an element that never comes", async ({ page }) => {
  await page.setContent(PAGE);
  await expect(page.getByText("Never")).toBeVisible(); // stalls here
});

test("a value that never changes", async ({ page }) => {
  await page.setContent(PAGE);
  await expect.poll(() => page.title()).toBe("Never"); // stalls here
});

test("a promise that nothing keeps", async ({ page }) => {
  await page.setContent(PAGE); // stalls here
  await Promise.withResolvers().promise;
});

test("an endless loop in the page", async ({ page }) => {
  await page.setContent(PAGE);
  await page.evaluate(() => {
    setTimeout(() => {
      while (performance.now() < Infinity) {
        document.title = "Busy";
      }
    });
  });
  await expect(page.getByText("Never")).toBeVisible(); // stalls here
});

test("an endless loop in the server", async ({ page }) => {
  const loop = `require("node:http").createServer((_, response) => {
    while (performance.now() < Infinity) {}
    response.end();
  }).listen(0, "127.0.0.1", function () { console.log(String(this.address().port)); })`;
  const server = spawn(process.execPath, ["-e", loop], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const port = await new Promise((resolve) => {
      server.stdout.once("data", (line) => resolve(String(line).trim()));
    });
    await page.goto(`http://127.0.0.1:${port}/`); // stalls here
  } finally {
    server.kill("SIGKILL");
  }
});

test("a page that spins while a product timer runs", async ({ page }) => {
  await page.setContent(PAGE);
  await page.evaluate(() => {
    setTimeout(() => {
      while (performance.now() < Infinity) {
        document.title = "Busy";
      }
    });
  });
  // As long as the last resort, so only the CPU time can end it.
  await productTimer("a long timer", 3_600_000, async () => {
    await expect(page.getByText("Never")).toBeVisible(); // stalls here
  });
});

test("a hang after a product timer whose wait failed", async ({ page }) => {
  await page.setContent(PAGE);
  await productTimer("a long timer", 60_000, () => Promise.reject(new Error("No"))).catch(() => 0);
  await expect(page.getByText("Never")).toBeVisible(); // stalls here
});

test("a product timer that takes longer than a test may be idle", async ({ page }) => {
  await page.setContent(PAGE);
  await productTimer("a timer of 5 s", 5000, () => page.waitForTimeout(5000));
});

test("a hang in the middle part", async ({ page }) => {
  await page.setContent(PAGE);
  await part("the first", () => page.waitForTimeout(500));
  await part("the second", () => expect(page.getByText("Never")).toBeVisible()); // stalls here
  await part("the third", () => page.waitForTimeout(500));
});

test("parts that are idle for longer than one may be", async ({ page }) => {
  await page.setContent(PAGE);
  for (const name of ["one", "two", "three", "four"]) {
    await part(name, () => page.waitForTimeout(1000));
  }
});

test("slow, but it moves", async ({ page }) => {
  await page.setContent(PAGE);
  await page.waitForTimeout(1000);
  await expect(page.getByText("Here")).toBeVisible();
});
