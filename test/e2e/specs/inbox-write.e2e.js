// Writing mail in the inbox app: drafts, answers, send states and what happens without a connection
// (docs/design/16-inbox.md, sections 6 and 11).
import {
  addRecipient,
  composer,
  conversation,
  expect,
  openInbox,
  PHONE,
  row,
  test,
} from "../inbox-helpers.js";

const outbound = async (server, subject) =>
  (await server.mock("messages", { slug: "acme" })).filter((item) => item.subject === subject);
const saved = (panel) => expect(panel.getByTestId("save-state")).toHaveText("Draft saved");

async function startMessage(page, subject, to = "ida@fjord.example") {
  await openInbox(page, "/acme/inbox");
  await page.getByRole("button", { name: "Compose" }).click();
  const panel = composer(page);
  await addRecipient(panel, "To", to);
  await panel.getByRole("textbox", { name: "Subject" }).fill(subject);
  const body = panel.getByRole("textbox", { name: "Message" });
  await body.click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("Hello Ida");
  return panel;
}

test("a new message is written, saved and sent", async ({ page, server }) => {
  const panel = await startMessage(page, "Keys");
  await saved(panel);
  expect(await outbound(server, "Keys")).toMatchObject([{ status: "draft" }]);
  await panel.getByRole("button", { name: "Bold" }).click();
  await page.keyboard.type(" Berg");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByText("Message sent")).toBeVisible();
  await expect(panel).toHaveCount(0);
  const [message, ...others] = await outbound(server, "Keys");
  expect(others).toEqual([]);
  expect(message.status).toBe("sent");
  expect(message.to).toMatchObject([{ address: "ida@fjord.example" }]);
  expect(message.html).toContain("Hello Ida<strong> Berg</strong>");
  expect(message.html).toContain("Kind regards");
  await page.getByRole("link", { name: "Sent", exact: true }).click();
  await expect(row(page, "Keys")).toContainText("To: ida");
});

