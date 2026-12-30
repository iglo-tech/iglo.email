// A message that doesn't go out, on the real server with a mail server that is stuck. The server's
// clock is moved on by hand. Only the app's own look for new mail takes a fixed time, and it is named.
import {
  addRecipient,
  composer,
  conversation,
  expect,
  openInbox,
  PHONE,
  row,
  saved,
  test as base,
} from "../inbox-helpers.js";
import { productTimer } from "../watch.js";

const test = base.extend({
  script: ["test/inbox/real-server.ts", { option: true }],
  /** Opens the inbox app as the operator, on this device or on another one. */
  signedIn: async ({ server }, use) => {
    await use(async (context) => {
      const cookies = (await server.mock("session")).split("; ").map((pair) => pair.split("="));
      await context.addCookies(
        cookies.map(([name, value]) => ({ name, value, url: server.origin })),
      );
      await context.addInitScript(() => {
        const fetch = window.fetch.bind(window);
        window.readMarks = 0;
        window.fetch = (url, options) => {
          window.readMarks += Number(options?.method === "PATCH");
          return fetch(url, options);
        };
      });
      return context.newPage();
    });
  },
});

/** The app looks for new mail every 20 s (web/inbox/lib/queries.ts, POLL_MS). */
const nextLook = (work) => productTimer("the app's next look for new mail", 20_000, work);
const ANA = "ana@example.net";
const STUCK = "stuck@example.net";
async function write(page, to = [ANA]) {
  await openInbox(page, "/main/inbox");
  await page.getByRole("button", { name: "Compose" }).click();
  const panel = composer(page);
  for (const address of to) {
    await addRecipient(panel, "To", address);
  }
  await panel.getByRole("textbox", { name: "Subject" }).fill("Offer");
  await panel.getByRole("textbox", { name: "Message" }).click();
  await page.keyboard.type("Hello Ana");
  return panel;
}
const inbox = (page) =>
  page.getByRole("navigation", { name: "Mail" }).getByRole("link", { name: /^Inbox/ });

/** The mail server is stuck with someone else's message, and ours waits behind it. */
async function sendIntoTheQueue(server, panel, subject) {
  await server.mock("stick", { to: [STUCK] });
  await server.mock("sendTo", { to: STUCK });
  await expect.poll(() => server.mock("held")).toBe(1);
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => server.mock("statusOf", { subject })).toEqual(["sending"]);
}
async function giveUp(server, subject, status) {
  await server.mock("pass", { seconds: 61 });
  await expect.poll(() => server.mock("statusOf", { subject })).toEqual([status]);
}

test("a new message that failed after the app was closed is in the inbox of every device", async ({
  context,
  browser,
  server,
  signedIn,
}) => {
  const page = await signedIn(context);
  const panel = await write(page);
  await saved(panel);
  await sendIntoTheQueue(server, panel, "Offer");
  await page.close();
  await giveUp(server, "Offer", "failed");

  const elsewhere = await signedIn(await browser.newContext());
  for (const device of [elsewhere, await context.newPage()]) {
    await device.goto(`${server.origin}/_/inbox/main/inbox`);
    await expect(row(device, "Offer")).toContainText("Not sent");
    if (device === elsewhere) {
      await expect(row(device, "Offer").getByLabel("Unread")).toBeVisible();
    }
    await row(device, "Offer").getByRole("link").click();
    await expect(conversation(device).getByText("This message wasn't sent")).toBeVisible();
    await expect(conversation(device).getByRole("button", { name: "Send again" })).toBeVisible();
    await expect(row(device, "Offer").getByLabel("Unread")).toHaveCount(0);
  }
  await elsewhere.context().close();
});

test("a message that one person was refused says so in the inbox after the app was closed", async ({
  context,
  server,
  signedIn,
}) => {
  const page = await signedIn(context);
  const panel = await write(page, [ANA, "bad@example.net"]);
  await saved(panel);
  await server.mock("refuse", { to: "bad@example.net" });
  await server.mock("stick", { to: [ANA] });
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => server.mock("held")).toBe(1);
  await page.close();
  await server.mock("release");
  await expect.poll(() => server.mock("statusOf", { subject: "Offer" })).toEqual(["sent"]);
  const later = await context.newPage();
  await later.goto(`${server.origin}/_/inbox/main/inbox`);
  await expect(row(later, "Offer")).toContainText("Not sent to everyone");
  await row(later, "Offer").getByRole("link").click();
  await expect(conversation(later).getByText("One person didn't get this message")).toBeVisible();
});

