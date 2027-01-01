// Reading and tidying mail in the inbox app (docs/design/16-inbox.md, sections 9 and 11).
import {
  composer,
  conversation,
  countAnswers,
  dropRequestLimits,
  expect,
  hold,
  keepNotices,
  openInbox,
  passUntil,
  PHONE,
  row,
  stopClock,
  test,
} from "../inbox-helpers.js";
import { part } from "../watch.js";

const folderOf = async (server, thread) =>
  (await server.mock("messages", { slug: "acme" })).find((item) => item.threadUuid === thread)
    ?.folder;

test("all projects' mail is one list, and a project narrows it", async ({ page }) => {
  await openInbox(page);
  await expect(row(page, "New website for Fjord Hotel")).toContainText("Acme Studio");
  await expect(row(page, "Oferta na kawę")).toContainText("Palarnia Północ");
  await expect(page).toHaveTitle(/^\(\d+\) Inbox$/);
  await page.getByRole("link", { name: "Acme Studio" }).click();
  await expect(page).toHaveURL(/\/_\/inbox\/acme\/inbox$/);
  await expect(row(page, "Oferta na kawę")).toHaveCount(0);
  const boxes = (
    await (await page.request.get("/api/instance/inbox/projects/acme/mailboxes")).json()
  ).data;
  const billing = boxes.find((box) => box.address === "billing@acme.example");
  await openInbox(page, `/acme/inbox?mailbox=${encodeURIComponent(billing.uuid)}`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("billing@acme.example");
  await expect(row(page, "New website for Fjord Hotel")).toHaveCount(0);
});

test("a conversation opens read, with its older messages folded", async ({ page }) => {
  await openInbox(page, "/acme/inbox");
  const item = row(page, "New website for Fjord Hotel");
  await expect(item.getByRole("img", { name: "Unread" })).toBeVisible();
  await item.getByRole("link").click();
  const panel = conversation(page);
  await expect(panel.getByRole("heading", { level: 2 })).toHaveText("New website for Fjord Hotel");
  await expect(panel.frameLocator("iframe").getByText("Two small wishes")).toBeVisible();
  await expect(item.getByRole("img", { name: "Unread" })).toHaveCount(0);
  await expect(panel.locator("iframe")).toHaveCount(1);
  const before = await panel.getByRole("article").count();
  await panel.getByRole("button", { name: /older messages/ }).click();
  expect(await panel.getByRole("article").count()).toBeGreaterThan(before);
  await panel.getByRole("article").first().getByRole("button").click();
  await expect(
    panel.frameLocator("iframe").first().getByText("redo the hotel's website"),
  ).toBeVisible();
});

test("the app follows the device's light or dark setting", async ({ page }) => {
  await openInbox(page);
  const background = () =>
    page
      .getByRole("main")
      .locator("header:visible")
      .evaluate((element) => getComputedStyle(element).backgroundColor);
  await page.emulateMedia({ colorScheme: "light" });
  const light = await background();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(background).not.toBe(light);
});

test("the frame is as tall as its message", async ({ page }) => {
  await openInbox(page, "/acme/t/acme-newsletter");
  const frame = page.locator("iframe");
  await expect(frame).toBeVisible();
  await expect
    .poll(async () => {
      const inner = await frame
        .contentFrame()
        .locator("html")
        .evaluate((html) => html.scrollHeight);
      return Math.abs(inner - (await frame.boundingBox()).height);
    })
    .toBeLessThanOrEqual(1);
});

test.describe("mail that wants to load or run something", () => {
  test.use({ violations: "expected" });

  test("remote images load only after Show images, for that message", async ({ page }) => {
    const asked = [];
    await page.route(/^https:\/\/(images|track)\.example\.com/, (route) => {
      asked.push(route.request().url());
      return route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
      });
    });
    await openInbox(page, "/acme/t/acme-newsletter");
    await expect(page.frameLocator("iframe").getByText("Five papers").first()).toBeVisible();
    expect(asked).toEqual([]);
    await page.getByRole("button", { name: "Show images" }).click();
    await expect.poll(() => asked.length).toBeGreaterThan(0);
    await expect(page.getByRole("button", { name: "Show images" })).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("button", { name: "Show images" })).toBeVisible();
  });

  test("hostile mail runs nothing and can't reach or resize the app", async ({ page, server }) => {
    const dialogs = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      return dialog.dismiss();
    });
    await openInbox(page, "/acme/t/acme-hostile");
    const frame = page.locator("iframe");
    await expect(frame).toBeVisible();
    await expect(frame).toHaveAttribute(
      "sandbox",
      "allow-scripts allow-popups allow-popups-to-escape-sandbox",
    );
    const inside = await frame
      .contentFrame()
      .locator("html")
      .evaluate((html) => ({
        scripts: html.querySelectorAll("script").length,
        handlers: [...html.querySelectorAll("*")].filter((element) =>
          element.getAttributeNames().some((name) => name.startsWith("on")),
        ).length,
        origin: self.origin,
      }));
    expect(inside).toEqual({ scripts: 1, handlers: 0, origin: "null" });
    const height = (await frame.boundingBox()).height;
    // The message a mail would send, from the app's own window instead of the frame's.
    await page.evaluate(() =>
      window.postMessage({ type: "iglo-inbox-height", height: 40_000 }, "*"),
    );
    await frame
      .contentFrame()
      .locator("html")
      .evaluate(() => parent.postMessage({ type: "iglo-inbox-height", height: 1e12 }, "*"));
    await expect.poll(async () => (await frame.boundingBox()).height).not.toBe(height);
    expect((await frame.boundingBox()).height).toBeLessThanOrEqual(50_000);
    expect(dialogs).toEqual([]);
    expect(new URL(page.url()).origin).toBe(server.origin);
  });
});

test("only the message's own frame sets its height", async ({ page }) => {
  await openInbox(page, "/acme/t/acme-newsletter");
  const frame = conversation(page).locator("iframe").last();
  await expect(frame).toBeVisible();
  const height = async () => (await frame.boundingBox()).height;
  await expect.poll(height).toBeGreaterThan(200);
  const before = await height();
  // The app's listener has run and the page was drawn again.
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        window.addEventListener("message", () =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
        window.postMessage({ type: "iglo-inbox-height", height: 9000 }, "*");
      }),
  );
  expect(await height()).toBe(before);
});

const words = (page) => page.frameLocator("iframe").getByText("Five papers").first();
const again = (page) => page.getByRole("button", { name: "Try again" });
/** Whether the focus is on the message, and not lost to the page. */
const isAtMessage = (page) =>
  page.evaluate(
    () =>
      document.activeElement.contains(document.querySelector("iframe")) &&
      document.activeElement !== document.body,
  );
