// What the inbox app may claim about a draft: sent, not sent or unknown, saved or not, deleted or not
// (docs/design/16-inbox.md, section 11).
import { truncateSync, writeFileSync } from "node:fs";
import {
  addRecipient,
  broken,
  composer,
  dropRequestLimits,
  expect,
  hold,
  oneFile,
  openInbox,
  opens,
  outbound,
  quoted,
  row,
  saved,
  sayOnline,
  startMessage,
  stopClock,
  test,
  withMethod,
} from "../inbox-helpers.js";

const UNSURE = "We don't know yet if this was sent";
const NOTICE =
  "This browser can't keep unsaved text. Stay online and don't close the window before it says Saved.";
const CODE = "<pre><code>if ok:\n    commit()\n    notify()</code></pre>";

const send = (panel) => panel.getByRole("button", { name: "Send", exact: true }).click();
const state = (panel) => panel.getByTestId("save-state");
const subject = (panel) => panel.getByRole("textbox", { name: "Subject" });

const picker = (panel) => panel.locator('input[type="file"]');
const files = (panel) => panel.getByRole("list", { name: "Attachments" }).getByRole("listitem");
const attached = (panel) => files(panel).filter({ has: panel.page().getByRole("link") });

/** The server takes the first send, and its answer never arrives. */
async function loseAnswer(page) {
  let isLost = false;
  await page.route("**/send", async (route) => {
    if (isLost) {
      return route.fallback();
    }
    isLost = true;
    await route.fetch();
    return route.abort("connectionreset");
  });
}

/** Picks the missing file again, once this window no longer has it. */
async function chooseAgain(page, panel) {
  const choosing = page.waitForEvent("filechooser");
  await panel.getByRole("button", { name: "Choose plan.txt again" }).click();
  await (await choosing).setFiles(oneFile);
}

const fullDevice = (page) =>
  page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });

/** Reloads and answers whether the page asked first; then it stays. */
async function reloadAsks(page) {
  const answer = Promise.race([
    page.waitForEvent("dialog").then(async (dialog) => {
      await dialog.dismiss();
      return true;
    }),
    page.waitForEvent("load").then(() => false),
  ]);
  await page.evaluate(() => void setTimeout(() => location.reload()));
  return answer;
}

/** The same draft in another browser. */
async function elsewhere(browser, server, title) {
  const [{ uuid }] = await outbound(server, title);
  const context = await browser.newContext({ baseURL: server.origin, serviceWorkers: "block" });
  await sayOnline(context);
  await dropRequestLimits(context);
  const page = await context.newPage();
  await openInbox(page, "/acme/drafts");
  await row(page, title).getByRole("link").click();
  return { context, page, panel: composer(page), uuid };
}

test("a send whose answer is lost is looked up, and never called not sent", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Lost answer");
  await saved(panel);
  await loseAnswer(page);
  const looking = await hold(page, "**/drafts/*", withMethod("PUT"));
  await send(panel);
  await looking.isAsked;
  await expect(state(panel)).toHaveText(UNSURE);
  await expect(panel.getByRole("alert")).toContainText(UNSURE);
  await expect(page.getByText(/not sent/i)).toHaveCount(0);
  await expect(panel.getByRole("textbox", { name: "Message" })).toHaveAttribute(
    "contenteditable",
    "false",
  );
  looking.release();
  await expect(page.getByText("Message sent")).toBeVisible();
  await expect(panel).toHaveCount(0);
  expect(await outbound(server, "Lost answer")).toMatchObject([{ status: "sent" }]);
});

test("a send that never arrived is found to be not sent, and can be repeated", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Never arrived");
  await saved(panel);
  let isOffline = true;
  const cut = (route) => (isOffline ? route.abort("connectionreset") : route.fallback());
  await page.route("**/send", cut);
  await page.route("**/drafts/*", cut);
  // The connection must look fine until the click, or the draft isn't even asked for.
  await send(panel);
  await expect(state(panel)).toHaveText(UNSURE);
  await panel.getByRole("button", { name: "Check now" }).click();
  await expect(state(panel)).toHaveText(UNSURE);
  isOffline = false;
  await panel.getByRole("button", { name: "Check now" }).click();
  await expect(state(panel)).toHaveText("Not sent");
  await expect(panel.getByRole("alert")).toContainText("Not sent: the connection dropped");
  await expect(page.getByText(UNSURE)).toHaveCount(0);
  expect(await outbound(server, "Never arrived")).toMatchObject([{ status: "draft" }]);
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Never arrived")).toMatchObject([{ status: "sent" }]);
});

test("a lost send that arrives after the look is refused", async ({ page, server }) => {
  const panel = await startMessage(page, "Late arrival");
  await saved(panel);
  let late;
  await page.route("**/send", async (route) => {
    late = route.request();
    return route.abort("connectionreset");
  });
  await send(panel);
  await expect(state(panel)).toHaveText("Not sent");
  const headers = await late.allHeaders();
  const answer = await page.request.post(late.url(), { headers, data: late.postDataJSON() });
  expect(answer.status()).toBe(409);
  expect(await outbound(server, "Late arrival")).toMatchObject([{ status: "draft" }]);
});

test("closing while it isn't known says exactly that", async ({ page }) => {
  const panel = await startMessage(page, "Closed early");
  await saved(panel);
  await loseAnswer(page);
  await page.route("**/drafts/*", (route) => route.abort());
  await send(panel);
  await expect(state(panel)).toHaveText(UNSURE);
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByText(UNSURE)).toBeVisible();
  await expect(page.getByText(/draft saved|not sent/i)).toHaveCount(0);
});

for (const [what, change] of [
  [
    "to someone else",
    async (panel) => {
      await panel.getByRole("button", { name: "Remove ida@fjord.example" }).click();
      await addRecipient(panel, "To", "boss@example.com");
    },
  ],
  ["under another subject", (panel) => subject(panel).fill("Another offer")],
  [
    "with the same words formatted otherwise",
    async (panel) => {
      await panel.getByRole("textbox", { name: "Message" }).click();
      await panel.page().keyboard.press("Control+a");
      await panel.getByRole("button", { name: "Bold" }).click();
    },
  ],
  [
    "with another text",
    async (panel) => {
      await panel.getByRole("textbox", { name: "Message" }).click();
      await panel.page().keyboard.type("Changed ");
    },
  ],
]) {
  test(`a draft another window sent ${what} isn't claimed as sent here`, async ({
    page,
    browser,
    server,
  }) => {
    const panel = await startMessage(page, "Offer");
    await saved(panel);
    const other = await elsewhere(browser, server, "Offer");
    await change(other.panel);
    await saved(other.panel);
    await send(other.panel);
    await expect(other.page.getByText("Message sent")).toBeVisible();
    await other.context.close();

    await send(panel);
    const notice = panel.getByRole("alert");
    await expect(notice).toContainText("This draft was already sent from another window");
    await expect(notice).toContainText(
      what === "to someone else" ? "To: boss@example.com" : "To: ida@fjord.example",
    );
    await expect(notice).toContainText(what.includes("subject") ? "Another offer" : "Offer");
    await expect(page.getByText("Message sent")).toHaveCount(0);
    await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
    // Also closing it doesn't lose the text.
    await page.reload();
    await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
    await notice.getByRole("button", { name: "Keep as a new draft" }).click();
    await expect
      .poll(async () => (await outbound(server, "Offer")).filter((item) => item.status === "draft"))
      .toMatchObject([{ html: expect.stringContaining("Hello Ida") }]);
  });
}

test("the same draft sent from another window counts as sent", async ({
  page,
  browser,
  server,
}) => {
  const panel = await startMessage(page, "Same offer");
  await saved(panel);
  const other = await elsewhere(browser, server, "Same offer");
  await send(other.panel);
  await expect(other.page.getByText("Message sent")).toBeVisible();
  await other.context.close();
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Same offer")).toHaveLength(1);
});

test("a link removed in another window isn't claimed as sent here", async ({
  page,
  browser,
  server,
}) => {
  const { panel, uuid } = await openWith(
    page,
    server,
    "Linked",
    '<p><a href="https://example.com/">commit()</a></p>',
  );
  await server.mock("editDraft", {
    slug: "acme",
    uuid,
    subject: "Linked",
    html: "<p>commit()</p>",
  });
  const other = await elsewhere(browser, server, "Linked");
  await send(other.panel);
  await expect(other.page.getByText("Message sent")).toBeVisible();
  await other.context.close();
  let quotes = 0;
  page.on("request", (request) => {
    quotes += request.url().endsWith("/quote") ? 1 : 0;
  });
  await send(panel);
  await expect(panel.getByRole("alert")).toContainText("already sent from another window");
  await expect(panel.getByRole("link", { name: "commit()" })).toBeVisible();
  await expect(page.getByText("Message sent")).toHaveCount(0);
  expect(quotes).toBe(0);
});

test("a file added in another window at the same revision isn't claimed as sent here", async ({
  page,
  browser,
  server,
}) => {
  const panel = await startMessage(page, "One more file");
  await saved(panel);
  const other = await elsewhere(browser, server, "One more file");
  await other.panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(other.panel.getByRole("button", { name: "Remove plan.txt" })).toBeVisible();
  await send(other.panel);
  await expect(other.page.getByText("Message sent")).toBeVisible();
  await other.context.close();
  await send(panel);
  await expect(panel.getByRole("alert")).toContainText("already sent from another window");
  await expect(page.getByText("Message sent")).toHaveCount(0);
});

// What the app says about a submitted draft, by the message's status and by whose version it was.
for (const { status, own, other, header, found } of [
  {
    status: "sent",
    own: "Message sent",
    other: "This draft was already sent from another window",
    header: "Sent from another window",
    found: "It was sent.",
  },
  {
    status: "sending",
    own: "Sending…",
    other: "Another window started to send this draft",
    header: "Another window started to send this",
    found: "Someone pressed Send.",
  },
  {
    status: "failed",
    own: "Your message wasn't sent",
    other: "Another window tried to send this draft, and that failed",
    header: "Not sent",
    found: "Sending it failed.",
  },
  {
    status: "unknown",
    own: "We don't know if this was sent",
    other: "Another window tried to send this draft, and we don't know if it was sent",
    header: "We don't know if this was sent",
    found: "We don't know if it was sent.",
  },
  {
    status: "bounced",
    own: "Your message didn't reach everyone",
    other: "This draft was sent from another window, but didn't reach everyone",
    header: "Sent from another window, with a problem",
    found: "It was sent, but didn't reach everyone.",
  },
]) {
  test(`this window's version is ${status}`, async ({ page, server }) => {
    const panel = await startMessage(page, "Own version");
    await saved(panel);
    const [{ uuid }] = await outbound(server, "Own version");
    await server.mock("nextSends", [{ status, detail: "" }]);
    await send(panel);
    await expect(page.getByRole("dialog").getByText(own, { exact: true })).toBeVisible();
    await expect(panel).toHaveCount(0);
    await openInbox(page, `/acme/drafts?compose=acme/${uuid}`);
    await expect(page.getByText("This draft is no longer here")).toBeVisible();
    await expect(page.getByText(found)).toBeVisible();
  });

  test(`another window's version is ${status}`, async ({ page, browser, server }) => {
    const panel = await startMessage(page, "Two versions");
    await saved(panel);
    const elsewhereNow = await elsewhere(browser, server, "Two versions");
    await subject(elsewhereNow.panel).fill("Two versions, changed");
    await saved(elsewhereNow.panel);
    await server.mock("nextSends", [{ status, detail: "" }]);
    await send(elsewhereNow.panel);
    await expect(elsewhereNow.panel).toHaveCount(0);
    await elsewhereNow.context.close();

    await send(panel);
    const notice = panel.getByRole("alert");
    await expect(notice).toContainText(other);
    await expect(notice).toContainText("Two versions, changed");
    await expect(notice).toContainText("To: ida@fjord.example");
    await expect(notice).toContainText(/\d:\d\d/);
    await expect(notice).toContainText("Your text is still here. Check");
    await expect(notice).toContainText("before you send this again.");
    await expect(notice).not.toContainText("wasn't sent");
    await expect(state(panel)).toHaveText(header);
    await expect(page.getByText(own, { exact: true })).toHaveCount(header === own ? 1 : 0);
    await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
    // The same without pressing Send: a change is saved, and the draft is gone.
    await page.reload();
    await expect(notice).toContainText(other);
  });
}

