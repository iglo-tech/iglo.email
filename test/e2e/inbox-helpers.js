// The inbox app (web/inbox) against the mock of its API, one server per test. The app isn't part of
// the stack run.ts starts, so these specs need nothing from it.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect } from "@playwright/test";
import { isLoopbackOnly } from "../loopback-only.ts";
import { noteLostNetwork, test as base } from "./watch.js";

const root = new URL("../..", import.meta.url).pathname;

export const PHONE = { width: 390, height: 844 };

/**
 * Corrects `navigator.onLine` where Chromium gets it wrong, and does nothing elsewhere. With nothing but
 * loopback, as in run.ts's network, it says offline for good although it reaches the server, sends
 * no events, and has no switch for it. So there the page is told what `setOffline` tells Chromium,
 * with the same events; `setOffline` itself still decides whether requests get through.
 */
export async function sayOnline(context) {
  if (!isLoopbackOnly()) {
    return;
  }
  await context.addInitScript(() => {
    let isOnline = true;
    Object.defineProperty(Navigator.prototype, "onLine", { get: () => isOnline });
    for (const name of ["online", "offline"]) {
      window.addEventListener(name, (event) => event.isTrusted && event.stopImmediatePropagation());
    }
    window.sayOnline = (next) => {
      if (next !== isOnline) {
        isOnline = next;
        window.dispatchEvent(new Event(next ? "online" : "offline"));
      }
    };
  });
  const setOffline = context.setOffline.bind(context);
  context.setOffline = async (isOffline) => {
    await setOffline(isOffline);
    // For the pages opened from now on, and for those that are open.
    await context.addInitScript((next) => window.sayOnline(next), !isOffline);
    await Promise.all(
      context.pages().map((page) => page.evaluate((next) => window.sayOnline(next), !isOffline)),
    );
  };
}