test.describe("a message that hasn't loaded", () => {
  const MISSING = "This message may not have loaded.";
  const isDocument = /\/document(\?|$)/;
  test.use({ violations: "expected" });
  test.beforeEach(async ({ page }) => {
    await page.clock.install();
    await dropRequestLimits(page);
  });

  test("says so when the connection was lost, and is loaded again alone", async ({ page }) => {
    await page.setViewportSize(PHONE);
    let isLost = false;
    const asked = [];
    await page.route(isDocument, (route) => {
      asked.push(new URL(route.request().url()).search);
      return isLost ? route.abort("connectionreset") : route.fallback();
    });
    await page.route(/^https:\/\/(images|track)\.example\.com/, (route) => route.abort());
    await openInbox(page, "/acme/t/acme-newsletter");
    await expect(words(page)).toBeVisible();
    isLost = true;
    await page.getByRole("button", { name: "Show images" }).click();
    await expect.poll(() => asked).toHaveLength(2);
    await expect(page.getByText(MISSING)).toHaveCount(0);
    // What a screen reader is told: every text that comes into the notice's place.
    await page.evaluate((text) => {
      window.said = 0;
      const look = (records) => {
        window.said += records.filter(
          ({ target, addedNodes }) =>
            target.closest?.('[role="status"]') &&
            [...addedNodes].some((node) => node.textContent.includes(text)),
        ).length;
      };
      new MutationObserver(look).observe(document.body, { subtree: true, childList: true });
    }, MISSING);
    await page.clock.runFor(8000);
    const notice = page.getByRole("status").filter({ hasText: MISSING });
    await expect(notice).toBeVisible();
    await page.clock.runFor(30_000);
    expect(await page.evaluate(() => window.said)).toBe(1);
    const sizes = await page.evaluate(() => [document.body.scrollWidth, window.innerWidth]);
    expect(sizes[0]).toBeLessThanOrEqual(sizes[1]);
    await expect(again(page)).toBeInViewport({ ratio: 1 });

    isLost = false;
    const requests = [];
    page.on("request", (request) => requests.push(new URL(request.url()).pathname));
    await again(page).click();
    await expect(words(page)).toBeVisible();
    await expect(notice).toHaveCount(0);
    expect(asked).toEqual(["", "?images=1", "?images=1"]);
    expect(requests.filter((path) => path.includes("/messages/"))).toHaveLength(1);
    await expect(page.getByRole("button", { name: "Show images" })).toHaveCount(0);
  });

  test("says so when the server never answers, and takes it back when it does", async ({
    page,
  }) => {
    const slow = await hold(page, isDocument);
    await openInbox(page, "/acme/t/acme-newsletter");
    await slow.isAsked;
    await page.clock.runFor(8000);
    await again(page).focus();
    slow.release();
    await expect(words(page)).toBeVisible();
    await expect(page.getByText(MISSING)).toHaveCount(0);
    // The button went with the notice, and the keyboard stays at the message.
    expect(await isAtMessage(page)).toBe(true);
  });

  test("a late message leaves the keyboard where it is", async ({ page }) => {
    const slow = await hold(page, isDocument);
    await openInbox(page, "/acme/t/acme-newsletter");
    await slow.isAsked;
    await page.clock.runFor(8000);
    await expect(again(page)).toBeVisible();
    const archive = conversation(page).getByRole("button", { name: "Archive" });
    await archive.focus();
    slow.release();
    await expect(page.getByText(MISSING)).toHaveCount(0);
    await expect(archive).toBeFocused();
  });

  test("trying again keeps the place and the keyboard, and can fail again", async ({ page }) => {
    const slow = await hold(page, isDocument);
    await page.setViewportSize({ width: 900, height: 420 });
    await openInbox(page, "/acme/t/acme-redesign");
    await slow.isAsked;
    await page.clock.runFor(8000);
    await again(page).scrollIntoViewIfNeeded();
    const top = () =>
      conversation(page)
        .locator("iframe")
        .evaluate((frame) => Math.round(frame.parentElement.getBoundingClientRect().top));
    const before = await top();
    await again(page).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByText(MISSING)).toHaveCount(0);
    expect(await top()).toBe(before);
    expect(await isAtMessage(page)).toBe(true);
    await page.clock.runFor(8000);
    await expect(page.getByText(MISSING)).toBeVisible();
    expect(await top()).toBe(before);
    slow.release();
  });

  test("can be read when its script is blocked by a second policy", async ({ page }) => {
    await page.route(isDocument, async (route) => {
      const response = await route.fetch();
      const headers = response.headers();
      const policy = `${headers["content-security-policy"]}, script-src 'self'`;
      await route.fulfill({ response, headers: { ...headers, "content-security-policy": policy } });
    });
    await openInbox(page, "/acme/t/acme-newsletter");
    const frame = conversation(page).locator("iframe");
    for (const _try of ["first", "again"]) {
      await expect(frame).toBeHidden();
      await page.clock.runFor(8000);
      await expect(page.getByText(MISSING)).toBeVisible();
      await expect(words(page)).toBeVisible();
      expect((await frame.boundingBox()).height).toBe(480);
      const last = page.frameLocator("iframe").locator("body > :not(script)").last();
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport();
      await again(page).click();
    }
  });

  test("isn't said of a short message, nor of one whose images don't come", async ({
    page,
    server,
  }) => {
    await page.route(/^https:\/\/(images|track)\.example\.com/, () => undefined);
    await openInbox(page, "/acme/t/acme-newsletter");
    await page.getByRole("button", { name: "Show images" }).click();
    await expect(words(page)).toBeVisible();
    await page.clock.runFor(20_000);
    await expect(page.getByText(MISSING)).toHaveCount(0);
    await server.mock("deliver", {
      slug: "acme",
      from: { name: "Ida Berg", address: "ida@fjord.example" },
      subject: "Short",
      text: "Ok",
    });
    await openInbox(page, "/acme/inbox");
    await row(page, "Short").getByRole("link").click();
    await expect(page.frameLocator("iframe").getByText("Ok")).toBeVisible();
    await page.clock.runFor(20_000);
    await expect(page.getByText(MISSING)).toHaveCount(0);
  });
});

const folder = (request) => request.method() === "PATCH" && request.postDataJSON().folder;

test("an undo waits for the move it takes back", async ({ page, server }) => {
  await keepNotices(page);
  await openInbox(page, "/acme/t/acme-newsletter");
  const move = await hold(page, "**/threads", (request) => folder(request) === "archive");
  const events = [];
  const note = (what) => (request) => folder(request) && events.push(`${folder(request)} ${what}`);
  page.on("request", note("asked"));
  page.on("requestfinished", note("done"));
  await conversation(page).getByRole("button", { name: "Archive" }).click();
  await move.isAsked;
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
  move.release();
  await expect
    .poll(() => events)
    .toEqual(["archive asked", "archive done", "inbox asked", "inbox done"]);
  expect(await folderOf(server, "acme-newsletter")).toBe("inbox");
});