test("a draft deleted in another window is said to be deleted, not sent", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Deleted there");
  await saved(panel);
  const [{ uuid }] = await outbound(server, "Deleted there");
  await server.mock("deleteDraft", { slug: "acme", uuid });
  await send(panel);
  await expect(panel.getByRole("alert")).toContainText("This draft was deleted");
  await expect(page.getByText(/already sent/)).toHaveCount(0);
});

/** Opens a draft that holds `html`. */
async function openWith(page, server, title, html) {
  const panel = await startMessage(page, title);
  await saved(panel);
  const [{ uuid }] = await outbound(server, title);
  await server.mock("editDraft", { slug: "acme", uuid, subject: title, html });
  await page.reload();
  await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("commit()");
  return { panel, uuid };
}

test("indentation changed in code in another window is a question", async ({ page, server }) => {
  const { panel, uuid } = await openWith(page, server, "Script", CODE);
  await server.mock("editDraft", {
    slug: "acme",
    uuid,
    subject: "Script",
    html: CODE.replace("    notify", "notify"),
  });
  await send(panel);
  const notice = panel.getByRole("alert");
  await expect(notice).toContainText("changed somewhere else");
  await expect(notice).toContainText("only formatting or line breaks differ");
  expect(await outbound(server, "Script")).toMatchObject([{ status: "draft" }]);
});

test("a line break changed in code isn't overwritten by a new subject", async ({
  page,
  server,
}) => {
  const { panel, uuid } = await openWith(page, server, "Lines", CODE);
  const theirs = CODE.replace("commit()\n    notify()", "commit() notify()");
  await server.mock("editDraft", { slug: "acme", uuid, subject: "Lines", html: theirs });
  await subject(panel).fill("Lines again");
  await expect(panel.getByRole("alert")).toContainText("changed somewhere else");
  expect(await outbound(server, "Lines")).toMatchObject([{ html: theirs }]);
});

test("spaces and lines in code stay, in the text and in the quote", async ({ page, server }) => {
  const own =
    "<pre>\n\nif ok:\n    <span>commit()</span>\n<span>    notify()</span></pre><p>Run <code>a  b</code></p>";
  const quote = `<div data-quote=""><p>Ida wrote:</p><blockquote><pre>\n\n  one\n    <b>two</b></pre></blockquote></div>`;
  const { panel } = await openWith(page, server, "Spaces", own + quote);
  await expect(quoted(panel)).toContainText("two");
  await subject(panel).fill("Spaces kept");
  await saved(panel);
  await panel.getByRole("textbox", { name: "Message" }).focus();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("!");
  await saved(panel);
  await expect.poll(async () => (await outbound(server, "Spaces kept"))[0].html).toContain("!");
  const [{ html }] = await outbound(server, "Spaces kept");
  expect(html).toContain("\nif ok:\n    commit()\n    notify()");
  expect(html).toContain("a  b");
  expect(html).toContain("<pre>\n\n  one\n    <b>two</b></pre>");
});

test("a full device is said once, and saving and sending go on", async ({ page, server }) => {
  await fullDevice(page);
  const panel = await startMessage(page, "No room");
  await expect(page.getByText(NOTICE)).toHaveCount(1);
  await page.getByRole("button", { name: "Dismiss" }).click();
  await saved(panel);
  await expect(page.getByText(NOTICE)).toHaveCount(0);
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "No room")).toMatchObject([{ status: "sent" }]);
});

test("a device that fills up later is said then", async ({ page }) => {
  const panel = await startMessage(page, "Room at first");
  await saved(panel);
  await expect(page.getByText(NOTICE)).toHaveCount(0);
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });
  await page.keyboard.type(" and Per");
  await expect(page.getByText(NOTICE)).toBeVisible();
  await saved(panel);
});

test("a browser that denies storage still gets the app", async ({ page, server }) => {
  await page.addInitScript(() => {
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    });
    LockManager.prototype.request = () => Promise.reject(new DOMException("no", "SecurityError"));
    LockManager.prototype.query = () => Promise.reject(new DOMException("no", "SecurityError"));
  });
  const panel = await startMessage(page, "Denied");
  await expect(page.getByText(NOTICE)).toBeVisible();
  await saved(panel);
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await page.getByRole("link", { name: "Drafts" }).click();
  await row(page, "Denied").getByRole("link").click();
  await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Denied")).toMatchObject([{ status: "sent" }]);
});

test("on a full device a closed draft that isn't saved still warns, and is saved later", async ({
  page,
  server,
}) => {
  await fullDevice(page);
  const panel = await startMessage(page, "Initial");
  await saved(panel);
  let isOffline = true;
  await page.route("**/drafts/*", (route) =>
    isOffline && route.request().method() === "PUT" ? route.abort() : route.fallback(),
  );
  await subject(panel).fill("Latest");
  await expect(state(panel)).toHaveText("Offline. Not saved");
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await expect(page.getByText("Draft not saved yet")).toBeVisible();
  expect(await reloadAsks(page)).toBe(true);
  isOffline = false;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => outbound(server, "Latest")).toHaveLength(1);
  await expect.poll(() => reloadAsks(page)).toBe(false);
});

test("on a full device lost files are decided on before the new draft exists", async ({
  page,
  server,
}) => {
  await fullDevice(page);
  const panel = await startMessage(page, "With a plan");
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(panel.getByRole("button", { name: "Remove plan.txt" })).toBeVisible();
  await saved(panel);
  const [{ uuid }] = await outbound(server, "With a plan");
  await server.mock("deleteDraft", { slug: "acme", uuid });
  await send(panel);
  const notice = panel.getByRole("alert");
  await expect(notice).toContainText("These files are lost: plan.txt.");
  await expect(notice.getByRole("button", { name: "Keep as a new draft" })).toHaveCount(0);
  expect(await outbound(server, "With a plan")).toEqual([]);
  await notice.getByRole("button", { name: "Keep without these files" }).click();
  await expect.poll(() => outbound(server, "With a plan")).toHaveLength(1);
  await expect(panel.getByRole("alert")).toHaveCount(0);
});

test("a device that fills up at the question asks about the files again", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Filled up");
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(panel.getByRole("button", { name: "Remove plan.txt" })).toBeVisible();
  await saved(panel);
  const [{ uuid }] = await outbound(server, "Filled up");
  await server.mock("deleteDraft", { slug: "acme", uuid });
  await send(panel);
  const notice = panel.getByRole("alert");
  await expect(notice.getByRole("button", { name: "Keep as a new draft" })).toBeVisible();
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });
  await notice.getByRole("button", { name: "Keep as a new draft" }).click();
  await expect(notice).toContainText("These files are lost: plan.txt.");
  expect(await outbound(server, "Filled up")).toEqual([]);
  await notice.getByRole("button", { name: "Keep without these files" }).click();
  await expect.poll(() => outbound(server, "Filled up")).toHaveLength(1);
});

test("a move asks to delete the old draft once, also when that is refused", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Moved once");
  await saved(panel);
  const [{ uuid }] = await outbound(server, "Moved once");
  let deletions = 0;
  page.on("request", (request) => {
    deletions += request.method() === "DELETE" ? 1 : 0;
  });
  const creation = await hold(page, "**/kite/drafts", withMethod("POST"));
  await panel.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: /fly@kite\.example/ }).click();
  await creation.isAsked;
  // Only the revision goes up: the text is the same.
  await server.mock("raiseRevision", { slug: "acme", uuid });
  creation.release();
  await expect(page.getByText("There are two drafts now")).toBeVisible();
  expect(deletions).toBe(1);
  expect(await outbound(server, "Moved once")).toHaveLength(1);
});

test("deleting a draft the server may not have yet doesn't say it was deleted", async ({
  page,
}) => {
  await page.route("**/drafts", (route) => route.abort("connectionreset"));
  const panel = await startMessage(page, "Maybe there");
  await expect(state(panel)).toHaveText("Offline. Kept on this device");
  await panel.getByRole("button", { name: "Delete draft" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete draft" }).click();
  await expect(page.getByText("The server doesn't have this draft")).toBeVisible();
  await expect(page.getByText("Draft deleted")).toHaveCount(0);
});

test("a refused send and a failed move have their own words", async ({ page }) => {
  const panel = await opens["a new message"](page);
  await send(panel);
  await expect(state(panel)).toHaveText("Not sent");
  await addRecipient(panel, "To", "ida@fjord.example");
  await saved(panel);
  await page.route("**/kite/drafts", broken);
  await panel.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: /fly@kite\.example/ }).click();
  await expect(panel.getByRole("alert")).toContainText("Not moved");
  await expect(state(panel)).toHaveText("Needs your attention");
});

test("leaving during a send doesn't lead away from where the writer went", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Left early");
  await saved(panel);
  const sending = await hold(page, "**/send");
  await send(panel);
  await sending.isAsked;
  await page.goBack();
  await expect(panel).toHaveCount(0);
  await page.getByRole("link", { name: "Drafts" }).click();
  await expect(page).toHaveURL(/\/drafts$/);
  sending.release();
  await expect(page.getByText("Message sent")).toBeVisible();
  await expect(page).toHaveURL(/\/drafts$/);
  await expect(page.getByText(/draft saved|not sent/i)).toHaveCount(0);
  expect(await outbound(server, "Left early")).toMatchObject([{ status: "sent" }]);
});

test("signed out on a full device, the window can stay open with its text", async ({
  page,
  server,
}) => {
  await fullDevice(page);
  const panel = await startMessage(page, "Session over");
  await saved(panel);
  await server.mock("signOut");
  await subject(panel).fill("Session over, still here");
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("only in this window");
  await expect(page.locator("main")).toHaveCount(0);
  await expect(dialog.getByRole("link", { name: "Sign in" })).toHaveAttribute("target", "_blank");
  const denied = page.waitForResponse("**/api/instance/inbox/summary");
  await dialog.getByRole("button", { name: "I've signed in" }).click();
  expect((await denied).status()).toBe(401);
  await expect(dialog.getByRole("alert")).toBeVisible();
  await server.mock("signIn");
  await dialog.getByRole("button", { name: "I've signed in" }).click();
  await expect(subject(panel)).toHaveValue("Session over, still here");
  await subject(panel).fill("Session over, back again");
  await saved(panel);
  expect(await outbound(server, "Session over, back again")).toHaveLength(1);
});

