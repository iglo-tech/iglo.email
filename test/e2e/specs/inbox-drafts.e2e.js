// Keeping drafts in the inbox app: several windows and devices on one draft, lost answers, deleted
// drafts and files (docs/design/16-inbox.md, section 11).
import { createServer } from "node:http";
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
  passUntil,
  PHONE,
  row,
  saved,
  startMessage,
  stopClock,
  test,
  withMethod,
} from "../inbox-helpers.js";
import { productTimer } from "../watch.js";

test("a draft survives a reload and waits in Drafts", async ({ page }) => {
  const panel = await startMessage(page, "Half written");
  await saved(panel);
  await page.reload();
  await expect(panel.getByRole("textbox", { name: "Subject" })).toHaveValue("Half written");
  await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await page.getByRole("link", { name: "Drafts" }).click();
  await row(page, "Half written").getByRole("link").click();
  await expect(panel.getByRole("textbox", { name: "Subject" })).toHaveValue("Half written");
  await panel.getByRole("button", { name: "Delete draft" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete draft" }).click();
  await expect(row(page, "Half written")).toHaveCount(0);
});

test("a draft opens although the connection was lost while it was read", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "On the train");
  await saved(panel);
  const asked = [];
  await page.route("**/drafts/*", (route) => {
    asked.push(route.request().method());
    return asked.length < 3 ? route.abort("connectionreset") : route.fallback();
  });
  await page.reload();
  await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  await expect(panel.getByTestId("save-state")).toHaveText("Draft saved");
  // Reading is all it repeats.
  expect(asked).toEqual(["GET", "GET", "GET"]);
  expect(await outbound(server, "On the train")).toMatchObject([{ status: "draft" }]);
});

test("a draft that doesn't open says so after three tries, and at once when it is refused", async ({
  page,
}) => {
  const panel = await startMessage(page, "No way in");
  await saved(panel);
  let asked = 0;
  let status = 0;
  await page.route("**/drafts/*", (route) => {
    asked += 1;
    return status ? route.fulfill({ status, json: { message: "Not yours" } }) : route.abort();
  });
  await page.reload();
  await expect(page.getByText("The draft didn't open")).toBeVisible();
  expect(asked).toBe(3);
  status = 403;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Not yours")).toBeVisible();
  expect(asked).toBe(4);
});

/** Begins an error and never ends it. */
async function halfAnError() {
  const server = createServer((_request, response) => {
    response.writeHead(503, { "Content-Type": "application/json" });
    response.write('{"message":"Bu');
  });
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { url: `http://127.0.0.1:${server.address().port}/`, close };
}

test.describe("a server that", () => {
  test.use({ requestLimit: "on" });

  for (const what of ["never answers", "stops in the middle of an error"]) {
    test(`${what} keeps a draft from opening for 30 s, once`, async ({ page }) => {
      await page.clock.install();
      // When the app asked for a draft and when it gave up, by the page's clock.
      await page.addInitScript(() => {
        const fetch = window.fetch.bind(window);
        window.draftReads = [];
        window.fetch = (url, options) => {
          if (options?.method === "GET" && /\/drafts\/[^/]+$/.test(url)) {
            const read = { from: Date.now() };
            window.draftReads.push(read);
            options.signal.addEventListener("abort", () => (read.until = Date.now()));
          }
          return fetch(url, options);
        };
      });
      const reads = () => page.evaluate(() => window.draftReads);
      const now = () => page.evaluate(() => Date.now());
      const panel = await startMessage(page, "Silent server");
      await page.clock.runFor(1200);
      await saved(panel);
      await openInbox(page, "/acme/drafts");
      await expect(row(page, "Silent server")).toBeVisible();
      const broken503 = what === "never answers" ? undefined : await halfAnError();
      let asked = 0;
      const begun = page.waitForResponse((response) => response.status() === 503);
      begun.catch(() => {});
      await page.route("**/drafts/*", (route) => {
        if (route.request().method() !== "GET") {
          return route.fallback();
        }
        asked += 1;
        return broken503 && route.continue({ url: broken503.url });
      });
      await stopClock(page);
      await row(page, "Silent server").getByRole("link").click();
      // The app needs some time of its own before it asks.
      await passUntil(page, async () => (await reads()).length, 1);
      await expect.poll(() => asked).toBe(1);
      if (broken503) {
        await begun;
      }
      const [{ from }] = await reads();
      await page.clock.runFor(from + 29_900 - (await now()));
      expect(await reads()).toEqual([{ from }]);
      await expect(page.getByText("The draft didn't open")).toHaveCount(0);
      await page.clock.runFor(200);
      expect(await reads()).toEqual([{ from, until: from + 30_000 }]);
      await expect(page.getByText("The draft didn't open")).toBeVisible();
      await page.clock.runFor(10_000);
      await expect(page.getByText("The draft didn't open")).toBeVisible();
      expect(asked).toBe(1);
      await page.unroute("**/drafts/*");
      await page.getByRole("button", { name: "Try again" }).click();
      await expect(composer(page).getByRole("textbox", { name: "Message" })).toContainText("Hello");
      broken503?.close();
    });
  }
});