const UNKNOWN = "We don't know if this worked";
/** Loses the answers to the changes that `isLost` picks, carried out or not. */
const loseAnswers = (page, isLost, isCarriedOut) =>
  page.route("**/threads", async (route) => {
    if (!isLost(route.request())) {
      return route.fallback();
    }
    if (isCarriedOut) {
      await route.fetch();
    }
    return route.abort("connectionreset");
  });

/** One notice at a time says it, however many answers are lost. */
async function closeUnknown(page) {
  const notice = page.getByRole("dialog").filter({ hasText: UNKNOWN });
  await expect(notice).toHaveCount(1);
  // Its button has a name once the notice is pointed at or focused.
  await notice.hover();
  await notice.getByRole("button", { name: "Close" }).click();
  await expect(notice).toHaveCount(0);
}
const isIdle = (page) =>
  page.evaluate(async () => {
    const { promise, resolve } = Promise.withResolvers();
    requestIdleCallback(resolve);
    await promise;
  });
/** Holds the archiving. On release its answer is lost; carried out, that happened before. */
async function holdLost(page, isCarriedOut) {
  const done = Promise.withResolvers();
  const asked = Promise.withResolvers();
  const released = Promise.withResolvers();
  await page.route("**/threads", async (route) => {
    if (folder(route.request()) !== "archive") {
      return route.fallback();
    }
    asked.resolve();
    if (isCarriedOut) {
      await route.fetch();
    }
    done.resolve();
    await released.promise;
    return route.abort("connectionreset");
  });
  return { isAsked: asked.promise, isDone: done.promise, release: released.resolve };
}
/** The folders this page asks for, from now on. */
function folders(page) {
  const sent = [];
  page.on("request", (request) => folder(request) && sent.push(folder(request)));
  return sent;
}
const isArchive = (request) => folder(request) === "archive";
const isAcme = (request) => request.url().includes("/acme/");
/** Releases a move and waits until its undo has asked where the conversation is and acted on that. */
async function releaseAndLook(page, move) {
  const look = page.waitForRequest((request) => request.url().endsWith("/threads/acme-newsletter"));
  move.release();
  await (await (await look).response()).finished();
  await isIdle(page);
}
async function archive(page, name) {
  await row(page, name).hover();
  await row(page, name).getByRole("button", { name: "Archive" }).click();
}

for (const isCarriedOut of [true, false]) {
  const what = isCarriedOut ? "was carried out" : "never arrived";
  test(`a move whose answer is lost shows what the server has, when it ${what}`, async ({
    page,
    server,
  }) => {
    await openInbox(page, "/acme/inbox");
    await loseAnswers(page, (request) => folder(request) === "archive", isCarriedOut);
    await row(page, "Issue 48").hover();
    await row(page, "Issue 48").getByRole("button", { name: "Archive" }).click();
    await expect(page.getByText(UNKNOWN)).toBeVisible();
    await expect(page.getByText("Nothing was changed")).toHaveCount(0);
    await expect(row(page, "Issue 48")).toHaveCount(isCarriedOut ? 0 : 1);
    expect(await folderOf(server, "acme-newsletter")).toBe(isCarriedOut ? "archive" : "inbox");
  });

  test(`an undo whose move got no answer asks first, when it ${what}`, async ({ page, server }) => {
    await keepNotices(page);
    await openInbox(page, "/acme/inbox");
    const move = await holdLost(page, isCarriedOut);
    const sent = folders(page);
    await archive(page, "Issue 48");
    await move.isAsked;
    await page.getByRole("button", { name: "Undo" }).click();
    await releaseAndLook(page, move);
    await expect(row(page, "Issue 48")).toBeVisible();
    await expect.poll(() => folderOf(server, "acme-newsletter")).toBe("inbox");
    expect(sent).toEqual(isCarriedOut ? ["archive", "inbox"] : ["archive"]);
    await expect(page.getByText(UNKNOWN)).toHaveCount(0);
  });

  test(`a late undo leaves what another tab decided since, when the move ${what}`, async ({
    page,
    context,
    server,
  }) => {
    await keepNotices(page);
    await openInbox(page, "/acme/inbox");
    const move = await holdLost(page, isCarriedOut);
    const sent = folders(page);
    await archive(page, "Issue 48");
    await move.isAsked;
    await move.isDone;
    await page.getByRole("button", { name: "Undo" }).click();
    const tab = await context.newPage();
    await openInbox(tab, "/acme/t/acme-newsletter");
    await conversation(tab).getByRole("button", { name: "Move to trash" }).click();
    await expect.poll(() => folderOf(server, "acme-newsletter")).toBe("trash");
    await releaseAndLook(page, move);
    await expect(row(page, "Issue 48")).toHaveCount(0);
    expect(sent).toEqual(["archive"]);
    expect(await folderOf(server, "acme-newsletter")).toBe("trash");
  });
}

test("a late undo after a confirmed move leaves what another tab decided since", async ({
  page,
  context,
  server,
}) => {
  await keepNotices(page);
  await openInbox(page, "/acme/inbox");
  const move = await hold(page, "**/threads", isArchive, async (route) => {
    await context.request.fetch(`${server.origin}${new URL(route.request().url()).pathname}`, {
      method: "PATCH",
      headers: route.request().headers(),
      data: { uuids: ["acme-newsletter"], folder: "trash" },
    });
    return route.fulfill({ json: { data: { changed: 1 } } });
  });
  const sent = folders(page);
  await archive(page, "Issue 48");
  await move.isAsked;
  await page.getByRole("button", { name: "Undo" }).click();
  await releaseAndLook(page, move);
  await expect(row(page, "Issue 48")).toHaveCount(0);
  expect(sent).toEqual(["archive"]);
  expect(await folderOf(server, "acme-newsletter")).toBe("trash");
});

test("a lost move that is carried out after its undo still shows", async ({ page, server }) => {
  await page.clock.install();
  await keepNotices(page);
  await openInbox(page, "/acme/inbox");
  let carryOut;
  const move = await hold(
    page,
    "**/threads",
    (request) => folder(request) === "archive",
    (route) => {
      const request = route.request();
      const options = {
        method: request.method(),
        headers: request.headers(),
        data: request.postData(),
      };
      carryOut = () => page.request.fetch(request.url(), options);
      return route.abort("connectionreset");
    },
  );
  await archive(page, "Issue 48");
  await move.isAsked;
  await page.getByRole("button", { name: "Undo" }).click();
  await releaseAndLook(page, move);
  await expect(row(page, "Issue 48")).toBeVisible();
  expect((await carryOut()).status()).toBe(200);
  expect(await folderOf(server, "acme-newsletter")).toBe("archive");
  await page.clock.runFor(21_000);
  await expect(row(page, "Issue 48")).toHaveCount(0);
});