test("a file that wasn't attached is asked about until the writer decides", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Price list");
  await saved(panel);
  await page.route("**/attachments/*", broken);
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(panel.getByRole("list", { name: "Attachments" })).toContainText("plan.txt");
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  // A reload with the composer open, and closing it, keep the question.
  await page.reload();
  const notice = panel.getByRole("alert");
  await expect(notice).toContainText(
    "plan.txt isn't attached. Attach it again below, or send without it.",
  );
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await page.getByRole("link", { name: "Drafts" }).click();
  await row(page, "Price list").getByRole("link").click();
  await expect(notice).toContainText("plan.txt isn't attached");
  await send(panel);
  await expect(state(panel)).toHaveText("Not sent");
  expect(await outbound(server, "Price list")).toMatchObject([{ status: "draft" }]);
  await page.unroute("**/attachments/*");
  await chooseAgain(page, panel);
  await expect(notice).toHaveCount(0);
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Price list")).toMatchObject([{ files: ["plan.txt"] }]);
});

test("deleting what was written asks first", async ({ page, server }) => {
  const panel = await startMessage(page, "Written twice");
  await saved(panel);
  const [{ uuid }] = await outbound(server, "Written twice");
  await server.mock("deleteDraft", { slug: "acme", uuid });
  await send(panel);
  const remove = panel.getByRole("button", { name: "Delete what I wrote" });
  const dialog = page.getByRole("alertdialog");
  await remove.click();
  await expect(dialog).toContainText("You can't get it back");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  await remove.click();
  await dialog.getByRole("button", { name: "Delete text" }).click();
  await expect(panel).toHaveCount(0);
});

test("a draft that couldn't be deleted isn't called not sent", async ({ page }) => {
  const panel = await startMessage(page, "Stays");
  await saved(panel);
  await page.route("**/drafts/*", (route) =>
    route.request().method() === "DELETE" ? broken(route) : route.fallback(),
  );
  await panel.getByRole("button", { name: "Delete draft" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete draft" }).click();
  await expect(panel.getByRole("alert")).toContainText("The draft wasn't deleted");
  await expect(state(panel)).toHaveText("Needs your attention");
});

test("a window that knows nothing of a failed upload doesn't clear it", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "Two tabs");
  await saved(panel);
  const tab = await context.newPage();
  await tab.goto(page.url());
  const there = composer(tab);
  await expect(there.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  await page.route("**/attachments/*", broken);
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(panel.getByRole("list", { name: "Attachments" })).toContainText(/6 B · The server/);
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await expect(panel).toHaveCount(0);

  // It was open before that, so it finds out when it matters.
  await send(there);
  await expect(there.getByRole("alert")).toContainText("plan.txt isn't attached");
  await expect(state(there)).toHaveText("Not sent");
  await tab.reload();
  await expect(there.getByRole("alert")).toContainText("plan.txt isn't attached");
  await send(there);
  expect(await outbound(server, "Two tabs")).toMatchObject([{ status: "draft" }]);
  await there.getByRole("button", { name: "Send without this file" }).click();
  await expect(tab.getByText("Message sent")).toBeVisible();
});

test("reloading a window opened before a failed upload keeps the question", async ({
  page,
  context,
}) => {
  const panel = await startMessage(page, "Stale tab");
  await saved(panel);
  const tab = await context.newPage();
  await tab.goto(page.url());
  const there = composer(tab);
  await expect(there.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  await page.route("**/attachments/*", broken);
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(panel.getByRole("list", { name: "Attachments" })).toContainText(/6 B · The server/);
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await expect(panel).toHaveCount(0);
  await tab.reload();
  await expect(there.getByRole("alert")).toContainText("plan.txt isn't attached");
});

test("two failed files of one name are tried again one at a time", async ({ page, server }) => {
  const panel = await startMessage(page, "Second try");
  await saved(panel);
  await page.route("**/attachments/*", broken);
  const again = panel.getByRole("button", { name: /^Try plan\.txt/ });
  await picker(panel).setInputFiles(oneFile);
  await picker(panel).setInputFiles(oneFile);
  await expect(again).toHaveCount(2);
  await page.unroute("**/attachments/*");
  await again.first().click();
  await expect(files(panel)).toHaveCount(2);
  await expect(again).toHaveCount(1);
  await expect(panel.getByRole("alert")).toContainText(/plan\.txt \(6 B.*\) isn't attached/);
  await again.click();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Second try")).toMatchObject([{ files: ["plan.txt", "plan.txt"] }]);
});

test("a send names the file that failed, though another of its name got there", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Same names");
  await saved(panel);
  const uploads = [];
  await page.route("**/attachments/*", (route) => {
    uploads.push(route);
  });
  const longer = { ...oneFile[0], buffer: Buffer.from("a different plan") };
  await picker(panel).setInputFiles([...oneFile, longer]);
  await expect.poll(() => uploads.length).toBe(2);
  await send(panel);
  await expect(state(panel)).toHaveText("Sending…");
  await uploads[0].abort("connectionreset");
  await expect(files(panel).filter({ hasText: "No connection" })).toHaveCount(1);
  await uploads[1].continue();
  await expect(state(panel)).toHaveText("Not sent");
  await expect(panel.getByRole("alert")).toContainText("plan.txt (6 B) isn't attached");
  expect(await outbound(server, "Same names")).toMatchObject([
    { status: "draft", files: ["plan.txt"] },
  ]);
});

/** What the writer can do with a file besides the paperclip. */
const giveFile = (panel, type) =>
  panel.evaluate((element, name) => {
    const data = new DataTransfer();
    data.items.add(new File(["a plan"], "plan.txt", { type: "text/plain" }));
    const init = { bubbles: true, cancelable: true };
    element.dispatchEvent(
      name === "paste"
        ? new ClipboardEvent(name, { ...init, clipboardData: data })
        : new DragEvent(name, { ...init, dataTransfer: data }),
    );
  }, type);

test("a file given while a send is under way or unsure is refused with the reason", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Late file");
  await saved(panel);
  let isOffline = true;
  await page.route("**/drafts/*", (route) =>
    isOffline ? route.abort("connectionreset") : route.fallback(),
  );
  const sending = await hold(page, "**/send", withMethod("POST"), (route) =>
    route.abort("connectionreset"),
  );
  const paperclip = panel.getByRole("button", { name: "Attach files" });
  await expect(paperclip).toBeEnabled();
  await send(panel);
  await sending.isAsked;
  await expect(paperclip).toBeDisabled();
  await expect(panel.getByRole("button", { name: "Bold" })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "Link" })).toBeDisabled();
  await giveFile(panel, "drop");
  await expect(page.getByText("This message is being sent, so it can't change now.")).toBeVisible();
  sending.release();
  await expect(state(panel)).toHaveText(UNSURE);
  await expect(paperclip).toBeDisabled();
  const reason = page.getByText("First we have to find out whether this message was sent.");
  await giveFile(panel, "paste");
  await expect(reason).toHaveCount(1);
  // Chosen in a file window that was open before Send was pressed.
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(reason).toHaveCount(2);
  await expect(panel.getByRole("list", { name: "Attachments" })).toHaveCount(0);

  isOffline = false;
  await panel.getByRole("button", { name: "Check now" }).click();
  await expect(state(panel)).toHaveText("Not sent");
  await expect(paperclip).toBeEnabled();
  await giveFile(panel, "drop");
  await expect(panel.getByRole("button", { name: "Remove plan.txt" })).toBeVisible();
  await expect.poll(() => outbound(server, "Late file")).toMatchObject([{ files: ["plan.txt"] }]);
});

test("Send pressed without a connection says not sent, and the text can be edited", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "In a tunnel");
  await saved(panel);
  let sends = 0;
  page.on("request", (request) => {
    sends += request.url().endsWith("/send") ? 1 : 0;
  });
  await context.setOffline(true);
  await send(panel);
  await expect(state(panel)).toHaveText("Not sent");
  await expect(panel.getByRole("alert")).toContainText("Not sent: there's no connection");
  await expect(page.getByText(UNSURE)).toHaveCount(0);
  expect(sends).toBe(0);
  await panel.getByRole("textbox", { name: "Message" }).click();
  await page.keyboard.type("More. ");
  await context.setOffline(false);
  await saved(panel);
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  const [{ status, html }] = await outbound(server, "In a tunnel");
  expect(status).toBe("sent");
  expect(html).toContain("More.");
});

test("a missing file can be left out without sending", async ({ page, server }) => {
  const panel = await startMessage(page, "Leave it out");
  await saved(panel);
  const address = page.url();
  await page.route("**/attachments/*", broken);
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(panel.getByRole("list", { name: "Attachments" })).toContainText(/6 B · The server/);
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await expect(panel).toHaveCount(0);
  await page.goto(address);
  await expect(panel.getByRole("alert")).toContainText("plan.txt isn't attached");
  await expect(files(panel)).toContainText("The server had a problem");
  await page.unroute("**/attachments/*");
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(panel.getByRole("list", { name: "Attachments" })).toHaveCount(0);
  expect(await outbound(server, "Leave it out")).toMatchObject([{ status: "draft" }]);
  await page.reload();
  await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  await expect(panel.getByRole("alert")).toHaveCount(0);
});

/** Presses Send on a draft whose revision was raised, and stops at the save before the repeat. */
async function sendUntilRepeat(page, server, panel, uuid) {
  await server.mock("raiseRevision", { slug: "acme", uuid });
  const sends = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/send")) {
      sends.push(request.postDataJSON().attachments.length);
    }
  });
  const saving = await hold(page, "**/drafts/*", withMethod("PUT"));
  await send(panel);
  await saving.isAsked;
  return { sends, release: saving.release };
}

test("a file added elsewhere before a repeated send stops it", async ({ page, server }) => {
  const panel = await startMessage(page, "Unseen file");
  await saved(panel);
  const [{ uuid }] = await outbound(server, "Unseen file");
  const { sends, release } = await sendUntilRepeat(page, server, panel, uuid);
  await server.mock("attach", { slug: "acme", uuid, filename: "unseen.txt" });
  release();
  await expect(panel.getByRole("alert")).toContainText("You haven't seen: unseen.txt");
  await expect(state(panel)).toHaveText("Not sent");
  expect(sends).toEqual([0]);
  expect(await outbound(server, "Unseen file")).toMatchObject([{ status: "draft" }]);
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Unseen file")).toMatchObject([
    { status: "sent", files: ["unseen.txt"] },
  ]);
});

test("a file that failed in another tab before a repeated send stops it", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "Failed there");
  await saved(panel);
  const [{ uuid }] = await outbound(server, "Failed there");
  const tab = await context.newPage();
  await tab.goto(page.url());
  const there = composer(tab);
  await expect(there.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  await tab.route("**/attachments/*", broken);
  const { sends, release } = await sendUntilRepeat(page, server, panel, uuid);
  await there.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(there.getByRole("list", { name: "Attachments" })).toContainText(/6 B · The server/);
  release();
  await expect(panel.getByRole("alert")).toContainText("plan.txt isn't attached");
  await expect(state(panel)).toHaveText("Not sent");
  expect(sends).toEqual([0]);
  expect(await outbound(server, "Failed there")).toMatchObject([{ status: "draft" }]);
});