for (const [what, method, isStored] of [
  ["the first save is lost on its way", "POST", false],
  ["the answer to the first save is lost", "POST", true],
  ["a later save is lost on its way", "PUT", false],
  ["the answer to a later save is lost", "PUT", true],
]) {
  for (const more of ["", " and the rest"]) {
    const by = more ? "with what was typed since" : "with nothing typed since";
    test(`${what}: the app saves again within 10 s, ${by}`, async ({ page, server }) => {
      await page.clock.install();
      await dropRequestLimits(page);
      const panel = await startMessage(page, "Network changed", undefined, () => stopClock(page));
      const state = panel.getByTestId("save-state");
      if (method === "PUT") {
        await page.clock.runFor(1200);
        await saved(panel);
      }
      let lost = 0;
      await page.route(/\/drafts(\/[^/]+)?$/, async (route) => {
        if (route.request().method() !== method || lost > 0) {
          return route.fallback();
        }
        lost += 1;
        if (isStored) {
          await route.fetch();
        }
        return route.abort("connectionreset");
      });
      await page.keyboard.type(", more");
      await page.clock.runFor(1200);
      await expect(state).toHaveText("Offline. Kept on this device");
      await page.keyboard.type(more);
      await page.clock.runFor(10_000);
      await expect(state).toHaveText("Draft saved");
      expect(await outbound(server, "Network changed")).toMatchObject([
        { status: "draft", html: expect.stringContaining(`Hello Ida, more${more}`) },
      ]);
      expect(lost).toBe(1);
    });
  }
}

test("a list that was still loading shows the draft saved meanwhile", async ({ page }) => {
  const { promise: isListRead, resolve: listRead } = Promise.withResolvers();
  const { promise: isSaved, resolve: draftSaved } = Promise.withResolvers();
  await page.route(/\/threads\?.*view=drafts/, async (route) => {
    const answer = await route.fetch();
    listRead();
    // Read before the draft was saved, and shown after.
    await isSaved;
    await route.fulfill({ response: answer }).catch(() => undefined);
  });
  await page.route("**/drafts", async (route) => {
    await isListRead;
    await route.continue();
  });
  await startMessage(page, "Just in time");
  await page.getByRole("link", { name: "Drafts" }).click();
  await expect(page.getByText("Draft saved")).toBeVisible();
  draftSaved();
  await expect(row(page, "Just in time")).toBeVisible();
});

test("a draft changed elsewhere asks which version to keep", async ({ page, server }) => {
  const panel = await startMessage(page, "Two windows");
  await saved(panel);
  const [draft] = await outbound(server, "Two windows");
  const theirs = { slug: "acme", uuid: draft.uuid, subject: "Two windows", html: "<p>Theirs</p>" };
  await server.mock("editDraft", theirs);
  await page.keyboard.type(", mine");
  const question = panel.getByRole("alert");
  await expect(question).toContainText("changed somewhere else");
  await expect(question).toContainText("Theirs");
  await expect(panel.getByTestId("save-state")).toHaveText("Not saved");
  expect((await outbound(server, "Two windows"))[0].html).toBe("<p>Theirs</p>");
  await question.getByRole("button", { name: "Use the other version" }).click();
  await expect(panel.getByRole("textbox", { name: "Message" })).toHaveText("Theirs");
  await expect(panel.getByRole("textbox", { name: "Message" })).toBeFocused();

  await server.mock("editDraft", { ...theirs, html: "<p>Theirs again</p><p>Twice</p>" });
  await panel.getByRole("textbox", { name: "Message" }).click();
  await page.keyboard.type("Mine wins ");
  await expect(question).toContainText("Theirs again Twice");
  await question.getByRole("button", { name: "Keep the text on this screen" }).click();
  await saved(panel);
  expect((await outbound(server, "Two windows"))[0].html).toContain("Mine wins");
});

test("what another window changed is never sent unseen", async ({ page, server }) => {
  const panel = await startMessage(page, "Plans");
  await saved(panel);
  const [draft] = await outbound(server, "Plans");
  const { uuid } = draft;
  await server.mock("editDraft", {
    slug: "acme",
    uuid,
    subject: "Private",
    html: "<p>Confidential</p>",
  });
  await panel.getByRole("button", { name: "Send" }).click();
  const question = panel.getByRole("alert");
  await expect(question).toContainText("changed somewhere else");
  await expect(question).toContainText("Confidential");
  expect(await outbound(server, "Private")).toMatchObject([{ status: "draft" }]);
  await question.getByRole("button", { name: "Keep the text on this screen" }).click();
  await expect(question).toHaveCount(0);
  await saved(panel);

  await server.mock("attach", { slug: "acme", uuid, filename: "salaries.txt" });
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(question).toContainText("You haven't seen: salaries.txt");
  expect(await outbound(server, "Plans")).toMatchObject([{ status: "draft" }]);
  await panel.getByRole("button", { name: "Remove salaries.txt" }).click();
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  const [sent] = await outbound(server, "Plans");
  expect(sent).toMatchObject({ status: "sent", files: [] });
  expect(sent.html).toContain("Hello Ida");
});

test("a revision the server raised by itself is taken over without a question", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Late id");
  await saved(panel);
  const { uuid } = (await outbound(server, "Late id"))[0];
  const asked = [];
  page.on("response", (response) => {
    if (response.url().includes(uuid) && response.request().method() !== "GET") {
      asked.push(`${response.request().method()} ${response.status()}`);
    }
  });

  await server.mock("raiseRevision", { slug: "acme", uuid });
  await page.keyboard.type(", one more thing");
  await expect.poll(() => asked).toEqual(["PUT 409", "PUT 200"]);
  await saved(panel);
  expect((await outbound(server, "Late id"))[0].html).toContain("one more thing");

  await server.mock("raiseRevision", { slug: "acme", uuid });
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(asked.slice(2)).toEqual(["POST 409", "PUT 200", "POST 200"]);
  expect((await outbound(server, "Late id"))[0].status).toBe("sent");
});