for (const [what, lose] of Object.entries({
  "nor its undo": (page) => loseAnswers(page, (request) => folder(request) === "inbox", false),
  "nor the question where it is": (page) =>
    page.route("**/threads/acme-newsletter", (route) => route.abort("connectionreset")),
})) {
  test(`when neither the move ${what} gets an answer, that is said`, async ({ page }) => {
    await keepNotices(page);
    await openInbox(page, "/acme/inbox");
    const move = await holdLost(page, true);
    await lose(page);
    await archive(page, "Issue 48");
    await move.isAsked;
    await page.getByRole("button", { name: "Undo" }).click();
    move.release();
    await expect(page.getByText(UNKNOWN)).toHaveCount(1);
  });
}

test("an undo takes back only what the server didn't refuse", async ({ page, server }) => {
  await keepNotices(page);
  await openInbox(page);
  const refused = await hold(
    page,
    "**/threads",
    (request) => isArchive(request) && !isAcme(request),
    (route) => route.fulfill({ status: 403, json: { message: "Not allowed here" } }),
  );
  const taken = await hold(page, "**/threads", (r) => isArchive(r) && isAcme(r));
  const back = [];
  page.on("request", (request) => folder(request) === "inbox" && back.push(isAcme(request)));
  for (const name of ["New website for Fjord Hotel", "Oferta na kawę"]) {
    await row(page, name).getByRole("checkbox").click();
  }
  await page
    .getByRole("toolbar", { name: "Selected conversations" })
    .getByRole("button", { name: "Archive" })
    .click();
  await Promise.all([refused.isAsked, taken.isAsked]);
  await page.getByRole("button", { name: "Undo" }).click();
  refused.release();
  taken.release();
  await expect(page.getByText("Not allowed here")).toBeVisible();
  await expect.poll(() => back).toEqual([true]);
  await expect.poll(() => folderOf(server, "acme-redesign")).toBe("inbox");
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  await expect(row(page, "Oferta na kawę")).toBeVisible();
});

for (const isLost of [false, true]) {
  const what = isLost ? "whose deletion got no answer" : "deleted for good";
  test(`the undo key doesn't bring back mail ${what}`, async ({ page }) => {
    await openInbox(page, "/acme/inbox");
    await row(page, "Issue 48").hover();
    await row(page, "Issue 48").getByRole("button", { name: "Move to trash" }).click();
    await page.getByRole("link", { name: "Trash" }).click();
    if (isLost) {
      await loseAnswers(page, (request) => request.method() === "DELETE", true);
    }
    await row(page, "Issue 48").getByRole("checkbox").click();
    const forever = { name: "Delete forever" };
    await page
      .getByRole("toolbar", { name: "Selected conversations" })
      .getByRole("button", forever)
      .click();
    await page.getByRole("alertdialog").getByRole("button", forever).click();
    await expect(page.getByText(isLost ? UNKNOWN : "Conversation deleted")).toBeVisible();
    await page
      .getByRole("navigation", { name: "Mail" })
      .getByRole("link", { name: /^Inbox/ })
      .click();
    await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
    await expect(row(page, "Issue 48")).toHaveCount(0);
    // Nothing the server says from now on could take the row away again.
    await page.route("**/threads?*", () => {});
    await page.evaluate(() => {
      window.appeared = false;
      new MutationObserver(() => {
        window.appeared ||= [...document.querySelectorAll("[data-row]")].some((item) =>
          item.textContent.includes("Issue 48"),
        );
      }).observe(document.body, { childList: true, subtree: true });
    });
    const sent = folders(page);
    if (isLost) {
      await releaseAndLook(page, { release: () => void page.keyboard.press("z") });
    } else {
      await page.keyboard.press("z");
      await expect(page.getByText("Already deleted")).toBeVisible();
    }
    await isIdle(page);
    expect(await page.evaluate(() => window.appeared)).toBe(false);
    expect(sent).toEqual([]);
  });
}

/** What the page gets after the headers of a success: a body that breaks off, or half of one. */
const halves = { "breaks off": true, "isn't whole": false };
for (const [what, isBroken] of Object.entries(halves)) {
  test(`an answer that ${what} after its headers isn't called a failure`, async ({ page }) => {
    await page.addInitScript((isBroken) => {
      const ask = window.fetch;
      window.fetch = async (url, options) => {
        const response = await ask(url, options);
        if (!["PATCH", "DELETE"].includes(options?.method)) {
          return response;
        }
        const body = new ReadableStream({
          start: (stream) => stream.enqueue(new TextEncoder().encode('{"data":{"chan')),
          pull: (stream) => (isBroken ? stream.error(new TypeError("lost")) : stream.close()),
        });
        return new Response(body, { status: 200 });
      };
    }, isBroken);
    await openInbox(page, "/acme/inbox");
    await row(page, "Issue 48").hover();
    await row(page, "Issue 48").getByRole("button", { name: "Move to trash" }).click();
    await closeUnknown(page);
    await expect(row(page, "Issue 48")).toHaveCount(0);
    await page.getByRole("link", { name: "Trash" }).click();
    await row(page, "Issue 48").getByRole("checkbox").click();
    const forever = { name: "Delete forever" };
    await page
      .getByRole("toolbar", { name: "Selected conversations" })
      .getByRole("button", forever)
      .click();
    await page.getByRole("alertdialog").getByRole("button", forever).click();
    await expect(page.getByText(UNKNOWN)).toHaveCount(1);
    await expect(row(page, "Issue 48")).toHaveCount(0);
    await expect(page.getByText("That didn't work")).toHaveCount(0);
  });
}

test.describe("with the app's own limit for a request", () => {
  test.use({ requestLimit: "on" });

  test("a change without an answer is given up after 30 s, and not before", async ({ page }) => {
    await page.clock.install();
    await openInbox(page, "/acme/inbox");
    const move = await hold(page, "**/threads", (request) => request.method() === "PATCH");
    const lost = page.waitForEvent("requestfailed", (request) => request.method() === "PATCH");
    await expect(row(page, "Issue 48")).toBeVisible();
    await stopClock(page);
    await archive(page, "Issue 48");
    await move.isAsked;
    await page.clock.runFor(29_900);
    await expect(row(page, "Issue 48")).toHaveCount(0);
    await expect(page.getByText(UNKNOWN)).toHaveCount(0);
    await page.clock.runFor(200);
    await lost;
    await expect(page.getByText(UNKNOWN)).toBeVisible();
    move.release();
  });
});