test("Send pressed offline with unsaved changes asks nobody and says where they are", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "Before the tunnel");
  await saved(panel);
  await context.setOffline(true);
  const asked = [];
  page.on("request", (request) => {
    if (request.url().includes("/drafts")) {
      asked.push(`${request.method()} ${request.url()}`);
    }
  });
  // In one go, so nothing but Send can have kept the text.
  const kept = await panel.evaluate(async (element) => {
    const field = element.querySelector('input[maxlength="900"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
      field,
      "In the tunnel",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
    [...element.querySelectorAll("button")]
      .find((button) => button.textContent === "Send" && button.offsetParent)
      .click();
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    return Object.keys(localStorage)
      .map((key) => localStorage.getItem(key))
      .join("\n");
  });
  expect(kept).toContain("In the tunnel");
  await expect(state(panel)).toHaveText("Not sent");
  await expect(panel.getByRole("alert")).toContainText(
    "Not sent: there's no connection. Your draft is safe on this device.",
  );
  await expect(panel.getByRole("alert")).not.toContainText("is saved");
  await expect(subject(panel)).toBeEnabled();
  expect(asked).toEqual([]);
  await context.setOffline(false);
  await expect.poll(async () => (await outbound(server, "In the tunnel")).length).toBe(1);
});

test("the same text sent from another window isn't called unsent, and can be looked at", async ({
  page,
  browser,
  server,
}) => {
  const panel = await startMessage(page, "Same text");
  await saved(panel);
  const other = await elsewhere(browser, server, "Same text");
  await send(other.panel);
  await expect(other.page.getByText("Message sent")).toBeVisible();
  await other.context.close();
  await subject(panel).fill("Same texts");
  await subject(panel).fill("Same text");
  const notice = panel.getByRole("alert");
  await expect(notice).toContainText("This draft was already sent from another window");
  await expect(notice).toContainText(
    "Your text is still here. Check the sent message before you send this again.",
  );
  await expect(notice).not.toContainText("wasn't sent");
  await notice.getByRole("button", { name: "Open that message" }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Same text" })).toBeVisible();
  await expect(page.getByText("This draft was already sent from another window")).toBeVisible();
  await expect(page.getByText("Your text is kept on this device.")).toBeVisible();
  await expect(page.getByText(/^Not sent/)).toHaveCount(0);
});

const isUpload = (request) => request.method() === "PUT" && request.url().includes("/attachments/");

/** The server takes the first file, and its answer never arrives. Nor does anything else while `isOut`. */
async function loseUploads(page) {
  const line = { isOut: false, uploads: 0 };
  await page.route("**/drafts/**", async (route) => {
    if (isUpload(route.request()) && line.uploads === 0) {
      line.uploads += 1;
      await route.fetch();
      return route.abort("connectionreset");
    }
    return line.isOut ? route.abort("connectionreset") : route.fallback();
  });
  return line;
}

test("until the server can be asked, nobody claims a file is attached or not", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Nobody knows");
  await saved(panel);
  const line = await loseUploads(page);
  line.isOut = true;
  await picker(panel).setInputFiles(oneFile);
  const notice = panel.getByRole("alert");
  await expect(notice).toContainText("We don't know yet if plan.txt was attached");
  await expect(panel.getByText(/isn't attached|not attached/i)).toHaveCount(0);
  await panel.getByRole("button", { name: "Send without this file" }).click();
  await expect(panel.getByText("We don't know yet if plan.txt was removed")).toBeVisible();
  await expect(state(panel)).toHaveText("Not sent");
  await expect(files(panel)).toHaveText(["plan.txt6 B · Removing…"]);
  line.isOut = false;
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Nobody knows")).toMatchObject([{ status: "sent", files: [] }]);
});

test("a send stopped by a check of a file still says so after the check", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Looked away");
  await saved(panel);
  const line = await loseUploads(page);
  line.isOut = true;
  await picker(panel).setInputFiles(oneFile);
  const notice = panel.getByRole("alert");
  await expect(notice).toContainText("We don't know yet if plan.txt was attached");
  await send(panel);
  await expect(state(panel)).toHaveText("Not sent");
  line.isOut = false;
  await panel.getByRole("button", { name: "Check now" }).click();
  await expect(attached(panel)).toHaveCount(1);
  await expect(state(panel)).toHaveText("Not sent");
  await expect(notice).toHaveText("Your message wasn't sent. Press Send again when you're ready.");
  expect((await outbound(server, "Looked away"))[0].status).toBe("draft");
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Looked away")).toMatchObject([
    { status: "sent", files: ["plan.txt"] },
  ]);
});

test("closing while it isn't known if a file was attached says so, and checking settles it", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Closed unsure");
  await saved(panel);
  const address = page.url();
  const line = await loseUploads(page);
  line.isOut = true;
  await picker(panel).setInputFiles(oneFile);
  await expect(panel.getByRole("alert")).toContainText("We don't know yet");
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await expect(page.getByText("We don't know yet if this was attached: plan.txt")).toBeVisible();
  line.isOut = false;
  await page.goto(address);
  await expect(files(panel)).toHaveText(["plan.txt6 B"]);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  expect(await outbound(server, "Closed unsure")).toMatchObject([{ files: ["plan.txt"] }]);
});

const reopenings = {
  "and the draft is opened again": async (page, panel) => {
    await panel.getByRole("button", { name: "Close and keep the draft" }).click();
    await expect(page.getByText("Not attached, or not known yet: plan.txt")).toBeVisible();
    await page.context().setOffline(false);
    await page.getByRole("link", { name: "Drafts" }).click();
    await row(page, "Tried twice").getByRole("link").click();
  },
  "and the draft stays open": (page) => page.context().setOffline(false),
};
for (const [how, goOn] of Object.entries(reopenings)) {
  test(`a file attached again offline after a lost answer is told apart ${how}`, async ({
    page,
    context,
    server,
  }) => {
    const panel = await startMessage(page, "Tried twice");
    await saved(panel);
    const line = await loseUploads(page);
    line.isOut = true;
    await picker(panel).setInputFiles(oneFile);
    const notice = panel.getByRole("alert");
    await expect(notice).toContainText("We don't know yet if plan.txt was attached");
    await context.setOffline(true);
    line.isOut = false;
    await picker(panel).setInputFiles(oneFile);
    await expect(notice).toContainText(/plan\.txt \(6 B.*\) isn't attached/);
    await expect(notice).toContainText("The upload got no answer: plan.txt (6 B");
    await goOn(page, panel);
    await expect(attached(panel)).toHaveCount(1);
    await expect(files(panel)).toHaveCount(2);
    await expect(panel.getByText("Checking…")).toHaveCount(0);
    await expect(notice).toContainText(/plan\.txt \(6 B.*\) isn't attached/);
    await send(panel);
    await expect(state(panel)).toHaveText("Not sent");
    await files(panel)
      .filter({ hasText: "No connection" })
      .getByRole("button", { name: /^Remove plan/ })
      .click();
    await expect(notice).toHaveCount(0);
    await send(panel);
    await expect(page.getByText("Message sent")).toBeVisible();
    expect(await outbound(server, "Tried twice")).toMatchObject([
      { status: "sent", files: ["plan.txt"] },
    ]);
  });
}

test("a corrected file of the same name and size is a file of its own", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Corrected");
  await saved(panel);
  const line = await loseUploads(page);
  line.isOut = true;
  await picker(panel).setInputFiles(oneFile);
  await expect(panel.getByRole("alert")).toContainText("We don't know yet");
  line.isOut = false;
  await picker(panel).setInputFiles([{ ...oneFile[0], buffer: Buffer.from("b plan") }]);
  await expect(attached(panel)).toHaveCount(2);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await panel.getByRole("button", { name: "Remove plan.txt" }).first().click();
  await expect(files(panel)).toHaveCount(1);
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  const [{ uuid }] = await outbound(server, "Corrected");
  const content = await page.evaluate(async (message) => {
    const base = "/api/instance/inbox/projects/acme";
    const { data } = await (await fetch(`${base}/threads?view=sent`)).json();
    for (const { uuid: thread } of data.threads) {
      const { messages } = (await (await fetch(`${base}/threads/${thread}`)).json()).data;
      const found = messages.find((item) => item.uuid === message);
      if (found) {
        return (await fetch(`${base}/attachments/${found.attachments[0].uuid}`)).text();
      }
    }
    return "";
  }, uuid);
  expect(content).toBe("b plan");
});

test("checking for a file ends when the draft was sent from another window", async ({
  page,
  browser,
  server,
}) => {
  const panel = await startMessage(page, "Sent with it");
  await saved(panel);
  const line = await loseUploads(page);
  line.isOut = true;
  await picker(panel).setInputFiles(oneFile);
  await expect(panel.getByText("Checking…")).toBeVisible();
  const other = await elsewhere(browser, server, "Sent with it");
  await send(other.panel);
  await expect(other.page.getByText("Message sent")).toBeVisible();
  await other.context.close();
  line.isOut = false;
  await panel.getByRole("button", { name: "Check now" }).click();
  await expect(panel.getByRole("alert")).toContainText(
    "This draft was already sent from another window",
  );
  await expect(panel.getByText("Checking…")).toHaveCount(0);
  await expect(files(panel)).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Attach files" })).toBeDisabled();
});

test("a file is recognised whatever its name becomes on the way", async ({ page, server }) => {
  const panel = await startMessage(page, "Odd name");
  await saved(panel);
  await loseUploads(page);
  await picker(panel).setInputFiles([{ ...oneFile[0], name: "plan\n1.txt" }]);
  await expect(files(panel)).toHaveCount(1);
  await expect(files(panel)).toContainText("6 B");
  await page.reload();
  await expect(files(panel)).toHaveCount(1);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await panel.getByRole("button", { name: /^Remove plan/ }).click();
  await expect(files(panel)).toHaveCount(0);
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Odd name")).toMatchObject([{ status: "sent", files: [] }]);
});

/** What becomes of an upload. `isThere`: the server has the file when the app asks for it. */
const uploads = {
  "that is answered": { isThere: true },
  "whose answer is lost": {
    isThere: true,
    answer: async (route) => {
      await route.fetch();
      return route.abort("connectionreset");
    },
  },
  "that never arrives": { answer: (route) => route.abort("connectionreset") },
  "that arrives late": { isLate: true, answer: (route) => route.abort("connectionreset") },
  "that is refused": {
    answer: (route) => route.fulfill({ status: 413, json: { message: "Too much", code: "" } }),
  },
};
const places = {
  "the same window": (page) => page,
  "a reloaded window": async (page) => {
    await page.reload();
    return page;
  },
  "a second tab": async (page) => {
    const tab = await page.context().newPage();
    await tab.goto(page.url());
    return tab;
  },
};
const decisions = {
  "sends without it": {
    sent: [],
    decide: (_, panel) => panel.getByRole("button", { name: "Send without this file" }).click(),
  },
  "removes it": {
    sent: [],
    decide: async (_, panel) => {
      await panel.getByRole("button", { name: "Remove plan.txt" }).click();
      await expect(files(panel)).toHaveCount(0);
      await send(panel);
    },
  },
  "attaches it again": {
    sent: ["plan.txt"],
    decide: async (page, panel, isSameWindow) => {
      if (isSameWindow) {
        await panel.getByRole("button", { name: "Try plan.txt again" }).click();
      } else {
        await chooseAgain(page, panel);
      }
      await expect(files(panel)).toHaveText(["plan.txt6 B"]);
      await send(panel);
    },
  },
};

for (const [what, { isThere, isLate, answer }] of Object.entries(uploads)) {
  for (const [where, goTo] of Object.entries(places)) {
    /** Attaches the file and goes on in the other place. */
    const attach = async (page) => {
      const panel = await startMessage(page, "One file");
      await saved(panel);
      let upload;
      await page.route(
        "**/attachments/*",
        (route) => {
          upload = route.request();
          return answer ? answer(route) : route.continue();
        },
        { times: 1 },
      );
      await picker(panel).setInputFiles(oneFile);
      await expect.poll(() => upload).toBeDefined();
      await expect(panel.getByRole("progressbar")).toHaveCount(0);
      await expect(panel.getByText("Checking…")).toHaveCount(0);
      const place = await goTo(page);
      const there = composer(place);
      if (isThere) {
        await expect(files(there)).toHaveText(["plan.txt6 B"]);
        await expect(there.getByRole("alert")).toHaveCount(0);
      } else {
        await expect(there.getByRole("alert")).toContainText("plan.txt isn't attached");
        await send(there);
        await expect(state(there)).toHaveText("Not sent");
      }
      if (isLate) {
        const token = (await upload.allHeaders())["x-csrf-token"];
        const late = await page.request.put(upload.url(), {
          headers: { "X-CSRF-Token": token },
          multipart: { file: oneFile[0] },
        });
        expect(late.ok()).toBe(true);
      }
      return { place, there };
    };
    if (isThere) {
      test(`an upload ${what} is attached once in ${where}`, async ({ page, server }) => {
        const { place, there } = await attach(page);
        await send(there);
        await expect(place.getByText("Message sent")).toBeVisible();
        expect(await outbound(server, "One file")).toMatchObject([
          { status: "sent", files: ["plan.txt"] },
        ]);
      });
    } else {
      for (const [way, { sent, decide }] of Object.entries(decisions)) {
        test(`an upload ${what}: the writer ${way} in ${where}`, async ({ page, server }) => {
          const { place, there } = await attach(page);
          await decide(place, there, where === "the same window");
          await expect(place.getByText("Message sent")).toBeVisible();
          expect(await outbound(server, "One file")).toMatchObject([
            { status: "sent", files: sent },
          ]);
        });
      }
    }
  }
}

const discoveries = {
  "an upload is answered": (panel) => picker(panel).setInputFiles(oneFile),
  "an upload gets no answer": async (panel, page) => {
    await page.route("**/attachments/*", (route) => route.abort("connectionreset"));
    await picker(panel).setInputFiles(oneFile);
  },
  "a file is removed": (panel) => panel.getByRole("button", { name: "Remove map.txt" }).click(),
};
for (const [what, discover] of Object.entries(discoveries)) {
  test(`a draft that is gone when ${what} keeps its text`, async ({ page, server }) => {
    const panel = await startMessage(page, "Gone meanwhile");
    await saved(panel);
    await picker(panel).setInputFiles([{ ...oneFile[0], name: "map.txt" }]);
    await expect(files(panel)).toHaveText(["map.txt6 B"]);
    const [{ uuid }] = await outbound(server, "Gone meanwhile");
    await server.mock("deleteDraft", { slug: "acme", uuid });
    await discover(panel, page);
    const notice = panel.getByRole("alert");
    await expect(notice).toContainText("This draft was deleted");
    await expect(notice).toContainText("Your text is still here.");
    await page.unroute("**/attachments/*");
    await panel.getByRole("button", { name: "Close and keep the draft" }).click();
    await expect(page.getByText("Your text is kept on this device.")).toBeVisible();
    await page.getByRole("link", { name: "Drafts" }).click();
    await page.getByRole("button", { name: /^Gone meanwhile/ }).click();
    await notice.getByRole("button", { name: "Keep as a new draft" }).click();
    await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
    if (what === "a file is removed") {
      await expect(notice).toHaveCount(0);
    } else {
      await expect(notice).toContainText("map.txt");
    }
    await expect.poll(async () => (await outbound(server, "Gone meanwhile")).length).toBe(1);
  });
}

test("a draft that is gone when it is sent without a file keeps its text", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Gone without");
  await saved(panel);
  await page.route("**/attachments/*", (route) => route.abort("connectionreset"), { times: 1 });
  await picker(panel).setInputFiles(oneFile);
  await expect(panel.getByRole("alert")).toContainText("plan.txt isn't attached");
  const [{ uuid }] = await outbound(server, "Gone without");
  await server.mock("deleteDraft", { slug: "acme", uuid });
  await panel.getByRole("button", { name: "Send without this file" }).click();
  await expect(panel.getByRole("alert")).toContainText("This draft was deleted");
  await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
});

