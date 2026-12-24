// A message that doesn't go out, on the real server with a mail server that is stuck. The server's
// clock is moved on by hand. Nothing here waits for a fixed time, so how fast the host is doesn't matter.
import {
  addRecipient,
  composer,
  conversation,
  expect as withLimit,
  openInbox,
  row,
  saved,
  test as base,
} from "../inbox-helpers.js";

const expect = withLimit.configure({ timeout: 0 });
const test = base.extend({
  script: ["test/inbox/real-server.ts", { option: true }],
  /** Opens the inbox app as the operator, on this device or on another one. */
  signedIn: async ({ server }, use) => {
    await use(async (context) => {
      const cookies = (await server.mock("session")).split("; ").map((pair) => pair.split("="));
      await context.addCookies(
        cookies.map(([name, value]) => ({ name, value, url: server.origin })),
      );
      return context.newPage();
    });
  },
});
test.beforeEach(() => test.setTimeout(600_000));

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
const inbox = (page) => page.getByRole("link", { name: /^Inbox/ }).first();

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
    await device.goto(`${server.origin}/inbox/main/inbox`);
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
  await later.goto(`${server.origin}/inbox/main/inbox`);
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
      await expect(conversation(page).getByRole("article")).toHaveCount(3);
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
    await expect(page).toHaveURL(/\/inbox\/main\/t\//);
  });
}