test("the notice that nobody answered stays for 20 s, and can be closed before", async ({
  page,
}) => {
  await page.clock.install();
  await dropRequestLimits(page);
  const answers = await countAnswers(page);
  await openInbox(page, "/acme/inbox");
  await expect(row(page, "Issue 48")).toBeVisible();
  await stopClock(page);
  await loseAnswers(page, (request) => request.method() === "PATCH", false);
  await archive(page, "Issue 48");
  await expect(page.getByText(UNKNOWN)).toBeVisible();
  await page.clock.runFor(15_000);
  // Another lost answer starts the time again.
  const before = await answers();
  await archive(page, "New website for Fjord Hotel");
  await expect.poll(answers).toBeGreaterThan(before);
  await page.clock.runFor(15_000);
  await expect(page.getByText(UNKNOWN)).toHaveCount(1);
  await page.clock.runFor(6000);
  await page.clock.resume();
  await expect(page.getByText(UNKNOWN)).toHaveCount(0);

  await archive(page, "Issue 48");
  await closeUnknown(page);

  await archive(page, "Issue 48");
  await expect(page.getByText(UNKNOWN)).toBeVisible();
  await page.keyboard.press("F6");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Escape");
  await expect(page.getByText(UNKNOWN)).toHaveCount(0);
});

test("a list that couldn't be read again is read with a later summary", async ({ page }) => {
  await page.clock.install();
  await dropRequestLimits(page);
  await openInbox(page, "/acme/inbox");
  await expect(row(page, "Issue 48")).toBeVisible();
  await stopClock(page);
  await loseAnswers(page, (request) => folder(request) === "archive", true);
  let isRefused = true;
  await page.route("**/threads?*", (route) =>
    isRefused ? route.fulfill({ status: 403, json: { message: "No" } }) : route.fallback(),
  );
  await archive(page, "Issue 48");
  await expect(page.getByText(UNKNOWN)).toBeVisible();
  // The new version of the project is known after this, and the list still isn't.
  await page.clock.runFor(21_000);
  await expect(row(page, "Issue 48")).toBeVisible();
  isRefused = false;
  await passUntil(page, () => row(page, "Issue 48").count(), 0);
});

test("a lost move shows as soon as the connection is back", async ({ page, server }) => {
  await openInbox(page, "/acme/inbox");
  await page.route("**/threads", async (route) => {
    if (!folder(route.request())) {
      return route.fallback();
    }
    await route.fetch();
    await page.context().setOffline(true);
    return route.abort("connectionreset");
  });
  await row(page, "Issue 48").hover();
  await row(page, "Issue 48").getByRole("button", { name: "Archive" }).click();
  await expect(page.getByText(UNKNOWN)).toBeVisible();
  await expect(row(page, "Issue 48")).toBeVisible();
  expect(await folderOf(server, "acme-newsletter")).toBe("archive");
  await page.context().setOffline(false);
  await expect(row(page, "Issue 48")).toHaveCount(0);
});

for (const isCarriedOut of [true, false]) {
  const what = isCarriedOut ? "was carried out" : "never arrived";
  test(`the read mark of an opened conversation is lost without a notice, when it ${what}`, async ({
    page,
  }) => {
    const opened = row(page, "New website for Fjord Hotel");
    const unread = opened.getByRole("img", { name: "Unread" });
    await openInbox(page, "/acme/inbox");
    await expect(unread).toBeVisible();
    await page.route("**/threads", async (route) => {
      if (route.request().method() !== "PATCH") {
        return route.fallback();
      }
      if (isCarriedOut) {
        await route.fetch();
      }
      await page.context().setOffline(true);
      return route.abort("connectionreset");
    });
    const lost = page.waitForEvent("requestfailed", (request) => request.method() === "PATCH");
    await opened.getByRole("link").click();
    await lost;
    await expect(unread).toBeVisible();
    // Coming back asks more than once, and a newer question aborts an older one.
    const list = page.waitForEvent("requestfinished", (request) =>
      new URL(request.url()).pathname.endsWith("/acme/threads"),
    );
    await page.context().setOffline(false);
    await list;
    await expect(unread).toHaveCount(isCarriedOut ? 0 : 1);
    await expect(page.getByText(UNKNOWN)).toHaveCount(0);

    // The user's own change says so.
    const button = isCarriedOut ? "Mark as unread" : "Mark as read";
    await opened.hover();
    await opened.getByRole("button", { name: button }).click();
    await expect(page.getByText(UNKNOWN)).toBeVisible();
  });
}

/** The unread mail in the list's head and in the title. */
const unreadCounts = async (page) => [
  await page
    .getByRole("region", { name: "Inbox" })
    .getByText(/^\d+ unread$/)
    .textContent(),
  await page.title(),
];

for (const isFresh of [true, false]) {
  const what = isFresh ? "after" : "without";
  test(`a refusal ${what} a newer summary leaves the unread count right`, async ({ page }) => {
    await page.clock.install();
    await dropRequestLimits(page);
    await openInbox(page, "/acme/inbox");
    await expect(row(page, "Issue 48")).toBeVisible();
    const before = await unreadCounts(page);
    const move = await hold(page, "**/threads", isArchive, (route) =>
      route.fulfill({ status: 403, json: { message: "Not allowed here" } }),
    );
    await archive(page, "Issue 48");
    await move.isAsked;
    await expect.poll(() => unreadCounts(page)).not.toEqual(before);
    if (isFresh) {
      await page.clock.runFor(21_000);
      await expect.poll(() => unreadCounts(page)).toEqual(before);
    }
    // So the count is what the app makes of it, not the next answer.
    await page.route("**/inbox/summary", (route) => route.abort("connectionreset"));
    move.release();
    await expect(page.getByText("Not allowed here")).toBeVisible();
    await expect(row(page, "Issue 48")).toBeVisible();
    await isIdle(page);
    expect(await unreadCounts(page)).toEqual(before);
  });
}

const selection = (page) => page.getByRole("toolbar", { name: "Selected conversations" });
/** The conversations each change from this page names, from now on. */
function changes(page) {
  const sent = [];
  page.on("request", (request) => folder(request) && sent.push(request.postDataJSON().uuids));
  return sent;
}

test("a row that a refresh takes away is no longer selected, and the others are", async ({
  page,
}) => {
  await page.clock.install();
  await dropRequestLimits(page);
  await openInbox(page, "/acme/inbox");
  await expect(row(page, "Issue 48")).toBeVisible();
  await stopClock(page);
  await loseAnswers(page, isArchive, true);
  let isRefused = true;
  await page.route("**/threads?*", (route) =>
    isRefused ? route.fulfill({ status: 403, json: { message: "No" } }) : route.fallback(),
  );
  await archive(page, "Issue 48");
  await expect(page.getByText(UNKNOWN)).toBeVisible();
  for (const name of ["Issue 48", "New website for Fjord Hotel"]) {
    await row(page, name).getByRole("checkbox").click();
  }
  await expect(selection(page)).toContainText("2 selected");
  isRefused = false;
  await passUntil(page, () => row(page, "Issue 48").count(), 0);
  await page.clock.resume();
  await expect(selection(page)).toContainText("1 selected");
  const sent = changes(page);
  await selection(page).getByRole("button", { name: "Move to trash" }).click();
  await expect.poll(() => sent).toEqual([["acme-redesign"]]);
});