test("nothing can be edited from Send without this file until it is sent", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "As it was");
  await saved(panel);
  await page.route("**/attachments/*", (route) => route.abort("connectionreset"), { times: 1 });
  await picker(panel).setInputFiles(oneFile);
  await expect(panel.getByRole("alert")).toContainText("plan.txt isn't attached");
  const removal = await hold(page, "**/attachments/*", withMethod("DELETE"));
  await panel.getByRole("button", { name: "Send without this file" }).click();
  await removal.isAsked;
  await expect(subject(panel)).toBeDisabled();
  await expect(panel.getByRole("textbox", { name: "Message" })).toHaveAttribute(
    "contenteditable",
    "false",
  );
  await expect(state(panel)).toHaveText("Sending…");
  removal.release();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "As it was")).toMatchObject([{ status: "sent", files: [] }]);
});

test("a busy server isn't asked again while offline, and at once when back", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "Busy tunnel");
  await saved(panel);
  let saves = 0;
  await page.route("**/drafts/*", async (route) => {
    if (route.request().method() !== "PUT") {
      return route.fallback();
    }
    saves += 1;
    if (saves === 1) {
      await context.setOffline(true);
      return route.fulfill({ status: 429, json: { message: "Busy", code: "" } });
    }
    return route.fallback();
  });
  await subject(panel).fill("Busy tunnel, through");
  await expect(state(panel)).toHaveText("Offline. Kept on this device");
  expect(saves).toBe(1);
  await context.setOffline(false);
  await saved(panel);
  expect(await outbound(server, "Busy tunnel, through")).toHaveLength(1);
});

test("a missing file settled in one tab is settled in the other", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "Both tabs");
  await saved(panel);
  await page.route("**/attachments/*", broken);
  await picker(panel).setInputFiles(oneFile);
  await expect(files(panel)).toContainText("The server had a problem");
  const tab = await context.newPage();
  await tab.goto(page.url());
  const there = composer(tab);
  await expect(there.getByRole("alert")).toContainText("plan.txt isn't attached");
  await chooseAgain(tab, there);
  await expect(files(there)).toHaveText(["plan.txt6 B"]);
  await expect(files(panel)).toHaveText(["plan.txt6 B"]);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Both tabs")).toMatchObject([{ files: ["plan.txt"] }]);
});

test("the reason for not sending goes away with the failed file", async ({ page }) => {
  const panel = await startMessage(page, "Old reason");
  await saved(panel);
  const line = await loseUploads(page);
  line.isOut = true;
  await picker(panel).setInputFiles(oneFile);
  await panel.getByRole("button", { name: "Send without this file" }).click();
  const reason = panel.getByText("We don't know yet if plan.txt was removed");
  await expect(reason).toBeVisible();
  line.isOut = false;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(files(panel)).toHaveCount(0);
  await expect(reason).toHaveCount(0);
  await expect(state(panel)).toHaveText("Not sent");
  await expect(panel.getByRole("alert")).toContainText("Press Send again");
});

const isRemoval = withMethod("DELETE");
/** What becomes of a removal that the app gets no good answer to. `isDone`: the server did it. */
const failures = {
  "whose answer is lost": {
    isDone: true,
    answer: async (route) => {
      await route.fetch();
      return route.abort("connectionreset");
    },
  },
  "that never arrives": { answer: (route) => route.abort("connectionreset") },
  "that the server fails": { answer: broken },
};
/** Fails every removal until `isOut` is false. */
async function failRemovals(page, answer) {
  const line = { isOut: true };
  await page.route("**/attachments/*", (route) =>
    line.isOut && isRemoval(route.request()) ? answer(route) : route.fallback(),
  );
  return line;
}

for (const [what, { isDone, answer }] of Object.entries(failures)) {
  test(`a removal ${what} is never called undone, and holds the send`, async ({ page, server }) => {
    const panel = await startMessage(page, "Take it out");
    await saved(panel);
    await picker(panel).setInputFiles(oneFile);
    await expect(files(panel)).toHaveText(["plan.txt6 B"]);
    const line = await failRemovals(page, answer);
    await panel.getByRole("button", { name: "Remove plan.txt" }).click();
    await expect(panel.getByRole("alert")).toContainText(
      "We don't know yet if plan.txt was removed",
    );
    await expect(files(panel)).toHaveText(["plan.txt6 B · Removing…"]);
    expect(await outbound(server, "Take it out")).toMatchObject([
      { files: isDone ? [] : ["plan.txt"] },
    ]);
    // Neither a save, a send nor a reload brings the file back.
    await subject(panel).fill("Take it out now");
    await saved(panel);
    await expect(files(panel)).toHaveText(["plan.txt6 B · Removing…"]);
    await send(panel);
    await expect(state(panel)).toHaveText("Not sent");
    await expect(panel.getByRole("alert")).toContainText(
      "We don't know yet if plan.txt was removed",
    );
    await page.reload();
    await expect(files(panel)).toHaveText(["plan.txt6 B · Removing…"]);
    line.isOut = false;
    await send(panel);
    await expect(page.getByText("Message sent")).toBeVisible();
    expect(await outbound(server, "Take it out now")).toMatchObject([
      { status: "sent", files: [] },
    ]);
  });

  test(`an upload given up during a send isn't sent, with a removal ${what}`, async ({
    page,
    server,
  }) => {
    const panel = await startMessage(page, "Wrong file");
    await saved(panel);
    const line = await failRemovals(page, answer);
    const stored = Promise.withResolvers();
    // The server has the file, and its answer is still on the way.
    await page.route("**/attachments/*", async (route) => {
      if (isRemoval(route.request())) {
        return route.fallback();
      }
      await route.fetch();
      return stored.resolve();
    });
    await picker(panel).setInputFiles(oneFile);
    await stored.promise;
    await send(panel);
    await expect(state(panel)).toHaveText("Sending…");
    await panel.getByRole("button", { name: "Remove plan.txt" }).click();
    await expect(state(panel)).toHaveText("Not sent");
    await expect(files(panel)).toHaveText(["plan.txt6 B · Removing…"]);
    expect(await outbound(server, "Wrong file")).toMatchObject([{ status: "draft" }]);
    line.isOut = false;
    await send(panel);
    await expect(page.getByText("Message sent")).toBeVisible();
    expect(await outbound(server, "Wrong file")).toMatchObject([{ status: "sent", files: [] }]);
  });
}

test("a removal that got no answer is asked for again when the connection returns", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "Out in a tunnel");
  await saved(panel);
  await picker(panel).setInputFiles(oneFile);
  await expect(files(panel)).toHaveText(["plan.txt6 B"]);
  await context.setOffline(true);
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await expect(panel.getByRole("alert")).toContainText("We don't know yet if plan.txt was removed");
  await context.setOffline(false);
  await expect(files(panel)).toHaveCount(0);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  expect(await outbound(server, "Out in a tunnel")).toMatchObject([{ files: [] }]);
});

test("closing before a removal is certain says so", async ({ page, server }) => {
  const panel = await startMessage(page, "Closed removing");
  await saved(panel);
  await picker(panel).setInputFiles(oneFile);
  await expect(files(panel)).toHaveText(["plan.txt6 B"]);
  const line = await failRemovals(page, broken);
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await expect(panel.getByRole("alert")).toContainText("We don't know yet");
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await expect(page.getByText("We don't know yet if this was removed: plan.txt")).toBeVisible();
  line.isOut = false;
  await page.getByRole("link", { name: "Drafts" }).click();
  await row(page, "Closed removing").getByRole("link").click();
  await expect.poll(() => outbound(server, "Closed removing")).toMatchObject([{ files: [] }]);
  await expect(files(panel)).toHaveCount(0);
});