test("a revision raised while the app was closed is taken over too", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "Overnight");
  await saved(panel);
  await context.setOffline(true);
  await page.keyboard.type(", written offline");
  await expect(panel.getByTestId("save-state")).toHaveText("Offline. Kept on this device");
  const address = page.url();
  await page.close();
  const { uuid } = (await outbound(server, "Overnight"))[0];
  await server.mock("raiseRevision", { slug: "acme", uuid });
  await context.setOffline(false);
  const again = await context.newPage();
  await again.goto(address);
  const later = composer(again);
  await saved(later);
  await expect(later.getByRole("alert")).toHaveCount(0);
  expect((await outbound(server, "Overnight"))[0].html).toContain("written offline");
});

test("only a link changed in another window is a question too", async ({ page, server }) => {
  const panel = await startMessage(page, "Same words");
  await saved(panel);
  const [draft] = await outbound(server, "Same words");
  const html = draft.html.replace("Hello Ida", '<a href="https://other.example">Hello Ida</a>');
  expect(html).not.toBe(draft.html);
  await server.mock("editDraft", { slug: "acme", uuid: draft.uuid, subject: "Same words", html });
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByRole("alert")).toContainText("changed somewhere else");
  expect((await outbound(server, "Same words"))[0].status).toBe("draft");
});

test("without a connection the draft stays on the device and is saved later", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "On a train");
  await saved(panel);
  await context.setOffline(true);
  await expect(page.getByText("You're offline. What you write is kept")).toBeVisible();
  await page.keyboard.type(", no signal here");
  await expect(panel.getByTestId("save-state")).toHaveText("Offline. Kept on this device");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByRole("alert")).toBeVisible();
  expect((await outbound(server, "On a train"))[0].status).toBe("draft");
  await page.close();

  await context.setOffline(false);
  const again = await context.newPage();
  await openInbox(again, "/acme/inbox");
  await expect
    .poll(async () => (await outbound(server, "On a train"))[0].html)
    .toContain("no signal here");
  await again.getByRole("link", { name: "Drafts" }).click();
  await row(again, "On a train").getByRole("link").click();
  await expect(composer(again).getByRole("textbox", { name: "Message" })).toContainText(
    "no signal here",
  );
});

test("a repeated first save never overwrites what another device wrote", async ({
  page,
  context,
  server,
}) => {
  let isLost = false;
  await context.route("**/drafts", async (route) => {
    if (isLost) {
      return route.continue();
    }
    isLost = true;
    await route.fetch();
    return route.abort("connectionreset");
  });
  const panel = await startMessage(page, "Rough note");
  await expect(panel.getByTestId("save-state")).toHaveText("Offline. Kept on this device");
  const address = page.url();
  await page.close();
  const [{ uuid }] = await outbound(server, "Rough note");
  const html = "<p>Finished on the desktop</p>";
  await server.mock("editDraft", { slug: "acme", uuid, subject: "Rough note", html });

  // The next start saves leftovers by itself.
  const again = await context.newPage();
  const answer = again.waitForResponse((response) => response.request().method() === "POST");
  await openInbox(again, "/acme/inbox");
  await answer;
  await again.goto(address);
  const question = composer(again).getByRole("alert");
  await expect(question).toContainText("changed somewhere else");
  await expect(question).toContainText("Finished on the desktop");
  expect(await outbound(server, "Rough note")).toMatchObject([{ status: "draft", html }]);
  await composer(again).getByRole("button", { name: "Send" }).click();
  await expect(question).toBeInViewport({ ratio: 0.99 });
  expect(await outbound(server, "Rough note")).toMatchObject([{ status: "draft", html }]);
});

test("a line or an empty paragraph from another window is a question too", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Layout");
  await saved(panel);
  const [draft] = await outbound(server, "Layout");
  await server.mock("editDraft", {
    slug: "acme",
    uuid: draft.uuid,
    subject: "Layout",
    html: `${draft.html}<hr><p></p>`,
  });
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByRole("alert")).toContainText("changed somewhere else");
  expect((await outbound(server, "Layout"))[0].status).toBe("draft");
});

const swap = (people) => people.map(({ name, address }) => ({ address, name }));

test("a server that orders a person's fields otherwise causes no question", async ({
  page,
  server,
}) => {
  await page.route("**/drafts/*", async (route) => {
    const response = await route.fetch();
    const text = await response.text();
    const body = text ? JSON.parse(text) : undefined;
    if (body?.data?.to) {
      Object.assign(body.data, { to: swap(body.data.to) });
    }
    return route.fulfill({ response, body: body ? JSON.stringify(body) : text });
  });
  const panel = await startMessage(page, "Other order");
  await saved(panel);
  const [{ uuid }] = await outbound(server, "Other order");
  await server.mock("raiseRevision", { slug: "acme", uuid });
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
});

test("leaving during an upload warns first", async ({ page }) => {
  const panel = await startMessage(page, "Big file");
  await saved(panel);
  const upload = await hold(page, "**/attachments/*", withMethod("PUT"));
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await upload.isAsked;
  const warned = page.waitForEvent("dialog");
  await page.evaluate(() => void setTimeout(() => location.reload()));
  const dialog = await warned;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();
  upload.release();
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Remove plan.txt" })).toBeVisible();
  await page.reload();
  await expect(panel.getByRole("button", { name: "Remove plan.txt" })).toBeVisible();
});