test("a row that an undo takes away is no longer selected", async ({ page, server }) => {
  await openInbox(page, "/acme/inbox");
  await archive(page, "Issue 48");
  await expect.poll(() => folderOf(server, "acme-newsletter")).toBe("archive");
  await page.getByRole("link", { name: "Archive" }).click();
  await row(page, "Issue 48").getByRole("checkbox").click();
  await expect(selection(page)).toContainText("1 selected");
  await page.keyboard.press("z");
  await expect(row(page, "Issue 48")).toHaveCount(0);
  await expect(selection(page)).toHaveCount(0);
  await expect.poll(() => folderOf(server, "acme-newsletter")).toBe("inbox");
  const sent = changes(page);
  await page.keyboard.press("#");
  await isIdle(page);
  expect(sent).toEqual([]);
});

test("a move that is refused for one project and lost for another says both", async ({ page }) => {
  await openInbox(page);
  await page.route("**/threads", (route) =>
    isArchive(route.request())
      ? isAcme(route.request())
        ? route.abort("connectionreset")
        : route.fulfill({ status: 403, json: { message: "Not allowed here" } })
      : route.fallback(),
  );
  for (const name of ["New website for Fjord Hotel", "Oferta na kawę"]) {
    await row(page, name).getByRole("checkbox").click();
  }
  await selection(page).getByRole("button", { name: "Archive" }).click();
  await expect(page.getByText("Not allowed here")).toBeVisible();
  await expect(page.getByText(UNKNOWN)).toBeVisible();
});

test("a move that fails late leaves the undo of the next one", async ({ page, server }) => {
  await openInbox(page, "/acme/inbox");
  const first = await hold(
    page,
    "**/threads",
    (request) => request.postDataJSON()?.uuids?.includes("acme-newsletter"),
    (route) => route.fulfill({ status: 500, json: { message: "Internal error" } }),
  );
  await row(page, "Issue 48").hover();
  await row(page, "Issue 48").getByRole("button", { name: "Archive" }).click();
  await first.isAsked;
  await row(page, "New website for Fjord Hotel").hover();
  const moved = page.waitForResponse((response) => folder(response.request()) === "archive");
  await row(page, "New website for Fjord Hotel").getByRole("button", { name: "Archive" }).click();
  await moved;
  first.release();
  await expect(page.getByText("That didn't work")).toBeVisible();
  await page.keyboard.press("z");
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  await expect.poll(() => folderOf(server, "acme-redesign")).toBe("inbox");
});

test("no action claims a result when its answer is lost", async ({ page }) => {
  await openInbox(page, "/acme/inbox");
  await loseAnswers(page, (request) => ["PATCH", "DELETE"].includes(request.method()), true);
  const bar = page.getByRole("toolbar", { name: "Selected conversations" });
  const names = ["New website for Fjord Hotel", "Issue 48"];
  const pick = async () => {
    for (const name of names) {
      await row(page, name).getByRole("checkbox").click();
    }
  };
  const lose = async (action) => {
    await action();
    await closeUnknown(page);
  };
  await lose(() =>
    row(page, names[0])
      .getByRole("button", { name: /^(Star|Remove star)$/ })
      .click(),
  );
  await pick();
  await lose(() => bar.getByRole("button", { name: /Mark as (un)?read/ }).click());
  await pick();
  await lose(() => bar.getByRole("button", { name: "Move to trash" }).click());
  await expect(row(page, names[1])).toHaveCount(0);
  await page.getByRole("link", { name: "Trash" }).click();
  await row(page, names[1]).getByRole("checkbox").click();
  await bar.getByRole("button", { name: "Delete forever" }).click();
  await lose(() =>
    page.getByRole("alertdialog").getByRole("button", { name: "Delete forever" }).click(),
  );
  await expect(row(page, names[1])).toHaveCount(0);
  await expect(page.getByText("Conversation deleted")).toHaveCount(0);
});

test("only a uuid opens a draft from the address", async ({ page }) => {
  const asked = [];
  page.on("request", (request) => asked.push(request.url()));
  await openInbox(page, "/acme/inbox?compose=acme/..%5Cthreads%5Cacme-redesign");
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  await expect(composer(page)).toHaveCount(0);
  expect(asked.filter((url) => /\/api\/.*(drafts|acme-redesign)/.test(url))).toEqual([]);
});

test("a sender that failed every check is called out", async ({ page }) => {
  await openInbox(page, "/acme/t/acme-unverified");
  await expect(
    page.getByText("This is probably fake: it doesn't come from acme.example"),
  ).toBeVisible();
  const evidence = conversation(page).getByRole("article").first();
  await expect(evidence).toContainText("Sending server (SPF): failed");
  await expect(evidence).toContainText("Its links lead to storage-upgrade.example.net");
  await expect(evidence).toContainText("None leads to acme.example");
  await page.goto("/_/inbox/acme/t/acme-redesign");
  await expect(conversation(page).getByRole("article").first()).toBeVisible();
  await expect(page.getByText("probably fake")).toHaveCount(0);
  await expect(page.getByText("Confirmed: this comes from").first()).toBeVisible();
  await expect(page.getByText("Sending server (SPF)")).toHaveCount(0);
  await page.getByRole("button", { name: "How we know" }).first().click();
  await expect(page.getByText("Sending server (SPF): passed")).toBeVisible();
});