for (const what of ["a new message", "a reply", "a reply that newer mail overtook"]) {
  test(`${what} that fails while the writer looks on is shown there, and isn't left unread`, async ({
    context,
    server,
    signedIn,
  }) => {
    const page = await signedIn(context);
    let panel;
    let subject = "Offer";
    if (what !== "a new message") {
      subject = "Re: Question";
      await server.mock("deliver", { slug: "main", id: "q@example.net" });
      await openInbox(page, "/main/inbox");
      await row(page, "Question").getByRole("link").click();
      await conversation(page).getByRole("button", { name: "Reply", exact: true }).last().click();
      panel = composer(page, "Reply");
      await expect(panel.getByRole("textbox", { name: "Message" })).toBeFocused();
      await page.keyboard.type("Yes, on Monday");
    } else {
      panel = await write(page);
    }
    await saved(panel);
    await sendIntoTheQueue(server, panel, subject);
    if (what === "a reply that newer mail overtook") {
      await server.mock("deliver", {
        slug: "main",
        id: "more@example.net",
        subject: "Re: Question",
        headers: ["In-Reply-To: <q@example.net>"],
        text: "One more thing",
      });
      await nextLook(() => expect(conversation(page).getByRole("article")).toHaveCount(3));
      await expect.poll(() => server.mock("unread")).toBe(0);
    }
    await giveUp(server, subject, "failed");
    const shown = subject.replace("Re: ", "");
    await expect(conversation(page).getByText("This message wasn't sent")).toBeVisible();
    await expect(conversation(page).getByRole("heading", { name: shown })).toBeVisible();
    await expect(row(page, shown)).toContainText("Not sent");
    // Only the message that was stuck, which nobody has looked at, is still unread.
    await expect.poll(() => server.mock("unread")).toBe(1);
    await expect(row(page, "Someone else's").getByLabel("Unread")).toBeVisible();
    await expect(row(page, shown).getByLabel("Unread")).toHaveCount(0);
    await expect(inbox(page)).toContainText("1 unread");
    await expect(page).toHaveURL(/\/_\/inbox\/main\/t\//);
  });
}

const REFUSED = "One person didn't get this message";
/**
 * A reply to two people that is still on its way when newer mail arrives and the page is loaded again,
 * so it is collapsed. `done` lets the mail server finish: it refuses one of the two.
 */
async function reloadedWhileSending({ context, server, signedIn }, newer, viewport) {
  const page = await signedIn(context);
  if (viewport) {
    await page.setViewportSize(viewport);
  }
  await server.mock("deliver", { slug: "main", id: "q@example.net" });
  await openInbox(page, "/main/inbox");
  await row(page, "Question").getByRole("link").click();
  const shown = conversation(page);
  await shown.getByRole("button", { name: "Reply", exact: true }).last().click();
  const panel = composer(page, "Reply");
  await expect(panel.getByRole("textbox", { name: "Message" })).toBeFocused();
  await page.keyboard.type("Yes, on Monday");
  await addRecipient(panel, "To", "bad@example.net");
  await saved(panel);
  await server.mock("refuse", { to: "bad@example.net" });
  await server.mock("stick", { to: [ANA] });
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => server.mock("held")).toBe(1);
  await server.mock("deliver", {
    slug: "main",
    id: "more@example.net",
    subject: "Re: Question",
    headers: ["In-Reply-To: <q@example.net>"],
    text: newer,
  });
  await expect.poll(() => server.mock("unread")).toBe(1);
  if (viewport) {
    // The editor covers a phone until the message is out, so this is the app opened afresh.
    await openInbox(page, "/main/inbox");
    await row(page, "Question").getByRole("link").click();
  } else {
    await page.reload();
  }
  await expect(shown.getByRole("article")).toHaveCount(3);
  await expect.poll(() => server.mock("unread")).toBe(0);
  // Read by now, so the newest message is the only open one.
  await page.reload();
  await expect(shown.getByRole("article")).toHaveCount(3);
  await expect(
    shown.getByRole("button", { expanded: false }).filter({ hasText: "Yes, on Monday" }),
  ).toBeVisible();
  await expect(shown.getByText("Sending…")).toHaveCount(0);
  return { page, shown, status: () => server.mock("statusOf", { subject: "Re: Question" }) };
}

for (const [device, viewport] of [
  ["a laptop", undefined],
  ["a phone", PHONE],
]) {
  test(`a collapsed reply that one person was refused opens on ${device}, and says so ever after`, async ({
    context,
    server,
    signedIn,
  }) => {
    const { page, shown, status } = await reloadedWhileSending(
      { context, server, signedIn },
      "One more thing",
      viewport,
    );
    await server.mock("release");
    await expect.poll(status).toEqual(["sent"]);
    await expect(shown.getByText(REFUSED)).toBeInViewport();
    await expect.poll(() => server.mock("unread")).toBe(0);
    await expect(shown.getByText("bad@example.net: 550 no such user")).toBeVisible();

    await page.reload();
    const reply = shown
      .getByRole("button", { expanded: false })
      .filter({ hasText: "Yes, on Monday" });
    await expect(reply).toContainText(REFUSED);
    await reply.click();
    await expect(shown.getByText("bad@example.net: 550 no such user")).toBeVisible();
  });
}