test("a draft can be deleted while a removal isn't certain", async ({ page, server }) => {
  const panel = await startMessage(page, "All of it");
  await saved(panel);
  await picker(panel).setInputFiles(oneFile);
  await expect(files(panel)).toHaveText(["plan.txt6 B"]);
  await failRemovals(page, broken);
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await expect(panel.getByRole("alert")).toContainText("We don't know yet");
  await panel.getByRole("button", { name: "Delete draft" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete draft" }).click();
  await expect(page.getByText("Draft deleted")).toBeVisible();
  expect(await outbound(server, "All of it")).toEqual([]);
});

const file = (text) => ({ name: "total.csv", mimeType: "text/csv", buffer: Buffer.from(text) });
/** What the list says of each file besides its state. */
const shown = (list) => list.map((text) => text.replace(/ · .*/, "")).sort();

/** Attaches a file that fails, and then a corrected one of the same name that gets there. */
async function correct(page, title, old) {
  const panel = await startMessage(page, title);
  await saved(panel);
  await page.route("**/attachments/*", (route) => route.abort("connectionreset"), { times: 1 });
  await picker(panel).setInputFiles([file(old)]);
  await expect(panel.getByRole("alert")).toContainText("total.csv isn't attached");
  if (old.length === 6) {
    // The time shown has seconds.
    await page.waitForTimeout(1100);
  }
  await picker(panel).setInputFiles([file("900,00")]);
  await expect(attached(panel)).toHaveCount(1);
  return panel;
}

for (const [what, old, missing] of [
  ["size", "old 100,00", /total\.csv \(10 B\) isn't attached/],
  ["time", "100,00", /total\.csv \(6 B, added \d+:\d\d:\d\d.*\) isn't attached/],
]) {
  test(`two files of one name are told apart by ${what}, also after a reload`, async ({
    page,
    server,
  }) => {
    const panel = await correct(page, "Two versions", old);
    const notice = panel.getByRole("alert");
    await expect(panel.getByText("second")).toHaveCount(0);
    await expect(notice).toContainText(missing);
    const names = await files(panel).allTextContents();
    expect(new Set(shown(names)).size).toBe(2);
    await page.reload();
    await expect(notice).toContainText(missing);
    expect(shown(await files(panel).allTextContents())).toEqual(shown(names));
    const download = page.waitForEvent("download");
    await attached(panel).getByRole("link").click();
    const content = await (await download).createReadStream();
    expect(Buffer.concat(await content.toArray()).toString()).toBe("900,00");
    const [{ uuid }] = await attached(panel)
      .getByRole("link")
      .evaluateAll((links) => links.map((link) => ({ uuid: link.href.split("/").at(-1) })));
    const sending = page.waitForRequest("**/send");
    await panel.getByRole("button", { name: "Send without this file" }).click();
    expect((await sending).postDataJSON().attachments).toEqual([uuid]);
    await expect(page.getByText("Message sent")).toBeVisible();
    expect(await outbound(server, "Two versions")).toMatchObject([
      { status: "sent", files: ["total.csv"] },
    ]);
  });
}

test("each button acts on the file beside it", async ({ page, server }) => {
  const panel = await correct(page, "Beside it", "old 100,00");
  await panel.getByRole("button", { name: "Remove total.csv (6 B)" }).click();
  await expect(files(panel)).toHaveText([/^total\.csv10 B · No connection/]);
  await panel.getByRole("button", { name: "Try total.csv again" }).click();
  await expect(files(panel)).toHaveText(["total.csv10 B"]);
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Beside it")).toMatchObject([{ files: ["total.csv"] }]);
});

test("the missing connection is no longer the reason once it is back", async ({
  page,
  context,
}) => {
  const panel = await startMessage(page, "Back again");
  await saved(panel);
  await context.setOffline(true);
  await subject(panel).fill("Back again soon");
  await send(panel);
  const notice = panel.getByRole("alert");
  await expect(notice).toContainText("Not sent: there's no connection");
  await context.setOffline(false);
  await expect(notice).toHaveText("Your message wasn't sent. Press Send again when you're ready.");
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
});

test("a file removed in one tab doesn't come back from a retry in the other", async ({
  page,
  context,
}) => {
  const panel = await startMessage(page, "Decided there");
  await saved(panel);
  await page.route("**/attachments/*", (route) => route.abort("connectionreset"), { times: 1 });
  await picker(panel).setInputFiles(oneFile);
  await expect(panel.getByRole("alert")).toContainText("plan.txt isn't attached");
  const tab = await context.newPage();
  await tab.goto(page.url());
  const there = composer(tab);
  await expect(there.getByRole("alert")).toContainText("plan.txt isn't attached");
  const retry = await hold(page, "**/attachments/*", withMethod("PUT"));
  await panel.getByRole("button", { name: "Try plan.txt again" }).click();
  await retry.isAsked;
  await there.getByRole("button", { name: "Remove plan.txt" }).click();
  await expect(files(there)).toHaveCount(0);
  retry.release();
  await expect(panel.getByText("plan.txt was removed in another window")).toBeVisible();
  await expect(files(panel)).toHaveCount(0);
  await tab.reload();
  await expect(there.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  await expect(there.getByRole("alert")).toHaveCount(0);
});

for (const [what, claim, isSaved] of [
  ["a reply", "This goes on as a new message.", true],
  ["a forward", "The message you're forwarding was deleted", false],
]) {
  test(`${what} to a message that was deleted meanwhile says so and keeps the text`, async ({
    page,
    server,
  }) => {
    const creation = await hold(page, "**/drafts", withMethod("POST"));
    const asked = page.waitForRequest((request) => request.url().endsWith("/drafts"));
    const panel = await opens[what](page);
    await panel.getByRole("textbox", { name: "Message" }).focus();
    await page.keyboard.type("Late words");
    await creation.isAsked;
    const { reply_to_message, forward_message } = (await asked).postDataJSON();
    await server.mock("deleteMessage", { slug: "acme", uuid: reply_to_message ?? forward_message });
    creation.release();
    await expect(page.getByRole("alert").filter({ hasText: claim })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message" })).toContainText("Late words");
    const written = async () =>
      (await server.mock("messages", { slug: "acme" })).filter((item) =>
        item.html.includes("Late words"),
      ).length;
    await expect.poll(written).toBe(isSaved ? 1 : 0);
  });
}

test("a first save repeated after the draft was sent elsewhere finds the message", async ({
  page,
  browser,
  server,
}) => {
  await page.route(
    "**/drafts",
    async (route) => {
      await route.fetch();
      return route.abort("connectionreset");
    },
    { times: 1 },
  );
  const panel = await startMessage(page, "First save");
  await expect(state(panel)).toHaveText("Offline. Kept on this device");
  const [{ uuid, subject: title }] = (await server.mock("messages", { slug: "acme" })).filter(
    (item) => item.status === "draft" && "First save".startsWith(item.subject) && item.subject,
  );
  await server.mock("editDraft", { slug: "acme", uuid, subject: title, html: "<p>Hello Ida</p>" });
  const other = await elsewhere(browser, server, title);
  await send(other.panel);
  await expect(other.page.getByText("Message sent")).toBeVisible();
  await other.context.close();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(panel.getByRole("alert")).toContainText(
    "This draft was already sent from another window",
  );
});

/** The draft that is open in `page`, in a second tab as well. */
async function secondTab(page) {
  const tab = await page.context().newPage();
  await tab.goto(page.url());
  const there = composer(tab);
  await expect(there.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  return { tab, there };
}

const firstTries = {
  "was picked offline": async (page, panel) => {
    await page.context().setOffline(true);
    await picker(panel).setInputFiles(oneFile);
    await expect(files(panel)).toContainText("No connection");
    await page.context().setOffline(false);
  },
  "the server was too busy for": async (page, panel) => {
    await page.route(
      "**/attachments/*",
      (route) => route.fulfill({ status: 429, json: { message: "Busy", code: "" } }),
      { times: 1 },
    );
    await picker(panel).setInputFiles(oneFile);
    await expect(files(panel)).toContainText("Busy");
  },
};
for (const [what, fail] of Object.entries(firstTries)) {
  test(`a waiting send leaves out a file removed in another tab that ${what}`, async ({
    page,
    server,
  }) => {
    const panel = await startMessage(page, "Removed there");
    await saved(panel);
    await fail(page, panel);
    const { there } = await secondTab(page);
    const retry = await hold(page, "**/attachments/*", withMethod("PUT"));
    await panel.getByRole("button", { name: "Try plan.txt again" }).click();
    await retry.isAsked;
    await send(panel);
    await expect(state(panel)).toHaveText("Sending…");
    await there.getByRole("button", { name: "Remove plan.txt" }).click();
    await expect(files(there)).toHaveCount(0);
    retry.release();
    await expect(state(panel)).toHaveText("Not sent");
    await expect(panel.getByText("plan.txt was removed in another window")).toBeVisible();
    await expect(files(panel)).toHaveCount(0);
    expect(await outbound(server, "Removed there")).toMatchObject([{ status: "draft", files: [] }]);
    await send(panel);
    await expect(page.getByText("Message sent")).toBeVisible();
    expect(await outbound(server, "Removed there")).toMatchObject([{ status: "sent", files: [] }]);
  });
}

test("a file removed in one tab doesn't come back in another that can't read the draft", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Old list");
  await saved(panel);
  await picker(panel).setInputFiles(oneFile);
  await expect(files(panel)).toHaveText(["plan.txt6 B"]);
  const { tab, there } = await secondTab(page);
  await expect(files(there)).toHaveText(["plan.txt6 B"]);
  const removal = await hold(page, "**/attachments/*", withMethod("DELETE"));
  const own = await hold(tab, "**/attachments/*", withMethod("DELETE"), (route) => route.abort());
  let reads = 0;
  await tab.route("**/drafts/*", (route) => {
    reads += 1;
    return route.abort("connectionreset");
  });
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await removal.isAsked;
  await expect(files(there)).toHaveText(["plan.txt6 B · Removing…"]);
  const before = reads;
  removal.release();
  await expect(files(panel)).toHaveCount(0);
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(files(there)).toHaveCount(0);
  own.release();
  expect(await outbound(server, "Old list")).toMatchObject([{ files: [] }]);
});

const losesRemoval = (route) =>
  route.request().method() === "DELETE" ? route.abort("connectionreset") : route.fallback();
const tryAgain = (page) => page.evaluate(() => window.dispatchEvent(new Event("online")));

test("a removal settled in one tab clears the doubt about it in the other", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Settled there");
  await saved(panel);
  await picker(panel).setInputFiles(oneFile);
  await expect(files(panel)).toHaveText(["plan.txt6 B"]);
  const { tab, there } = await secondTab(page);
  for (const each of [page, tab]) {
    await each.route("**/attachments/*", losesRemoval);
  }
  const doubt = /We don't know yet if plan\.txt was removed/;
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await expect(panel.getByText(doubt)).toBeVisible();
  await tryAgain(tab);
  await expect(there.getByText(doubt)).toBeVisible();
  // This try of the other tab fails only after the first tab got its answer.
  const late = await hold(tab, "**/attachments/*", withMethod("DELETE"), (route) =>
    route.abort("connectionreset"),
  );
  await tryAgain(tab);
  await late.isAsked;
  await page.unroute("**/attachments/*", losesRemoval);
  await tryAgain(page);
  await expect(files(panel)).toHaveCount(0);
  await expect(files(there)).toHaveCount(0);
  await expect(there.getByRole("alert")).toHaveCount(0);
  const failure = tab.waitForEvent("requestfailed");
  late.release();
  await failure;
  await expect(state(there)).toHaveText("Draft saved");
  await expect(there.getByRole("alert")).toHaveCount(0);
  await send(there);
  await expect(tab.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Settled there")).toMatchObject([{ status: "sent", files: [] }]);
});

test("a forward of a deleted message offers nothing that can't work for its files", async ({
  page,
  server,
}) => {
  const creation = await hold(page, "**/drafts", withMethod("POST"));
  const asked = page.waitForRequest((request) => request.url().endsWith("/drafts"));
  const panel = await opens["a forward"](page);
  await picker(panel).setInputFiles(oneFile);
  await creation.isAsked;
  const { forward_message: uuid } = (await asked).postDataJSON();
  await server.mock("deleteMessage", { slug: "acme", uuid });
  creation.release();
  const alerts = panel.getByRole("alert");
  await expect(
    alerts.filter({ hasText: "The message you're forwarding was deleted" }),
  ).toBeVisible();
  await expect(files(panel).filter({ hasText: "plan.txt" })).toHaveCount(1);
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /plan\.txt again|Send without/ })).toHaveCount(0);
  await expect(alerts).toHaveCount(1);
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await expect(files(panel).filter({ hasText: "plan.txt" })).toHaveCount(0);
  await expect(alerts).toHaveCount(1);
});

/** The files that any window asks the server to remove, by id. */
const removals = (context) => {
  const ids = [];
  context.on("request", (request) => {
    const [kind, id] = new URL(request.url()).pathname.split("/").slice(-2);
    if (request.method() === "DELETE") {
      ids.push(kind === "attachments" ? id : kind);
    }
  });
  return ids;
};

/** The server makes the draft, and this window doesn't get to know: `answer` says how. */
const hideCreation = (page, answer) =>
  page.route("**/drafts", async (route) => answer(route, await route.fetch()));

/** Opens the draft of `page` in a second tab, which gives it its subject. */
async function writeThere(page, title) {
  const tab = await page.context().newPage();
  await tab.goto(page.url());
  const there = composer(tab);
  await subject(there).fill(title);
  await saved(there);
  return { tab, there };
}

const isOffline = (panel) => expect(state(panel)).toHaveText("Offline. Kept on this device");
const isAsking = (panel) =>
  expect(panel.getByRole("alert")).toContainText("changed somewhere else");

/** What this window can know about a draft that a second tab has open. */
const knowledge = {
  "that is saved": async (page) => {
    const panel = await startMessage(page, "First");
    await saved(panel);
    const other = await writeThere(page, "Which files");
    return { panel, ...other };
  },
  "whose first save is on its way": async (page) => {
    const made = Promise.withResolvers();
    const answered = Promise.withResolvers();
    await hideCreation(page, async (route, response) => {
      made.resolve();
      await answered.promise;
      await route.fulfill({ response });
    });
    const panel = await startMessage(page, "First");
    await made.promise;
    return { panel, ...(await writeThere(page, "Which files")), settle: answered.resolve };
  },
  "whose first save got no answer": async (page) => {
    await hideCreation(page, (route) => route.abort("connectionreset"));
    const panel = await startMessage(page, "First");
    await isOffline(panel);
    return { panel, ...(await writeThere(page, "Which files")) };
  },
  "with other text, when the first save got no answer": async (page) => {
    await hideCreation(page, (route) => route.abort("connectionreset"));
    const panel = await startMessage(page, "First");
    await isOffline(panel);
    const other = await writeThere(page, "Which files");
    await page.unroute("**/drafts");
    await page.reload();
    await isAsking(panel);
    return { panel, ...other };
  },
  "with other text, after a save": async (page) => {
    const panel = await startMessage(page, "First");
    await saved(panel);
    const other = await writeThere(page, "Which files");
    await panel.getByRole("textbox", { name: "Message" }).click();
    await page.keyboard.type(", mine");
    await isAsking(panel);
    return { panel, ...other };
  },
};
for (const [what, open] of Object.entries(knowledge)) {
  test(`removing a file here holds a send there, of a draft ${what}`, async ({
    page,
    context,
    server,
  }) => {
    const { panel, tab, there, settle } = await open(page);
    await firstTries["the server was too busy for"](tab, there);
    await expect(files(panel)).toContainText("plan.txt");
    const removed = removals(context);
    const retry = await hold(tab, "**/attachments/*", withMethod("PUT"));
    const asked = tab.waitForRequest((request) => request.method() === "PUT" && isUpload(request));
    await there.getByRole("button", { name: "Try plan.txt again" }).click();
    const id = new URL((await asked).url()).pathname.split("/").at(-1);
    await retry.isAsked;
    await send(there);
    await expect(state(there)).toHaveText("Sending…");
    await panel.getByRole("button", { name: "Remove plan.txt" }).click();
    await expect(files(panel)).toHaveCount(0);
    retry.release();
    await expect(state(there)).toHaveText("Not sent");
    await expect(files(there)).toHaveCount(0);
    expect(await outbound(server, "Which files")).toMatchObject([{ status: "draft", files: [] }]);
    await send(there);
    await expect(tab.getByText("Message sent")).toBeVisible();
    expect(await outbound(server, "Which files")).toMatchObject([{ status: "sent", files: [] }]);
    expect(new Set(removed)).toEqual(new Set([id]));
    settle?.();
  });

  test(`a file removed there is gone here too, of a draft ${what}`, async ({
    page,
    context,
    server,
  }) => {
    const { panel, tab, there, settle } = await open(page);
    const removed = removals(context);
    const asked = tab.waitForRequest(isUpload);
    await picker(there).setInputFiles(oneFile);
    const id = new URL((await asked).url()).pathname.split("/").at(-1);
    await expect(attached(there)).toHaveCount(1);
    await there.getByRole("button", { name: "Remove plan.txt" }).click();
    await expect(files(there)).toHaveCount(0);
    settle?.();
    await expect(files(panel)).toHaveCount(0);
    expect(new Set(removed)).toEqual(new Set([id]));
    await page.unrouteAll();
    await tryAgain(page);
    await panel
      .getByRole("button", { name: /Keep the text on this screen|^Send$/ })
      .first()
      .click();
    await expect(files(panel)).toHaveCount(0);
    expect(
      (await server.mock("messages", { slug: "acme" })).flatMap(({ uuid, files: list }) =>
        page.url().includes(uuid) ? list : [],
      ),
    ).toEqual([]);
  });
}

test("a forward's file can be removed while the text is a question", async ({
  page,
  context,
  server,
}) => {
  await hideCreation(page, (route) => route.abort("connectionreset"));
  await opens["a forward"](page);
  const find = async () =>
    (await server.mock("messages", { slug: "acme", status: "draft" })).find((item) =>
      item.subject.startsWith("Fwd: "),
    );
  await expect.poll(find).toBeDefined();
  const { uuid } = await find();
  const theirs = { subject: "Fwd: from the desktop", html: "<p>Desktop</p>" };
  await server.mock("editDraft", { slug: "acme", uuid, ...theirs });
  await page.unroute("**/drafts");
  await page.reload();
  const panel = composer(page, "Forward");
  await isAsking(panel);
  const link = await attached(panel).getByRole("link").getAttribute("href");
  const removed = removals(context);
  await panel.getByRole("button", { name: "Remove signed-offer.pdf" }).click();
  await expect(files(panel)).toHaveCount(0);
  expect(await find()).toMatchObject({ ...theirs, files: [] });
  expect(removed).toHaveLength(1);
  expect(link).toContain(removed[0]);
});

for (const [what, asked, block, allow] of [
  [
    "before the first save could leave",
    0,
    (page) => page.context().setOffline(true),
    (page) => page.context().setOffline(false),
  ],
  [
    "when the first save didn't arrive",
    1,
    (page) => page.route("**/drafts", (route) => route.abort("connectionreset")),
    (page) => page.unroute("**/drafts"),
  ],
]) {
  test(`a file removed ${what} is not in the message`, async ({ page, context, server }) => {
    const panel = await opens["a new message"](page);
    await expect(panel.getByRole("textbox", { name: "Message" })).toBeVisible();
    await block(page);
    const removed = removals(context);
    await subject(panel).fill("Never there");
    await addRecipient(panel, "To", "ida@fjord.example");
    await picker(panel).setInputFiles(oneFile);
    await expect(files(panel)).toContainText("No connection");
    await panel.getByRole("button", { name: "Remove plan.txt" }).click();
    await expect(files(panel)).toHaveText(asked ? [/Removing…/] : []);
    await allow(page);
    await tryAgain(page);
    await saved(panel);
    await expect(files(panel)).toHaveCount(0);
    expect(new Set(removed).size).toBe(asked);
    await send(panel);
    await expect(page.getByText("Message sent")).toBeVisible();
    expect(await outbound(server, "Never there")).toMatchObject([{ status: "sent", files: [] }]);
  });
}

test("a missing file removed in another tab while the draft moves is asked about once more", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "Moving");
  await saved(panel);
  const asked = page.waitForRequest(isUpload);
  await firstTries["the server was too busy for"](page, panel);
  const id = new URL((await asked).url()).pathname.split("/").at(-1);
  const { there } = await secondTab(page);
  const creation = await hold(page, "**/kite/drafts", withMethod("POST"));
  const removed = removals(context);
  await panel.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: /fly@kite\.example/ }).click();
  await creation.isAsked;
  await expect(panel.getByRole("button", { name: "Remove plan.txt" })).toBeDisabled();
  await there.getByRole("button", { name: "Remove plan.txt" }).click();
  await expect(files(there)).toHaveCount(0);
  creation.release();
  await expect(page).toHaveURL(/kite/);
  await expect(files(panel)).toContainText("plan.txt");
  // Each tab asks for the removal.
  await expect.poll(() => [...new Set(removed)]).toEqual([id, "drafts"]);
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await expect(files(panel)).toHaveCount(0);
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  const [sent] = (await server.mock("messages", { slug: "kite" })).filter(
    (item) => item.subject === "Moving",
  );
  expect(sent).toMatchObject({ status: "sent", files: [] });
});