test("formatting added after a lost first save is saved too", async ({ page, server }) => {
  let isLost = false;
  await page.route("**/drafts", async (route) => {
    if (isLost) {
      return route.continue();
    }
    isLost = true;
    await route.fetch();
    return route.abort("connectionreset");
  });
  const panel = await startMessage(page, "Same words");
  await expect.poll(() => isLost).toBe(true);
  await expect(panel.getByTestId("save-state")).toHaveText("Offline. Kept on this device");
  await page.keyboard.press("Shift+Home");
  await panel.getByRole("button", { name: "Bold" }).click();
  await saved(panel);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  const [sent, ...others] = await outbound(server, "Same words");
  expect(others).toEqual([]);
  expect(sent.html).toContain("<strong>Hello Ida</strong>");
});

test("another window leaves an open draft alone", async ({ page, context, server }) => {
  await page.route("**/drafts", (route) => route.abort());
  const panel = await startMessage(page, "Still writing");
  await expect(panel.getByTestId("save-state")).toHaveText("Offline. Kept on this device");
  const second = await context.newPage();
  await openInbox(second, "/acme/inbox");
  await expect(row(second, "New website for Fjord Hotel")).toBeVisible();
  // Two more drafts on this device that no window has open, before and after the open one.
  await second.evaluate(() => {
    const [key] = Object.keys(localStorage).filter((name) => name.startsWith("iglo-inbox-draft/"));
    const draft = JSON.parse(localStorage.getItem(key));
    for (const digit of ["0", "f"]) {
      const uuid = "00000000-0000-4000-8000-000000000000".replaceAll("0", digit);
      const fields = { ...draft.fields, subject: "Left behind" };
      localStorage.setItem(
        `iglo-inbox-draft/acme/${uuid}/closed`,
        JSON.stringify({ ...draft, fields }),
      );
    }
    window.dispatchEvent(new Event("online"));
  });
  await expect.poll(async () => (await outbound(server, "Left behind")).length).toBe(2);
  expect(await outbound(server, "Still writing")).toEqual([]);
  const held = () =>
    second.evaluate(async () => (await navigator.locks.query()).held.map((lock) => lock.name));
  // Those of the two that were saved end a moment after their save.
  await expect.poll(held).toHaveLength(1);
  await page.close();
  // The closed window's hold ends a moment after it.
  await expect.poll(held).toEqual([]);
  await second.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(async () => (await outbound(server, "Still writing")).length).toBe(1);
});

test("a forward isn't sent with files that weren't on the screen", async ({ page, server }) => {
  const creation = await hold(page, "**/drafts", withMethod("POST"));
  const panel = await opens["a forward"](page);
  await creation.isAsked;
  await addRecipient(panel, "To", "ida@fjord.example");
  await panel.getByRole("textbox", { name: "Subject" }).fill("Fwd: unseen");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByTestId("save-state")).toHaveText("Sending…");
  creation.release();
  const notice = panel.getByRole("alert");
  await expect(notice).toContainText("You haven't seen");
  await expect(notice).toContainText("signed-offer.pdf");
  await expect(notice).toBeInViewport({ ratio: 0.99 });
  await expect(panel.getByRole("button", { name: "Remove signed-offer.pdf" })).toBeVisible();
  expect(await outbound(server, "Fwd: unseen")).toMatchObject([{ status: "draft" }]);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Fwd: unseen")).toMatchObject([
    { status: "sent", files: ["signed-offer.pdf"] },
  ]);
});

test("files that show up behind the subject question aren't sent either", async ({
  page,
  server,
}) => {
  const creation = await hold(page, "**/drafts", withMethod("POST"));
  const panel = await opens["a forward"](page);
  await creation.isAsked;
  await addRecipient(panel, "To", "ida@fjord.example");
  await panel.getByRole("textbox", { name: "Subject" }).fill("");
  await panel.getByRole("button", { name: "Send" }).click();
  const question = page.getByRole("alertdialog");
  await expect(question).toBeVisible();
  creation.release();
  // The question hides the rest of the page from roles.
  await expect(
    page.locator('section[aria-label^="Forward"] ul', { hasText: "signed-offer.pdf" }),
  ).toBeAttached();
  await question.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByRole("alert")).toContainText("You haven't seen");
  expect(await outbound(server, "")).toMatchObject([{ status: "draft" }]);
});

test("the conflict question names To, Cc and Bcc apart", async ({ page, server }) => {
  const panel = await startMessage(page, "Who gets it");
  await panel.getByRole("button", { name: "Cc, Bcc" }).click();
  await addRecipient(panel, "Bcc", "boss@example.com");
  await saved(panel);
  const [{ uuid, html }] = await outbound(server, "Who gets it");
  await server.mock("editDraft", {
    slug: "acme",
    uuid,
    subject: "Who gets it",
    html,
    cc: ["boss@example.com"],
    bcc: [],
  });
  await panel.getByRole("button", { name: "Send" }).click();
  const question = panel.getByRole("alert");
  await expect(question.getByText("Cc: boss@example.com", { exact: true })).toBeVisible();
  await expect(question.getByText("Bcc: none", { exact: true })).toBeVisible();
  await expect(question.getByText(/^To: /)).toHaveCount(0);
});

const forwarded = async (server) =>
  (await server.mock("messages", { slug: "acme", status: "draft" })).find((item) =>
    item.subject.startsWith("Fwd: "),
  );
const copies = (page) =>
  page.evaluate(() =>
    Object.keys(localStorage).filter((name) => name.startsWith("iglo-inbox-draft/")),
  );
const closeDraft = (panel) =>
  panel.getByRole("button", { name: "Close and keep the draft" }).click();