test("the original message can be read and downloaded", async ({ page }) => {
  await openInbox(page, "/acme/t/acme-unverified");
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Show original" }).click();
  const dialog = page.getByRole("dialog", { name: "Original message" });
  await expect(dialog.getByText(/Subject:/)).toBeVisible();
  const download = page.waitForEvent("download");
  await dialog.getByRole("link", { name: "Download" }).click();
  expect((await download).suggestedFilename()).toBe("message.eml");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("archiving goes on to the next conversation and can be undone", async ({ page, server }) => {
  await keepNotices(page);
  await openInbox(page, "/acme/inbox");
  await row(page, "New website for Fjord Hotel").getByRole("link").click();
  const panel = conversation(page);
  await panel.getByRole("button", { name: "Archive" }).click();
  await expect(panel.getByRole("heading", { level: 2 })).toHaveText(/Issue 48/);
  await expect(row(page, "New website for Fjord Hotel")).toHaveCount(0);
  await expect.poll(() => folderOf(server, "acme-redesign")).toBe("archive");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  await expect.poll(() => folderOf(server, "acme-redesign")).toBe("inbox");
});

test("a move the server refuses is put back and said", async ({ page, server }) => {
  await openInbox(page, "/acme/inbox");
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  await server.mock("fail", { method: "PATCH", path: "/threads", status: 500, times: 1 });
  await row(page, "New website for Fjord Hotel").hover();
  await row(page, "New website for Fjord Hotel")
    .getByRole("button", { name: "Move to trash" })
    .click();
  await expect(page.getByText("That didn't work")).toBeVisible();
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  expect(await folderOf(server, "acme-redesign")).toBe("inbox");
});

test("several conversations are moved at once", async ({ page, server }) => {
  await openInbox(page, "/acme/inbox");
  for (const subject of ["New website for Fjord Hotel", "Issue 48"]) {
    await row(page, subject).getByRole("checkbox").click();
  }
  const bar = page.getByRole("toolbar", { name: "Selected conversations" });
  await expect(bar).toContainText("2");
  await bar.getByRole("button", { name: "Move to trash" }).click();
  await expect(page.getByText("Moved to trash: 2 conversations")).toBeVisible();
  await expect.poll(() => folderOf(server, "acme-newsletter")).toBe("trash");
  expect(await folderOf(server, "acme-redesign")).toBe("trash");
  await page.getByRole("link", { name: "Trash" }).click();
  await row(page, "Issue 48").getByRole("checkbox").click();
  await bar.getByRole("button", { name: "Delete forever" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete forever" }).click();
  await expect(row(page, "Issue 48")).toHaveCount(0);
  await expect.poll(() => folderOf(server, "acme-newsletter")).toBeUndefined();
});

test("deleting what is already gone doesn't claim to have deleted it", async ({ page, server }) => {
  await openInbox(page, "/acme/inbox");
  await row(page, "Issue 48").hover();
  await row(page, "Issue 48").getByRole("button", { name: "Move to trash" }).click();
  await expect.poll(() => folderOf(server, "acme-newsletter")).toBe("trash");
  await page.getByRole("link", { name: "Trash" }).click();
  await row(page, "Issue 48").getByRole("checkbox").click();
  // Deleted on another device, and the answer says that nothing changed.
  await page.route("**/threads", async (route) => {
    if (route.request().method() === "DELETE") {
      await route.fetch();
    }
    return route.continue();
  });
  await page.getByRole("button", { name: "Delete forever" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete forever" }).click();
  await expect(page.getByText("Already deleted")).toBeVisible();
});

test("the keyboard does the daily work", async ({ page, server }) => {
  await openInbox(page, "/acme/inbox");
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  await page.keyboard.press("j");
  await expect(row(page, "New website for Fjord Hotel").getByRole("link")).toBeFocused();
  await page.keyboard.press("j");
  await expect(row(page, "Issue 48").getByRole("link")).toBeFocused();
  await page.keyboard.press("Enter");
  const title = conversation(page).getByRole("heading", { level: 2 });
  await expect(title).toHaveText(/Issue 48/);
  await page.keyboard.press("k");
  await expect(title).toHaveText("New website for Fjord Hotel");
  await page.keyboard.press("e");
  await expect(title).toHaveText(/Issue 48/);
  await page.keyboard.press("z");
  await expect.poll(() => folderOf(server, "acme-redesign")).toBe("inbox");
  await page.keyboard.press("Escape");
  await expect(conversation(page)).toHaveCount(0);
  await expect(row(page, "Issue 48").getByRole("link")).toBeFocused();
  await page.keyboard.press("?");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Keyboard shortcuts/ })).toHaveCount(0);
  await expect(row(page, "Issue 48")).toBeVisible();
  await page.keyboard.press("/");
  await expect(page.getByRole("textbox", { name: "Search Acme Studio" })).toBeFocused();
});

for (const [key, folder] of [
  ["e", "archive"],
  ["#", "trash"],
  ["!", "spam"],
]) {
  test(`after ${key} in the list the keyboard is on the next conversation`, async ({
    page,
    server,
  }) => {
    await openInbox(page, "/acme/inbox");
    const items = page.getByRole("list", { name: "Conversations" }).getByRole("listitem");
    await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    const third = await items.nth(2).getByRole("link").getAttribute("href");
    await page.keyboard.press(key);
    await expect(row(page, "Issue 48")).toHaveCount(0);
    await expect(items.nth(1).getByRole("link")).toBeFocused();
    await expect(items.nth(1).getByRole("link")).toHaveAttribute("href", third);
    await expect.poll(() => folderOf(server, "acme-newsletter")).toBe(folder);
  });
}

test("after the last row leaves the list the keyboard is on the one before it", async ({
  page,
}) => {
  await openInbox(page, "/northwind/inbox");
  const items = page.getByRole("list", { name: "Conversations" }).getByRole("listitem");
  await expect(items.first()).toBeVisible();
  const count = await items.count();
  await items.last().getByRole("link").focus();
  await page.keyboard.press("e");
  await expect(items).toHaveCount(count - 1);
  await expect(items.last().getByRole("link")).toBeFocused();
});

test("a conversation never opened says that it isn't available offline", async ({
  page,
  context,
}) => {
  await openInbox(page, "/acme/inbox");
  await expect(row(page, "Issue 48")).toBeVisible();
  await context.setOffline(true);
  await page.evaluate(() => {
    history.pushState(null, "", "/_/inbox/acme/t/acme-hostile");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(conversation(page).getByText("isn't available offline")).toBeVisible();
  await context.setOffline(false);
  await expect(conversation(page).getByRole("heading", { level: 2 })).toBeVisible();
  await expect(page.getByText("isn't available offline")).toHaveCount(0);
});

test("search takes operators, and clearing it goes back", async ({ page }) => {
  await openInbox(page, "/acme/inbox");
  const search = page.getByRole("textbox", { name: "Search Acme Studio" });
  await search.click();
  await page.getByRole("button", { name: "From", exact: true }).click();
  await expect(search).toHaveValue("from:");
  await search.pressSequentially("nora");
  await search.press("Enter");
  await expect(page).toHaveURL(/\/_\/inbox\/acme\/search\?q=from%3Anora/);
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  await expect(row(page, "Issue 48")).toHaveCount(0);
  await page.getByRole("textbox", { name: "Search Acme Studio" }).fill("nothing-has-this-word");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Nothing found" })).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(row(page, "Issue 48")).toBeVisible();
});

test("new mail shows up when the app looks again", async ({ page, server }) => {
  await openInbox(page);
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  await server.mock("deliver", {
    slug: "acme",
    from: { name: "Ida Berg", address: "ida@fjord.example" },
    subject: "Keys for the workshop",
    text: "They are at the desk.",
  });
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await expect(row(page, "Keys for the workshop")).toBeVisible();
});

test("a list that can't load says so and tries again", async ({ page, server }) => {
  await server.mock("fail", { path: "/threads", status: 500, times: 20 });
  await openInbox(page, "/acme/inbox");
  await expect(page.getByText("Your mail didn't load")).toBeVisible();
  await server.mock("fail", { path: "/threads", status: 500, times: 0 });
  await page.getByRole("alert").getByRole("button", { name: "Try again" }).click();
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
});

test("an empty mailbox and a session that ended say what to do", async ({ page, server }) => {
  await openInbox(page, "/kite/inbox");
  await expect(page.getByRole("heading", { name: "You're all caught up" })).toBeVisible();
  await server.mock("signOut");
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page).toHaveURL("/_/admin/instance/login?next=%2F_%2Finbox%2Fkite%2Finbox");
  await expect(page.locator("#root")).toHaveCount(0);
});

test("a refused API with a valid page session never sends the window through a reload loop", async ({
  page,
  server,
}) => {
  await openInbox(page, "/kite/inbox");
  await expect(page.getByRole("heading", { name: "You're all caught up" })).toBeVisible();
  const navigations = [];
  page.on("framenavigated", (frame) => navigations.push(frame.url()));
  await server.mock("fail", { path: "/summary", status: 401, times: 1 });
  await page.getByRole("button", { name: "Refresh" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Check your sign-in" });
  await expect(dialog).toBeVisible();
  await expect(page.locator("main")).toHaveCount(0);
  await page.route("**/api/instance/inbox/summary", (route) => route.fulfill({ status: 204 }), {
    times: 1,
  });
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(page.locator("main")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "You're all caught up" })).toBeVisible();
  expect(navigations).toEqual([]);
});

test.describe("on a phone", () => {
  test.use({ contextOptions: { viewport: PHONE, hasTouch: true, isMobile: true } });

  test("list, conversation and back are full-screen steps", async ({ page }) => {
    await openInbox(page);
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("link", { name: "Acme Studio" }).click();
    await expect(page).toHaveURL(/\/_\/inbox\/acme\/inbox$/);
    const list = page.locator("[data-list]");
    await expect(row(page, "Aisha Bello").first()).toBeVisible();
    await list.evaluate((element) => element.scrollTo(0, 200));
    await page.touchscreen.tap(150, 450);
    const panel = conversation(page);
    await expect(panel).toBeInViewport({ ratio: 1 });
    expect((await panel.boundingBox()).width).toBe(PHONE.width);
    await page.goBack();
    await expect(panel).toHaveCount(0);
    expect(await list.evaluate((element) => element.scrollTop)).toBe(200);
  });

  test("nothing scrolls sideways and every control is big enough", async ({ page }) => {
    for (const path of [
      "/",
      "/acme/t/acme-redesign",
      "/acme/t/acme-newsletter",
      "/acme/t/acme-draft?compose=acme/5eed0000-0000-4000-8000-000000000001",
      "/_/settings/mailboxes",
      "/_/settings/mailboxes?edit=kite",
      "/_/settings/import",
      "/_/settings/unrouted",
      "/_/settings/notifications",
    ]) {
      await part(path, async () => {
        await page.goto(`/_/inbox${path}`);
        await page.waitForLoadState("networkidle");
        const found = await page.evaluate(() => {
          const wide = [...document.querySelectorAll("main, main *")].filter(
            (element) =>
              element.checkVisibility() &&
              element.getBoundingClientRect().right > innerWidth + 1 &&
              !element.closest(".no-scrollbar, .truncate"),
          ).length;
          const small = document
            .querySelectorAll(
              "main button, main a, main [role=checkbox], main input:not([aria-hidden]), nav a",
            )
            .values()
            .filter((element) => element.checkVisibility() && !element.closest("[inert]"))
            .filter((element) => {
              const box = (
                element.closest("label, form.h-9, [data-field]") ?? element
              ).getBoundingClientRect();
              const before = getComputedStyle(element, "::before");
              const extra = before.position === "absolute" ? -2 * Number.parseFloat(before.top) : 0;
              const side = before.position === "absolute" ? -2 * Number.parseFloat(before.left) : 0;
              const after = getComputedStyle(element, "::after");
              const isWholeRow = after.position === "absolute" && after.inset === "0px";
              return (
                box.width > 0 &&
                !isWholeRow &&
                (box.height + Math.max(extra || 0, 0) < 44 ||
                  box.width + Math.max(side || 0, 0) < 44)
              );
            })
            .map((element) => element.outerHTML.slice(0, 200))
            .toArray();
          return { wide, small, page: document.documentElement.scrollWidth };
        });
        expect.soft(found, path).toEqual({ wide: 0, small: [], page: PHONE.width });
      });
    }
  });

  test("Undo is within a thumb's reach", async ({ page }) => {
    await keepNotices(page);
    await openInbox(page, "/acme/t/acme-newsletter");
    await page.getByRole("button", { name: "Archive" }).click();
    await expect(page.getByText("Archived: Issue 48: Five papers worth touching")).toBeVisible();
    const notice = await page.getByRole("dialog").filter({ hasText: "Archived" }).boundingBox();
    expect(notice.height).toBeLessThanOrEqual(80);
    const undo = page.getByRole("button", { name: "Undo" });
    await expect.poll(async () => (await undo.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await undo.click();
    await expect(row(page, "Issue 48")).toBeVisible();
  });
});

test("an undo gives the keyboard the conversation it brings back", async ({ page }) => {
  await keepNotices(page);
  await openInbox(page, "/acme/inbox");
  await expect(row(page, "Issue 48")).toBeVisible();
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await page.keyboard.press("e");
  await expect(row(page, "Issue 48")).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(row(page, "Issue 48").getByRole("link")).toBeFocused();
  // The notice is gone, and the focus didn't go with it.
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await expect(row(page, "Issue 48").getByRole("link")).toBeFocused();

  await page.keyboard.press("Enter");
  await conversation(page).getByRole("button", { name: "Archive" }).click();
  const title = conversation(page).getByRole("heading", { level: 2 });
  await expect(title).not.toHaveText(/Issue 48/);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await expect(row(page, "Issue 48").getByRole("link")).toBeFocused();
  await expect(title).not.toHaveText(/Issue 48/);
});

test("an address with an unknown project says so and leads back", async ({ page }) => {
  await openInbox(page, "/nosuch/inbox");
  await expect(page.getByRole("alert")).toContainText("There is no such project");
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await page.getByRole("link", { name: "Show all projects" }).click();
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
});