test("an answer to a removal that comes after the send leaves nothing on this device", async ({
  page,
}) => {
  const panel = await startMessage(page, "Late answer");
  await saved(panel);
  await picker(panel).setInputFiles(oneFile);
  await expect(attached(panel)).toHaveCount(1);
  const { tab, there } = await secondTab(page);
  await expect(attached(there)).toHaveCount(1);
  const answered = Promise.withResolvers();
  await page.route("**/attachments/*", async (route) => {
    const response = await route.fetch();
    await answered.promise;
    await route.fulfill({ response });
  });
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await expect(files(there)).toHaveCount(0);
  await send(there);
  await expect(tab.getByText("Message sent")).toBeVisible();
  const kept = () =>
    page.evaluate(() =>
      Object.keys(localStorage).filter((name) => /-(removed|missing)\//.test(name)),
    );
  expect(await kept()).toEqual([]);
  const response = page.waitForResponse((item) => item.request().method() === "DELETE");
  answered.resolve();
  await (await response).finished();
  await expect(files(panel)).toHaveCount(0);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  expect(await kept()).toEqual([]);
});

const MEGABYTE = 1024 * 1024;
/** On disk: the bytes of a file given in place all go through the test's own process. */
const big = (name, size) => {
  const path = test.info().outputPath(name);
  writeFileSync(path, "");
  truncateSync(path, size * MEGABYTE);
  return path;
};
const missingKeys = (page) =>
  page.evaluate(() =>
    Object.keys(localStorage).filter((name) => name.startsWith("iglo-inbox-missing/")),
  );

for (const [what, isOnline] of [
  ["", true],
  [" while offline", false],
]) {
  test(`a file that is too big for a new message goes at once${what}`, async ({
    page,
    context,
    server,
  }) => {
    const panel = await opens["a new message"](page);
    await expect(panel.getByRole("textbox", { name: "Message" })).toBeVisible();
    await context.setOffline(!isOnline);
    const removed = removals(context);
    await picker(panel).setInputFiles(big("film.zip", 26));
    await expect(files(panel)).toContainText("Too big");
    // Not at a later look at the server: no timer of the app fires from here.
    await stopClock(page);
    await panel.getByRole("button", { name: "Remove film.zip" }).click();
    await expect(files(panel)).toHaveCount(0);
    await page.clock.resume();
    expect(await missingKeys(page)).toEqual([]);
    await context.setOffline(false);
    await tryAgain(page);
    await saved(panel);
    const url = page.url();
    await panel.getByRole("button", { name: "Close and keep the draft" }).click();
    await expect(page.getByText("Draft saved")).toBeVisible();
    await expect(page.getByText("We don't know yet")).toHaveCount(0);
    const [draft] = (await server.mock("messages", { slug: "acme", status: "draft" })).filter(
      ({ uuid }) => url.includes(uuid),
    );
    expect(draft).toMatchObject({ files: [] });
    expect(new Set(removed).size).toBe(isOnline ? 1 : 0);
  });
}

for (const [what, leave] of Object.entries({
  "a reload": (page) => page.reload(),
  "closing it": async (page, panel) => {
    const url = page.url();
    await panel.getByRole("button", { name: "Close and keep the draft" }).click();
    await expect(page.getByText("Not attached: film.zip")).toBeVisible();
    await page.goto(url);
  },
})) {
  test(`a new message with only a file that is too big is there after ${what}`, async ({
    page,
  }) => {
    const panel = await opens["a new message"](page);
    await picker(panel).setInputFiles(big("film.zip", 26));
    await expect(files(panel)).toContainText("Too big");
    await leave(page, panel);
    await expect(files(panel)).toContainText("Too big");
    await panel.getByRole("button", { name: "Remove film.zip" }).click();
    await expect(files(panel)).toHaveCount(0);
    expect(await missingKeys(page)).toEqual([]);
  });
}

/** From now on this tab can't write to the device. */
const fillDevice = (page) =>
  page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });
/** From now on this tab sees of the device only what it saw before and what it writes itself. */
const leaveBehind = (page) =>
  page.evaluate(() => {
    const seen = new Map(Object.entries(localStorage));
    const keysOf = Object.keys;
    Object.keys = (value) => (value === localStorage ? [...seen.keys()] : keysOf(value));
    window.addEventListener("storage", (event) => event.stopImmediatePropagation(), true);
    Storage.prototype.getItem = (key) => seen.get(key) ?? null;
    Storage.prototype.setItem = (key, value) => {
      seen.set(key, value);
      localStorage[key] = value;
    };
    Storage.prototype.removeItem = (key) => {
      seen.delete(key);
      delete localStorage[key];
    };
  });

const devices = {
  "": () => [],
  ", with a full device here": (page) => [page],
  ", with a full device there": (_page, tab) => [tab],
  ", with a full device in both": (page, tab) => [page, tab],
};
/** The upload ends, and what became of the removal in the other tab. */
const orders = {
  "after the removal": async ({ remove, tab, retry }) => {
    const answer = tab.waitForResponse((response) => isRemoval(response.request()));
    await remove();
    expect((await answer).status()).toBe(204);
    retry.release();
  },
  "before the removal arrives": async ({ remove, panel, tab, retry }) => {
    const removal = await hold(tab, "**/attachments/*", withMethod("DELETE"));
    await remove();
    await removal.isAsked;
    // Until this tab has heard of it, the message may rightly go out with the file.
    await expect(files(panel)).toContainText("Removing…");
    retry.release();
    return removal;
  },
};

/** Tries a refused file again, with a send waiting for it, and lists it in a second tab. */
async function retryAndSend(page) {
  const panel = await startMessage(page, "Fits now");
  await saved(panel);
  await picker(panel).setInputFiles(big("one.zip", 15));
  await expect(attached(panel)).toHaveCount(1);
  await picker(panel).setInputFiles(big("two.zip", 15));
  const second = (list) => files(list).filter({ hasText: "two.zip" });
  await expect(second(panel)).toContainText("Too big");
  await panel.getByRole("button", { name: "Remove one.zip" }).click();
  await expect(files(panel)).toHaveCount(1);
  const { tab, there } = await secondTab(page);
  await expect(second(there)).toContainText("Too big");
  return {
    panel,
    tab,
    there,
    start: async () => {
      const retry = await hold(page, "**/attachments/*", withMethod("PUT"));
      const asked = page.waitForRequest(isUpload);
      await panel.getByRole("button", { name: "Try two.zip again" }).click();
      const id = new URL((await asked).url()).pathname.split("/").at(-1);
      await retry.isAsked;
      await send(panel);
      await expect(state(panel)).toHaveText("Sending…");
      return { retry, id };
    },
  };
}

for (const [where, full] of Object.entries(devices)) {
  for (const [order, end] of Object.entries(orders)) {
    test(`a refused file removed in a tab that is behind stays out of a waiting send, uploaded ${order}${where}`, async ({
      page,
      context,
      server,
    }) => {
      const { panel, tab, there, start } = await retryAndSend(page);
      await leaveBehind(tab);
      for (const each of full(page, tab)) {
        await fillDevice(each);
      }
      const removed = removals(context);
      const { retry, id } = await start();
      const remove = () => there.getByRole("button", { name: "Remove two.zip" }).click();
      const held = await end({ remove, panel, tab, retry });
      await expect(state(panel)).toHaveText("Not sent");
      await expect(files(panel)).toHaveCount(0);
      held?.release();
      await expect(files(there)).toHaveCount(0);
      expect(new Set(removed)).toEqual(new Set([id]));
      expect(await outbound(server, "Fits now")).toMatchObject([{ status: "draft", files: [] }]);
    });
  }
}

test("a tab opened later learns of a removal that a full device couldn't keep", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Late");
  await picker(panel).setInputFiles(oneFile);
  await expect(attached(panel)).toHaveCount(1);
  await saved(panel);
  await fillDevice(page);
  const removal = await hold(page, "**/attachments/*", withMethod("DELETE"));
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await removal.isAsked;
  const { there } = await secondTab(page);
  await expect(files(there)).toHaveCount(0);
  expect((await outbound(server, "Late"))[0].files).toEqual([]);
  removal.release();
  await expect(files(panel)).toHaveCount(0);
});

test("news of a removal that comes after it was confirmed doesn't bring the file back", async ({
  page,
  context,
  server,
}) => {
  await context.addInitScript(() => {
    window.BroadcastChannel = class extends BroadcastChannel {
      addEventListener(type, listener) {
        super.addEventListener(type, (event) =>
          setTimeout(() => {
            listener(event);
            document.documentElement.dataset.heard = JSON.stringify(event.data);
          }, 700),
        );
      }
    };
  });
  const { panel, tab, there, start } = await retryAndSend(page);
  await leaveBehind(page);
  const { retry, id } = await start();
  const answer = tab.waitForResponse((response) => isRemoval(response.request()));
  await there.getByRole("button", { name: "Remove two.zip" }).click();
  expect((await answer).status()).toBe(204);
  await expect(page.locator("html")).toHaveAttribute("data-heard", new RegExp(id));
  await expect(files(there)).toHaveCount(0);
  expect(await missingKeys(tab)).toEqual([]);
  retry.release();
  await expect(state(panel)).toHaveText("Not sent");
  await expect(files(panel)).toHaveCount(0);
  expect(await outbound(server, "Fits now")).toMatchObject([{ status: "draft", files: [] }]);
});

test("without a way to hear from other tabs a waiting send asks about a retried file", async ({
  page,
  context,
  server,
}) => {
  await context.addInitScript(() => {
    window.BroadcastChannel = class {
      constructor() {
        throw new DOMException("denied", "SecurityError");
      }
    };
  });
  const { panel, start } = await retryAndSend(page);
  const { retry } = await start();
  retry.release();
  await expect(state(panel)).toHaveText("Not sent");
  await expect(panel.getByRole("alert")).toContainText("can't tell if two.zip was removed");
  expect((await outbound(server, "Fits now"))[0].status).toBe("draft");
  await send(panel);
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Fits now")).toMatchObject([
    { status: "sent", files: ["two.zip"] },
  ]);
});

test("a file that is too big says so after a change of project and a useless retry", async ({
  page,
}) => {
  const panel = await opens["a new message"](page);
  await picker(panel).setInputFiles(big("film.zip", 26));
  const notice = panel.getByRole("group", { name: "What needs your attention" });
  await expect(notice).toContainText("Attachments can be 25 MB together, so film.zip isn't");
  await expect(notice).not.toContainText("Attach it again below");
  await panel.getByRole("button", { name: "Try film.zip again" }).click();
  await expect(notice).toContainText("film.zip is still too big.");
  await panel.getByRole("combobox", { name: "From" }).click();
  await page
    .getByRole("option", { name: /northwind/ })
    .first()
    .click();
  await expect(page).toHaveURL(/compose=northwind/);
  await expect(files(panel)).toContainText("Too big");
  await expect(notice).toContainText("Attachments can be 25 MB together, so film.zip isn't");
  await panel.getByRole("button", { name: "Remove film.zip" }).click();
  await expect(files(panel)).toHaveCount(0);
  await expect(notice).toHaveCount(0);
});

test("a draft that waits for its first save elsewhere isn't called deleted", async ({
  page,
  context,
}) => {
  const panel = await opens["a new message"](page);
  const tab = await context.newPage();
  await expect(page).toHaveURL(/compose=/);
  await tab.goto(page.url());
  await expect(tab.getByText("isn't saved yet. Go on writing there.")).toBeVisible();
  await expect(tab.getByText("no longer here")).toHaveCount(0);
  await subject(panel).fill("Written here");
  await saved(panel);
  await tab.getByRole("button", { name: "Try again" }).click();
  await expect(subject(composer(tab))).toHaveValue("Written here");
});

test("a send says which file another window removed", async ({ page, context }) => {
  const panel = await startMessage(page, "Two files");
  await saved(panel);
  await picker(panel).setInputFiles([
    { ...oneFile[0], name: "one.txt" },
    { ...oneFile[0], name: "two.txt" },
  ]);
  await expect(attached(panel)).toHaveCount(2);
  const tab = await context.newPage();
  await tab.goto(page.url());
  const there = composer(tab);
  await expect(attached(there)).toHaveCount(2);
  // The click on Send counts for what was on the screen, and the removal comes right after it.
  const save = await hold(page, "**/drafts/*", withMethod("PUT"));
  await subject(panel).fill("Two files now");
  await save.isAsked;
  await send(panel);
  await there.getByRole("button", { name: "Remove two.txt" }).click();
  await expect(files(there)).toHaveCount(1);
  save.release();
  await expect(panel.getByText("Removed in another window: two.txt.")).toBeVisible();
  await expect(panel.getByText("No longer attached")).toHaveCount(0);
});