/** Whatever the app deletes while a test runs. */
const deletions = (page) => {
  const list = [];
  page.on("request", (request) => {
    if (request.method() === "DELETE") {
      list.push(new URL(request.url()).pathname.split("/").at(-2));
    }
  });
  return list;
};

test("a draft that takes over from a deleted one has no files, and says which", async ({
  page,
  server,
}) => {
  const panel = await opens["a forward"](page);
  await panel.getByRole("button", { name: "Remove signed-offer.pdf" }).click();
  await panel.locator('input[type="file"]').setInputFiles([
    // The same name and size as the original's file.
    { name: "signed-offer.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(231_044, "A") },
    ...oneFile,
  ]);
  await addRecipient(panel, "To", "ida@fjord.example");
  await panel.getByRole("textbox", { name: "Subject" }).fill("Fwd: my version");
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  await saved(panel);
  const { uuid } = (await outbound(server, "Fwd: my version"))[0];
  await server.mock("deleteDraft", { slug: "acme", uuid });
  await panel.getByRole("button", { name: "Send" }).click();
  const deleted = deletions(page);
  await panel.getByRole("button", { name: "Keep as a new draft" }).click();

  const copy = composer(page);
  const notice = copy.getByRole("alert");
  await expect(notice).toContainText("Files are missing");
  await expect(notice).toContainText("signed-offer.pdf");
  await expect(notice).toContainText("plan.txt");
  await expect.poll(async () => (await outbound(server, "Fwd: my version"))[0]?.files).toEqual([]);
  // Neither typing, nor waiting, nor a reload is an answer.
  await copy.getByRole("textbox", { name: "Subject" }).fill("Fwd: my version again");
  await expect.poll(async () => (await outbound(server, "Fwd: my version again")).length).toBe(1);
  await page.reload();
  await expect(notice).toContainText("signed-offer.pdf");
  await expect(notice).toContainText("plan.txt");
  await copy.getByRole("button", { name: "Send", exact: true }).click();
  await expect(notice).toBeInViewport({ ratio: 0.99 });
  await expect(copy.getByTestId("save-state")).toHaveText("Not sent");
  expect(deleted).toEqual([]);
  // Attaching one again leaves the question about the other.
  const choosing = page.waitForEvent("filechooser");
  await copy.getByRole("button", { name: "Choose plan.txt again" }).click();
  await (await choosing).setFiles(oneFile);
  await expect(notice).toContainText("signed-offer.pdf isn't attached.");
  await copy.getByRole("button", { name: "Send", exact: true }).click();
  expect(await outbound(server, "Fwd: my version again")).toMatchObject([{ status: "draft" }]);
  await copy.getByRole("button", { name: "Send without this file" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Fwd: my version again")).toMatchObject([
    { status: "sent", files: ["plan.txt"] },
  ]);
  // Only the two answers: another file instead, and none.
  expect(deleted).toEqual(["attachments", "attachments"]);
});

test("an unused forward that may exist is compared before it is saved over", async ({
  page,
  context,
  server,
}) => {
  let isLost = false;
  const stored = Promise.withResolvers();
  await context.route("**/drafts", async (route) => {
    if (isLost) {
      return route.continue();
    }
    isLost = true;
    await route.fetch();
    stored.resolve();
    return route.abort("connectionreset");
  });
  await opens["a forward"](page);
  await stored.promise;
  const { uuid } = await forwarded(server);
  const theirs = { subject: "Fwd: from the desktop", html: "<p>Desktop</p>" };
  await server.mock("editDraft", { slug: "acme", uuid, ...theirs, bcc: ["boss@example.com"] });
  await page.reload();
  const panel = composer(page, "Forward");
  const question = panel.getByRole("alert");
  await expect(question).toContainText("changed somewhere else");
  await expect(question).toContainText("Bcc: boss@example.com");
  await addRecipient(panel, "To", "ida@fjord.example");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(question).toBeInViewport({ ratio: 0.99 });
  expect(await forwarded(server)).toMatchObject({ status: "draft", ...theirs });
});

test("closing a forward deletes it only when nobody used it", async ({ page, server }) => {
  const deleted = deletions(page);
  const start = async () => {
    const panel = await opens["a forward"](page);
    await expect(panel.getByRole("button", { name: "Remove signed-offer.pdf" })).toBeVisible();
    return panel;
  };
  await closeDraft(await start());
  await expect.poll(() => forwarded(server)).toBeUndefined();
  expect(deleted).toEqual(["drafts"]);

  const withFile = await start();
  await withFile.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(withFile.getByRole("button", { name: "Remove plan.txt" })).toBeVisible();
  await closeDraft(withFile);
  await expect(page.getByText("Draft saved")).toBeVisible();
  const { uuid, files } = await forwarded(server);
  expect(files).toEqual(["signed-offer.pdf", "plan.txt"]);
  await server.mock("deleteDraft", { slug: "acme", uuid });

  const edited = await start();
  const { uuid: second } = await forwarded(server);
  const html = "<p>Finished on the desktop</p>";
  await server.mock("editDraft", { slug: "acme", uuid: second, subject: "Fwd: desktop", html });
  await closeDraft(edited);
  await expect(page.getByText("Draft kept", { exact: true })).toBeVisible();
  expect(await forwarded(server)).toMatchObject({ uuid: second, html });
  await server.mock("deleteDraft", { slug: "acme", uuid: second });

  const attached = await start();
  const { uuid: third } = await forwarded(server);
  await server.mock("attach", { slug: "acme", uuid: third, filename: "late.pdf" });
  const refused = page.waitForResponse(
    (response) => response.request().method() === "DELETE" && response.status() === 409,
  );
  await closeDraft(attached);
  await refused;
  expect((await forwarded(server)).files).toEqual(["signed-offer.pdf", "late.pdf"]);
});

test("a file still on its way when the draft is closed is finished or reported", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Closed early");
  await saved(panel);
  const upload = await hold(page, "**/attachments/*", withMethod("PUT"));
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await upload.isAsked;
  await closeDraft(panel);
  await expect(page.getByText("Still uploading your file")).toBeVisible();
  await expect(page.getByText("Draft saved")).toHaveCount(0);
  // The page still warns, though the composer is gone.
  const warned = page.waitForEvent("dialog");
  await page.evaluate(() => void setTimeout(() => location.reload()));
  await (await warned).dismiss();
  upload.release();
  await expect(page.getByText("Draft saved")).toBeVisible();
  expect(await outbound(server, "Closed early")).toMatchObject([{ files: ["plan.txt"] }]);

  await page.unroute("**/attachments/*");
  await page.getByRole("link", { name: "Drafts" }).click();
  await row(page, "Closed early").getByRole("link").click();
  const failing = await hold(page, "**/attachments/*", withMethod("PUT"), broken);
  await panel
    .locator('input[type="file"]')
    .setInputFiles([{ name: "map.txt", mimeType: "text/plain", buffer: Buffer.from("a map") }]);
  await failing.isAsked;
  await closeDraft(panel);
  failing.release();
  await expect(page.getByText("Not attached: map.txt")).toBeVisible();
  await expect(page.getByText("Still uploading your file")).toHaveCount(0);
  expect(await outbound(server, "Closed early")).toMatchObject([{ files: ["plan.txt"] }]);
});