const LONG = Array.from({ length: 200 }, (_, n) => `Line ${n}`).join("\r\n");
/** Whatever the page does once it has drawn what it shows now has begun. */
const drawn = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve)));
      }),
  );

/** How many read marks the page has begun to send since it was loaded, whether they arrived or not. */
const readMarks = (page) => page.evaluate(() => window.readMarks);
/** The page had its chance to send a read mark and didn't, and the server still counts one unread. */
async function staysUnread(page, server, marks) {
  await drawn(page);
  expect(await readMarks(page), "read marks sent too early").toBe(marks);
  expect(await server.mock("unread")).toBe(1);
}
/** Brings the outcome on the screen. Only that may send the read mark. */
async function readOnceShown(server, outcome, marks) {
  const before = await outcome.evaluate((element) => {
    const sent = window.readMarks;
    element.scrollIntoView({ block: "center" });
    return sent;
  });
  expect(before, "read marks sent before the outcome was on the screen").toBe(marks);
  await expect.poll(() => server.mock("unread")).toBe(0);
}
/** How much of an element is below the top edge of the conversation: 0 and less is out of sight. */
const pixelsShown = (locator) =>
  locator.evaluate((element) => {
    let scroller = element;
    while (getComputedStyle(scroller).overflowY !== "auto") {
      scroller = scroller.parentElement;
    }
    return element.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top;
  });
/** Scrolls until this much of an element is left below the top edge. */
const leave = (locator, pixels) =>
  locator.evaluate((element, left) => {
    let scroller = element;
    while (getComputedStyle(scroller).overflowY !== "auto") {
      scroller = scroller.parentElement;
    }
    const { bottom } = element.getBoundingClientRect();
    scroller.scrollTop += bottom - scroller.getBoundingClientRect().top - left;
  }, pixels);
/** Goes to the end of the long message, which leaves the reply, and any notice in it, far above. */
async function toTheEnd(shown) {
  const articles = shown.getByRole("article");
  // Until its frame has loaded, the message is short and everything fits on the screen.
  await expect
    .poll(async () => (await articles.last().boundingBox())?.height)
    .toBeGreaterThan(1500);
  await articles.last().evaluate((article) => article.scrollIntoView(false));
  expect(await pixelsShown(articles.nth(1)), "the reply starts out of sight").toBeLessThanOrEqual(
    0,
  );
}

test("a conversation stays unread until the notice in it has been on the screen", async ({
  context,
  server,
  signedIn,
}) => {
  const { page, shown, status } = await reloadedWhileSending(
    { context, server, signedIn },
    LONG,
    PHONE,
  );
  await toTheEnd(shown);
  const marks = await readMarks(page);
  await server.mock("release");
  await expect.poll(status).toEqual(["sent"]);
  const notice = shown.getByText(REFUSED);
  await expect(notice).toBeAttached();
  await staysUnread(page, server, marks);
  expect(await pixelsShown(notice)).toBeLessThanOrEqual(0);
  await readOnceShown(server, notice, marks);
});

test("a collapsed reply that may have been sent doesn't claim it wasn't", async ({
  context,
  server,
  signedIn,
}) => {
  const { page, shown, status } = await reloadedWhileSending(
    { context, server, signedIn },
    "One more thing",
  );
  await server.mock("pass", { seconds: 61 });
  await expect.poll(status).toEqual(["unknown"]);
  const title = "We don't know if this message was sent";
  await expect(shown.getByText(title)).toBeVisible();
  await expect.poll(() => server.mock("unread")).toBe(0);
  await page.reload();
  const reply = shown
    .getByRole("button", { expanded: false })
    .filter({ hasText: "Yes, on Monday" });
  await expect(reply).toContainText(title);
  await expect(shown.getByText(/Not (delivered|sent)/)).toHaveCount(0);
});

test("a read mark that arrives late leaves a refusal unread that came meanwhile", async ({
  context,
  server,
  signedIn,
}) => {
  const { page, shown, status } = await reloadedWhileSending(
    { context, server, signedIn },
    LONG,
    PHONE,
  );
  await toTheEnd(shown);
  const held = [];
  await page.route("**/threads", (route) =>
    route.request().method() === "PATCH" ? void held.push(route) : route.fallback(),
  );
  await server.mock("deliver", {
    slug: "main",
    id: "last@example.net",
    subject: "Re: Question",
    headers: ["In-Reply-To: <q@example.net>"],
    text: "And another",
  });
  await expect.poll(() => held.length).toBe(1);
  const marks = await readMarks(page);
  await server.mock("release");
  await expect.poll(status).toEqual(["sent"]);
  const notice = shown.getByText(REFUSED);
  await expect(notice).toBeAttached();
  expect(await pixelsShown(notice)).toBeLessThanOrEqual(0);
  const answered = page.waitForResponse((response) => response.request().method() === "PATCH");
  await held[0].continue();
  expect(await (await answered).json()).toEqual({ data: { changed: 1 } });
  await staysUnread(page, server, marks);

  await page.unroute("**/threads");
  await readOnceShown(server, notice, marks);
});