export const test = base.extend({
  /** Set to "expected" where a document is meant to be refused something. */
  violations: ["none", { option: true }],
  /** What to run as the server: it prints its origin, and the address of its controls if apart. */
  script: ["test/inbox/mock-server.ts", { option: true }],
  server: async ({ script }, use) => {
    const child = spawn("bun", [script], {
      cwd: root,
      env: { ...process.env, IGLO_TEST_FAST_PASSWORD_HASH: "1" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    // The worker ends after a failure, also when this teardown was cut off.
    const abandon = () => child.kill("SIGKILL");
    process.once("exit", abandon);
    const line = await new Promise((resolve, reject) => {
      createInterface({ input: child.stdout }).once("line", resolve);
      child.once("exit", (code) => reject(new Error(`${script} ended with ${code}`)));
    });
    const [origin, controls = `${origin}/mock`] = line.split(" ");
    /** Tells the server something happened (see `controls` in test/inbox/mock-server.ts). */
    const mock = async (control, input = {}) => {
      const response = await fetch(`${controls}/${control}`, {
        method: "POST",
        body: JSON.stringify(input),
      });
      expect(response.status, `mock ${control}`).toBeLessThan(300);
      return response.status === 204 ? undefined : (await response.json()).data;
    };
    await use({ origin, mock });
    child.removeAllListeners("exit");
    child.kill();
    await once(child, "exit");
    process.off("exit", abandon);
  },
  /**
   * Playwright neither reports nor holds the requests of a page that a worker controls, and ours
   * takes over at some moment of the first visit.
   */
  serviceWorkers: ["block", { option: true }],
  /** Off, a request may be held as long as a spec likes. "on" is for the spec about the limit. */
  requestLimit: ["off", { option: true }],
  context: async (
    { browser, server, contextOptions, serviceWorkers, requestLimit, reasons },
    use,
  ) => {
    const context = await browser.newContext({
      ...contextOptions,
      serviceWorkers,
      baseURL: server.origin,
    });
    noteLostNetwork(context, reasons);
    await sayOnline(context);
    if (requestLimit === "off") {
      await dropRequestLimits(context);
    }
    await use(context);
    await context.close();
  },
  page: async ({ context, violations }, use) => {
    const page = await context.newPage();
    const problems = [];
    page.on("pageerror", (error) => problems.push(String(error)));
    page.on("console", (message) => {
      // A message's document refusing a remote image is the point; the app refusing anything isn't.
      if (
        /Content Security Policy/.test(message.text()) &&
        !/"img-src data:"/.test(message.text())
      ) {
        problems.push(message.text());
      }
    });
    await use(page);
    if (violations === "none") {
      expect(problems).toEqual([]);
    }
  },
});

export const row = (page, subject) =>
  page
    .getByRole("list", { name: "Conversations" })
    .getByRole("listitem")
    .filter({ hasText: subject });
export const conversation = (page) => page.getByRole("region", { name: "Conversation" });

export async function openInbox(page, path = "/") {
  await page.goto(`/_/inbox${path}`);
  await expect(page.getByRole("main")).toBeVisible();
}

/** The app's timers of exactly these lengths never fire. Call it before the page opens. */
const dropTimers = (target, delays) =>
  target.addInitScript((dropped) => {
    const start = window.setTimeout;
    window.setTimeout = (run, delay, ...rest) =>
      dropped.includes(delay) ? 0 : start.call(window, run, delay, ...rest);
  }, delays);

/** The app's limits for one request, and for one send. */
const REQUEST_LIMITS = [30_000, 120_000];
/** For a page or context a spec opens itself, and for a page after `page.clock.install`. */
export const dropRequestLimits = (target) => dropTimers(target, REQUEST_LIMITS);

/**
 * From here the page's time passes only as the spec says (`page.clock.runFor`), not at the host's pace.
 * Call `page.clock.install` before the page opens, and this once it has.
 */
export const stopClock = (page) => page.clock.pauseAt(Date.now() + 3_600_000);
/**
 * Lets a second pass on the page's clock before each look, until `look` gives `value`: what the app does
 * at intervals comes after as many looks, however long an answer takes. A stopped clock also holds back
 * the page's animations and redrawing, so waiting alone would show nothing.
 */
export const passUntil = (page, look, value) =>
  expect
    .poll(
      async () => {
        await page.clock.runFor(1000);
        return look();
      },
      { intervals: [50] },
    )
    .toBe(value);

/** Counts the requests whose answer, or whose loss, the page has been told of. Call it before the page opens. */
export async function countAnswers(page) {
  await page.addInitScript(() => {
    window.testAnswers = 0;
    const fetch = window.fetch.bind(window);
    window.fetch = (...args) => fetch(...args).finally(() => (window.testAnswers += 1));
  });
  return () => page.evaluate(() => window.testAnswers);
}

/**
 * Undo notices stay until they are closed, so the spec's own pace doesn't decide whether their button
 * is still there. They are known by their 8 s, which only the fallback height of a message's frame has
 * too. Call it before the page opens, and after `page.clock.install`, which brings all timers back.
 */
export const keepNotices = (page) => dropTimers(page, [8000, ...REQUEST_LIMITS]);

export const composer = (page, name = "New message") => page.getByRole("region", { name });

export async function addRecipient(panel, field, address) {
  const input = panel.getByRole("combobox", { name: field, exact: true });
  await input.fill(address);
  await input.press("Enter");
}

/** Holds matching requests until `release`. `isAsked` resolves at the first one. */
export async function hold(
  page,
  pattern,
  isHeld = () => true,
  answer = (route) => route.continue(),
) {
  const asked = Promise.withResolvers();
  const released = Promise.withResolvers();
  await page.route(pattern, async (route) => {
    if (!isHeld(route.request())) {
      return route.fallback();
    }
    asked.resolve();
    await released.promise;
    return answer(route);
  });
  return { isAsked: asked.promise, release: released.resolve };
}

export const outbound = async (server, subject) =>
  (await server.mock("messages", { slug: "acme" })).filter((item) => item.subject === subject);
export const quoted = (panel) => panel.getByRole("region", { name: "Quoted text" });
export const saved = (panel) => expect(panel.getByTestId("save-state")).toHaveText("Draft saved");

/** `beforeTyping` runs once the empty message is open. */
export async function startMessage(page, subject, to = "ida@fjord.example", beforeTyping) {
  await openInbox(page, "/acme/inbox");
  await page.getByRole("button", { name: "Compose" }).click();
  const panel = composer(page);
  const body = panel.getByRole("textbox", { name: "Message" });
  await expect(body).toBeVisible();
  await beforeTyping?.();
  await addRecipient(panel, "To", to);
  await panel.getByRole("textbox", { name: "Subject" }).fill(subject);
  await body.click();
  await page.keyboard.type("Hello Ida");
  return panel;
}

export const opens = {
  "a new message": async (page) => {
    await openInbox(page, "/acme/inbox");
    await page.getByRole("button", { name: "Compose" }).click();
    return composer(page);
  },
  "a reply": async (page) => {
    await openInbox(page, "/acme/t/acme-redesign");
    await conversation(page).getByRole("button", { name: "Reply", exact: true }).last().click();
    const panel = composer(page, "Reply");
    // Before that, keys are shortcuts.
    await expect(panel.getByRole("textbox", { name: "Message" })).toBeFocused();
    return panel;
  },
  "a forward": async (page) => {
    await openInbox(page, "/acme/t/acme-redesign");
    await conversation(page).getByRole("button", { name: "Forward" }).click();
    return composer(page, "Forward");
  },
};

export const withMethod = (method) => (request) => request.method() === method;
export const broken = (route) =>
  route.fulfill({ status: 500, json: { message: "The server had a problem", code: "" } });
export const oneFile = [
  { name: "plan.txt", mimeType: "text/plain", buffer: Buffer.from("a plan") },
];

export { expect };