test("a draft opened again while it closes goes on where it was", async ({ page }) => {
  const panel = await startMessage(page, "Back again");
  await saved(panel);
  await page.getByRole("link", { name: "Drafts" }).click();
  await row(page, "Back again").getByRole("link").click();
  const upload = await hold(page, "**/attachments/*", withMethod("PUT"));
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await upload.isAsked;
  await closeDraft(panel);
  await expect(panel).toHaveCount(0);
  await row(page, "Back again").getByRole("link").click();
  await expect(panel.getByRole("progressbar")).toHaveCount(1);
  upload.release();
  await expect(panel.getByRole("button", { name: "Remove plan.txt" })).toBeVisible();
  await panel.getByRole("textbox", { name: "Subject" }).fill("Back again, and on");
  await saved(panel);
});

const chooseSender = async (page, panel, address) => {
  await panel.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: address }).click();
};

test("moving to another project keeps a draft that was changed elsewhere", async ({
  page,
  server,
}) => {
  const inKite = async (subject) =>
    (await server.mock("messages", { slug: "kite", status: "draft" })).filter(
      (item) => item.subject === subject,
    );
  const panel = await startMessage(page, "Shared");
  await saved(panel);
  const { uuid } = (await outbound(server, "Shared"))[0];
  const theirs = { subject: "Desktop finished", html: "<p>All of it</p>" };
  // Changed while the new draft was being made.
  const creation = await hold(page, "**/kite/drafts", withMethod("POST"));
  await chooseSender(page, panel, /fly@kite\.example/);
  await creation.isAsked;
  await expect(panel.getByTestId("save-state")).toHaveText("Moving…");
  await server.mock("editDraft", { slug: "acme", uuid, ...theirs });
  await server.mock("attach", { slug: "acme", uuid, filename: "late.pdf" });
  creation.release();
  await expect(page.getByText("There are two drafts now")).toBeVisible();
  expect(await outbound(server, "Desktop finished")).toMatchObject([
    { status: "draft", html: theirs.html, files: ["late.pdf"] },
  ]);
  await expect.poll(() => inKite("Shared")).toHaveLength(1);
  await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");

  // Nobody else touched this one, so it leaves nothing behind.
  await panel.getByRole("textbox", { name: "Subject" }).fill("Back to Acme");
  await saved(panel);
  await chooseSender(page, panel, /robin@acme\.example/);
  await expect.poll(() => inKite("Back to Acme")).toEqual([]);
  await expect.poll(() => outbound(server, "Back to Acme")).toHaveLength(1);

  const from = panel.getByRole("combobox", { name: "From" });
  await expect(from).toContainText("robin@acme.example");

  // Without a connection nothing moves and nothing is lost.
  await page.route("**/kite/drafts", (route) => route.abort());
  await chooseSender(page, panel, /fly@kite\.example/);
  await expect(panel.getByRole("alert")).toContainText("Not moved");
  await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  expect(await outbound(server, "Back to Acme")).toHaveLength(1);
});

test("answering a question and repeating a save never delete an attached file", async ({
  page,
  server,
}) => {
  const deleted = deletions(page);
  const panel = await startMessage(page, "Late file");
  await saved(panel);
  const { uuid } = (await outbound(server, "Late file"))[0];
  await server.mock("editDraft", { slug: "acme", uuid, subject: "Late file", html: "<p>B</p>" });
  await page.keyboard.type(", mine");
  const question = panel.getByRole("alert");
  await expect(question).toContainText("changed somewhere else");
  await server.mock("attach", { slug: "acme", uuid, filename: "late.pdf" });
  await question.getByRole("button", { name: "Keep the text on this screen" }).click();
  await saved(panel);
  await expect(panel.getByRole("button", { name: "Remove late.pdf" })).toBeVisible();

  // A draft that replaces a deleted one, whose creation got no answer.
  await server.mock("deleteDraft", { slug: "acme", uuid });
  await panel.getByRole("button", { name: "Send" }).click();
  let isLost = false;
  await page.route("**/drafts", async (route) => {
    if (isLost) {
      return route.continue();
    }
    isLost = true;
    await route.fetch();
    return route.abort("connectionreset");
  });
  await panel.getByRole("button", { name: "Keep as a new draft" }).click();
  await expect.poll(async () => (await outbound(server, "Late file")).length).toBe(1);
  const { uuid: next } = (await outbound(server, "Late file"))[0];
  await server.mock("attach", { slug: "acme", uuid: next, filename: "later.pdf" });
  expect(deleted).toEqual([]);
  await panel.getByRole("button", { name: "Send without this file" }).click();
  await expect(question.last()).toContainText("You haven't seen: later.pdf");
  expect(await outbound(server, "Late file")).toMatchObject([
    { status: "draft", files: ["later.pdf"] },
  ]);
  // Only the file it was asked for, never the one the server has.
  expect(deleted).toEqual(["attachments"]);
});