for (const [what, part] of [
  ["the end of a long notice", (reason) => [reason, 50]],
  ["the lower half of its title", (_, title, height) => [title, height / 2]],
]) {
  test(`${what} on the screen doesn't count as having seen its outcome`, async ({
    context,
    server,
    signedIn,
  }) => {
    const { page, shown, status } = await reloadedWhileSending(
      { context, server, signedIn },
      LONG,
      PHONE,
    );
    await toTheEnd(shown);
    const marks = await readMarks(page);
    await server.mock("pass", { seconds: 61 });
    await expect.poll(status).toEqual(["unknown"]);
    const title = shown.getByText("We don't know if this message was sent");
    await expect(title).toBeAttached();
    const reason = shown.getByText("bad@example.net: 550 no such user");
    const { height } = await title.boundingBox();
    const [element, pixels] = part(reason, title, height);
    await leave(element, pixels);
    expect(Math.abs((await pixelsShown(element)) - pixels)).toBeLessThan(2);
    expect(await pixelsShown(title)).toBeLessThan(height * 0.6);
    await staysUnread(page, server, marks);
    await readOnceShown(server, title, marks);
  });
}

test("mail that arrives under the editor on a phone stays unread until the editor is closed", async ({
  context,
  server,
  signedIn,
}) => {
  const page = await signedIn(context);
  await page.setViewportSize(PHONE);
  await server.mock("deliver", { slug: "main", id: "q@example.net" });
  await openInbox(page, "/main/inbox");
  await row(page, "Question").getByRole("link").click();
  const shown = conversation(page);
  await expect.poll(() => server.mock("unread")).toBe(0);
  await shown.getByRole("button", { name: "Reply", exact: true }).last().click();
  await expect(composer(page, "Reply").getByRole("textbox", { name: "Message" })).toBeFocused();
  const marks = await readMarks(page);
  await server.mock("deliver", {
    slug: "main",
    id: "more@example.net",
    subject: "Re: Question",
    headers: ["In-Reply-To: <q@example.net>"],
    text: "One more thing",
  });
  await nextLook(() => expect(page.locator("article[data-message]")).toHaveCount(2));
  await staysUnread(page, server, marks);
  const before = await page.evaluate(() => {
    const sent = window.readMarks;
    history.back();
    return sent;
  });
  expect(before, "read marks sent under the editor").toBe(marks);
  await expect(shown.getByRole("article")).toHaveCount(2);
  await expect.poll(() => server.mock("unread")).toBe(0);
});

test("a reply that was closed by hand while it was sending opens when somebody was refused", async ({
  context,
  server,
  signedIn,
}) => {
  const { shown, status } = await reloadedWhileSending(
    { context, server, signedIn },
    "One more thing",
  );
  // An open message has its text in a frame, so it is found by its place.
  const reply = shown.getByRole("article").nth(1);
  await reply.getByRole("button", { expanded: false }).click();
  await expect(shown.getByText("Sending…")).toBeVisible();
  await reply.getByRole("button", { name: "Collapse this message" }).click();
  await expect(shown.getByText("Sending…")).toHaveCount(0);
  await server.mock("release");
  await expect.poll(status).toEqual(["sent"]);
  await expect(shown.getByText("bad@example.net: 550 no such user")).toBeVisible();
  await expect.poll(() => server.mock("unread")).toBe(0);
});

test("a notice that comes while the tab is hidden counts once the tab is looked at", async ({
  context,
  server,
  signedIn,
}) => {
  const { page, shown, status } = await reloadedWhileSending(
    { context, server, signedIn },
    "One more thing",
  );
  // A hidden tab asks for nothing, so the news is the answer to what it asked right before.
  const asked = [];
  await page.route("**/threads/*", (route) => void asked.push(route));
  await expect.poll(() => asked.length).toBe(1);
  await server.mock("release");
  await expect.poll(status).toEqual(["sent"]);
  const marks = await readMarks(page);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await asked[0].continue();
  await page.unroute("**/threads/*");
  await expect(shown.getByText(REFUSED)).toBeInViewport();
  await staysUnread(page, server, marks);
  const before = await page.evaluate(() => {
    const sent = window.readMarks;
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
    return sent;
  });
  expect(before, "read marks sent while the tab was hidden").toBe(marks);
  await expect.poll(() => server.mock("unread")).toBe(0);
});