test("addresses are completed from earlier mail, and a wrong one stops the send", async ({
  page,
}) => {
  await openInbox(page, "/acme/inbox");
  await page.getByRole("button", { name: "Compose" }).click();
  const panel = composer(page);
  const to = panel.getByRole("combobox", { name: "To" });
  await to.pressSequentially("nora");
  await expect(page.getByRole("option", { name: /nora@fjordhotel\.example/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Nora Lindqvist")).toBeVisible();
  await addRecipient(panel, "To", "not-an-address");
  await panel.getByRole("textbox", { name: "Subject" }).fill("Hello");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByRole("alert")).toContainText(`"not-an-address" isn't a full email`);
});

test("a reply goes below the conversation, quotes it and joins it", async ({ page, server }) => {
  await openInbox(page, "/acme/t/acme-redesign");
  const thread = conversation(page);
  await thread.getByRole("button", { name: "Reply all" }).click();
  const panel = composer(page, "Reply");
  await expect(panel).toContainText("Nora Lindqvist");
  await expect(panel).toContainText("Tomás Rivera");
  await expect(panel.getByRole("textbox", { name: "Subject" })).toHaveValue(
    "Re: New website for Fjord Hotel",
  );
  await expect(panel.getByRole("blockquote")).toContainText("Two small wishes");
  await expect(panel.getByRole("textbox", { name: "Message" })).toBeFocused();
  await page.keyboard.type("The build is ready.");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  await expect(thread.frameLocator("iframe").last().getByText("The build is ready.")).toBeVisible();
  const [sent] = await outbound(server, "Re: New website for Fjord Hotel").then((all) =>
    all.filter((item) => item.html.includes("The build is ready.")),
  );
  expect(sent).toMatchObject({ threadUuid: "acme-redesign", status: "sent" });
});

test("a forward carries the text and the files", async ({ page, server }) => {
  await openInbox(page, "/acme/t/acme-redesign");
  await conversation(page).getByRole("button", { name: "Forward" }).click();
  const panel = composer(page, "Forward");
  await expect(panel.getByText("Forwarded message")).toBeVisible();
  await addRecipient(panel, "To", "ida@fjord.example");
  await saved(panel);
  await expect(panel.getByText("signed-offer.pdf")).toBeVisible();
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  const [sent] = (await server.mock("messages", { slug: "acme" })).filter((item) =>
    item.subject.startsWith("Fwd: "),
  );
  expect(sent.files).toEqual(["signed-offer.pdf"]);
});

test("hostile text in a quote is harmless in the composer", async ({ page }) => {
  await openInbox(page, "/acme/t/acme-hostile");
  await conversation(page).getByRole("button", { name: "Reply" }).last().click();
  const body = composer(page, "Reply").getByRole("textbox", { name: "Message" });
  await expect(body).toContainText("Please see the update below.");
  expect(
    await body.evaluate((element) => ({
      active: element.querySelectorAll(
        "script, iframe, form, svg, base, meta, [onerror], [onclick]",
      ).length,
      remote: [...element.querySelectorAll("img")].filter((image) => /^https?:/.test(image.src))
        .length,
      links: [...element.querySelectorAll("a")].filter((link) => /^javascript:/i.test(link.href))
        .length,
    })),
  ).toEqual({ active: 0, remote: 0, links: 0 });
});

test("files are attached with their size and can be removed", async ({ page, server }) => {
  const panel = await startMessage(page, "Files");
  await panel.locator('input[type="file"]').setInputFiles([
    { name: "plan.txt", mimeType: "text/plain", buffer: Buffer.from("a plan") },
    { name: "wrong.txt", mimeType: "text/plain", buffer: Buffer.from("not this") },
  ]);
  await expect(panel.getByRole("button", { name: "Remove wrong.txt" })).toBeVisible();
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  await panel.getByRole("button", { name: "Remove wrong.txt" }).click();
  await expect(panel.getByText("wrong.txt")).toHaveCount(0);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect((await outbound(server, "Files"))[0].files).toEqual(["plan.txt"]);
});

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

test("a draft changed elsewhere asks which version to keep", async ({ page, server }) => {
  const panel = await startMessage(page, "Two windows");
  await saved(panel);
  const [draft] = await outbound(server, "Two windows");
  const theirs = { slug: "acme", uuid: draft.uuid, subject: "Two windows", html: "<p>Theirs</p>" };
  await server.mock("editDraft", theirs);
  await page.keyboard.type(", mine");
  const question = panel.getByRole("alert");
  await expect(question).toContainText("changed in another window");
  await expect(question).toContainText("Theirs");
  await expect(panel.getByRole("button", { name: "Send" })).toBeDisabled();
  expect((await outbound(server, "Two windows"))[0].html).toBe("<p>Theirs</p>");
  await question.getByRole("button", { name: "Use the other version" }).click();
  await expect(panel.getByRole("textbox", { name: "Message" })).toHaveText("Theirs");
  await expect(panel.getByRole("textbox", { name: "Message" })).toBeFocused();

  await server.mock("editDraft", { ...theirs, html: "<p>Theirs again</p>" });
  await panel.getByRole("textbox", { name: "Message" }).click();
  await page.keyboard.type("Mine wins ");
  await question.getByRole("button", { name: "Keep what I have here" }).click();
  await saved(panel);
  expect((await outbound(server, "Two windows"))[0].html).toContain("Mine wins");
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

test("a send whose answer is lost can be asked for again and goes out once", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Once");
  await saved(panel);
  let isLost = false;
  await page.route("**/send", async (route) => {
    if (isLost) {
      return route.continue();
    }
    isLost = true;
    await route.fetch();
    return route.abort("connectionreset");
  });
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByRole("alert")).toContainText("can't go out twice");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Once")).toMatchObject([{ status: "sent" }]);
});

test("a message the server refuses stays a draft and says why", async ({ page, server }) => {
  const panel = await startMessage(page, "Refused", "someone@gone.invalid");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByRole("alert")).toContainText("this domain can't receive mail");
  expect((await outbound(server, "Refused"))[0].status).toBe("draft");
});

test("a failed message says so and is sent again from a new draft", async ({ page, server }) => {
  await server.mock("nextSends", [{ status: "failed", detail: "The mail server is busy." }]);
  const panel = await startMessage(page, "Try twice");
  await panel.getByRole("button", { name: "Send" }).click();
  const thread = conversation(page);
  await expect(thread.getByText("This message wasn't sent")).toBeVisible();
  await expect(thread.getByText("The mail server is busy.")).toBeVisible();
  await thread.getByRole("button", { name: "Send again" }).click();
  const second = thread.getByRole("region", { name: /message|Reply/ });
  await expect(second.getByRole("textbox", { name: "Message" })).toContainText("Hello Ida");
  await second.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect((await outbound(server, "Try twice")).map((item) => item.status).toSorted()).toEqual([
    "failed",
    "sent",
  ]);
});

test("unknown and bounced messages offer another try, a partly refused one doesn't", async ({
  page,
}) => {
  await openInbox(page, "/acme/t/acme-unknown");
  await expect(page.getByText("We don't know if this message was sent")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send again anyway" })).toBeVisible();
  await page.goto("/inbox/acme/t/acme-bounced");
  await expect(page.getByText("This message didn't arrive")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send again" })).toBeVisible();
  await page.goto("/inbox/acme/t/acme-refused");
  await expect(page.getByText("One person didn't get this message")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send again" })).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use({ contextOptions: { viewport: PHONE, hasTouch: true, isMobile: true } });

  test("the composer fills the screen and follows the keyboard", async ({ page }) => {
    await openInbox(page, "/acme/t/acme-redesign");
    await page.getByRole("button", { name: "Reply", exact: true }).tap();
    const panel = composer(page, "Reply");
    await expect(panel).toBeInViewport({ ratio: 1 });
    expect((await panel.boundingBox()).height).toBe(PHONE.height);
    // What an on-screen keyboard does to the page: the visible part gets shorter.
    await page.setViewportSize({ width: PHONE.width, height: 420 });
    await expect(panel.getByRole("button", { name: "Attach files" })).toBeInViewport({ ratio: 1 });
    await expect(panel.getByRole("button", { name: "Send" })).toBeInViewport({ ratio: 1 });
    await page.goBack();
    await expect(panel).toHaveCount(0);
    await expect(conversation(page)).toBeVisible();
  });
});