test("two windows on one draft keep their own copies", async ({ page, context, server }) => {
  const panel = await startMessage(page, "Shared notes");
  await saved(panel);
  const { uuid } = (await outbound(server, "Shared notes"))[0];
  const second = await context.newPage();
  await second.goto(page.url());
  const other = composer(second);
  await expect(other.getByRole("textbox", { name: "Subject" })).toHaveValue("Shared notes");
  await second.route(`**/drafts/${uuid}`, (route) => route.abort());
  await other.getByRole("textbox", { name: "Subject" }).fill("Device-only notes");
  await expect(other.getByTestId("save-state")).toHaveText("Offline. Kept on this device");

  // The copy of an editor that is open isn't a leftover.
  const looked = page.waitForResponse(/threads\?/);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await looked;
  expect(await copies(page)).toHaveLength(1);
  await second.close();

  await panel.getByRole("textbox", { name: "Subject" }).fill("Notes from A");
  await saved(panel);
  expect(await outbound(server, "Notes from A")).toHaveLength(1);
  expect(await copies(page)).toHaveLength(1);
  await closeDraft(panel);
  await expect(page.getByText("Draft saved")).toBeVisible();

  await page.getByRole("link", { name: "Drafts" }).click();
  await row(page, "Notes from A").getByRole("link").click();
  const question = panel.getByRole("alert");
  await expect(question).toContainText("changed somewhere else");
  await expect(question).toContainText("Notes from A");
  await expect(panel.getByRole("textbox", { name: "Subject" })).toHaveValue("Device-only notes");
  await question.getByRole("button", { name: "Keep the text on this screen" }).click();
  await saved(panel);
  expect(await outbound(server, "Device-only notes")).toHaveLength(1);
  expect(await copies(page)).toEqual([]);
});

test("of several leftovers one is saved and the others are questions", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "Base");
  await saved(panel);
  const address = page.url();
  const { uuid } = (await outbound(server, "Base"))[0];
  await context.route(`**/drafts/${uuid}`, (route) =>
    route.request().method() === "PUT" ? route.abort() : route.continue(),
  );
  const second = await context.newPage();
  await second.goto(address);
  for (const [window, subject] of [
    [page, "From the first"],
    [second, "From the second"],
  ]) {
    const editor = composer(window);
    await editor.getByRole("textbox", { name: "Subject" }).fill(subject);
    await expect(editor.getByTestId("save-state")).toHaveText("Offline. Kept on this device");
  }
  await page.close();
  await second.close();
  await context.unroute(`**/drafts/${uuid}`);

  const again = await context.newPage();
  await openInbox(again, "/acme/inbox");
  await expect.poll(async () => (await outbound(server, "From the second")).length).toBe(1);
  await expect.poll(async () => (await copies(again)).length).toBe(1);
  await again.goto(address);
  const later = composer(again);
  await expect(later.getByRole("alert")).toContainText("changed somewhere else");
  await expect(later.getByRole("alert")).toContainText("From the second");
  await expect(later.getByRole("textbox", { name: "Subject" })).toHaveValue("From the first");
});

test("a leftover of a draft deleted elsewhere is offered as text without files", async ({
  page,
  context,
  server,
}) => {
  const panel = await startMessage(page, "Orphan");
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(panel.getByRole("button", { name: "Remove plan.txt" })).toBeVisible();
  await saved(panel);
  const address = page.url();
  const { uuid } = (await outbound(server, "Orphan"))[0];
  await context.setOffline(true);
  await panel.getByRole("textbox", { name: "Subject" }).fill("Orphan, longer");
  await expect(panel.getByTestId("save-state")).toHaveText("Offline. Kept on this device");
  await page.close();
  await server.mock("deleteDraft", { slug: "acme", uuid });
  await context.setOffline(false);
  const again = await context.newPage();
  await again.goto(address);
  const later = composer(again);
  await later.getByRole("button", { name: "Keep as a new draft" }).click();
  await expect(later.getByRole("alert")).toContainText("plan.txt isn't attached.");
  await expect.poll(async () => (await outbound(server, "Orphan, longer")).length).toBe(1);
});

test("deleting asks again when the draft changed elsewhere", async ({ page, server }) => {
  const panel = await startMessage(page, "Doomed");
  await saved(panel);
  const { uuid } = (await outbound(server, "Doomed"))[0];
  const erase = async () => {
    await panel.getByRole("button", { name: "Delete draft" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete draft" }).click();
  };
  const notice = panel.getByRole("alert");
  await server.mock("attach", { slug: "acme", uuid, filename: "late.pdf" });
  await erase();
  await expect(notice).toContainText(
    "Not deleted yet: check the files. You haven't seen: late.pdf",
  );
  await expect(notice).toBeInViewport({ ratio: 0.99 });
  await server.mock("editDraft", { slug: "acme", uuid, subject: "Rescued", html: "<p>Keep</p>" });
  await erase();
  await expect(notice).toContainText("changed somewhere else");
  expect(await outbound(server, "Rescued")).toHaveLength(1);
  await erase();
  await expect(page.getByText("Draft deleted")).toBeVisible();
  expect(await outbound(server, "Rescued")).toEqual([]);
});

const waysOut = {
  "the close button": (page, panel) =>
    panel.getByRole("button", { name: "Close and keep the draft" }).click(),
  Back: (page) => page.goBack(),
  Escape: (page) => page.keyboard.press("Escape"),
  "another conversation": (page) => row(page, "Issue 48").getByRole("link").click(),
  "another project": (page) => page.getByRole("link", { name: /^Kite/ }).first().click(),
};

for (const [way, leave] of Object.entries(waysOut)) {
  test(`a file on its way is finished after leaving by ${way}`, async ({ page, server }) => {
    const panel = await opens["a reply"](page);
    await page.keyboard.type("With a file");
    await saved(panel);
    const upload = await hold(page, "**/attachments/*", withMethod("PUT"));
    await panel.locator('input[type="file"]').setInputFiles(oneFile);
    await upload.isAsked;
    await panel.getByRole("textbox", { name: "Message" }).focus();
    await leave(page, panel);
    await expect(panel).toHaveCount(0);
    await expect(page.getByText("Still uploading your file")).toBeVisible();
    await expect(page.getByText("Draft saved")).toHaveCount(0);
    upload.release();
    await expect(page.getByText("Draft saved")).toBeVisible();
    const drafts = (await server.mock("messages", { slug: "acme" })).filter((item) =>
      item.html.includes("With a file"),
    );
    expect(drafts).toMatchObject([{ status: "draft", files: ["plan.txt"] }]);
  });
}

test.describe("on a phone", () => {
  test.use({ viewport: PHONE, hasTouch: true, isMobile: true });

  test("a notice shows its whole headline, with a reason and a button or without", async ({
    page,
    server,
  }) => {
    const isWhole = async (text) => {
      const title = page.locator("[data-toast-title]", { hasText: text });
      await expect(title).toBeVisible();
      await expect
        .poll(() =>
          title.evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const text = range.getBoundingClientRect();
            const [box, notice] = [element, element.closest("[role=dialog]")].map((item) =>
              item.getBoundingClientRect(),
            );
            return {
              isCut: element.scrollWidth > element.clientWidth + 1,
              isInside:
                text.left >= notice.left - 1 &&
                text.right <= Math.min(notice.right, innerWidth) + 1 &&
                text.width <= box.width + 1,
              isReadable: box.width > 150,
            };
          }),
        )
        .toEqual({ isCut: false, isInside: true, isReadable: true });
    };
    const panel = await startMessage(page, "Notices");
    await saved(panel);
    const upload = await hold(page, "**/attachments/*", withMethod("PUT"), broken);
    await panel.locator('input[type="file"]').setInputFiles([
      {
        name: "a-rather-long-name-for-one-file-2026-final.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("a plan"),
      },
    ]);
    await upload.isAsked;
    await panel.getByRole("button", { name: "Close and keep the draft" }).click();
    await isWhole("Still uploading your file");
    upload.release();
    await isWhole("Not attached: a-rather-long-name");
    await openInbox(page, "/acme/t/acme-newsletter");
    await page.getByRole("button", { name: "Archive" }).click();
    await isWhole("Archived: Issue 48: Five papers worth touching");
  });
});

test("a busy server is asked again, and a refused text stays on the device", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Hard to clean");
  await saved(panel);
  const answerWith = (status, times) =>
    server.mock("fail", { path: "/drafts/", method: "PUT", status, times });
  const body = panel.getByRole("textbox", { name: "Message" });
  await body.focus();
  await answerWith(429, 99);
  await page.keyboard.type("Busy ");
  await expect(panel.getByTestId("save-state")).toHaveText("Couldn't save. Trying again…");
  await answerWith(429, 0);
  await productTimer("the draft's next try to save", 10_000, () => saved(panel));
  expect((await outbound(server, "Hard to clean"))[0].html).toContain("Busy");

  await answerWith(422, 99);
  await page.keyboard.type("Refused ");
  await expect(panel.getByTestId("save-state")).toHaveText("Not saved");
  await expect(panel.getByRole("alert")).toContainText(
    /[.] What you wrote is kept on this device[.]/,
  );
  await closeDraft(panel);
  await expect(page.getByText("The server didn't take it")).toBeVisible();
  await page.reload();
  await answerWith(422, 0);
  await page.getByRole("link", { name: "Drafts" }).click();
  await row(page, "Hard to clean").getByRole("link").click();
  await expect(body).toContainText("Refused");
  await expect
    .poll(async () => (await outbound(server, "Hard to clean"))[0].html)
    .toContain("Refused");
});

test("a draft sent from another window while it moves is said to be gone", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Sent meanwhile");
  await saved(panel);
  const { uuid } = (await outbound(server, "Sent meanwhile"))[0];
  const creation = await hold(page, "**/kite/drafts", withMethod("POST"));
  await chooseSender(page, panel, /fly@kite\.example/);
  await creation.isAsked;
  await server.mock("deleteDraft", { slug: "acme", uuid });
  creation.release();
  await expect(page.getByText("The draft in Acme Studio is gone")).toBeVisible();
  await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
});
