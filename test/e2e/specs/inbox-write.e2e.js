// Writing mail in the inbox app: drafts, answers, send states and what happens without a connection
// (docs/design/16-inbox.md, sections 6 and 11).
import { hostileHtml } from "../../inbox/fixtures.ts";
import {
  addRecipient,
  composer,
  conversation,
  expect,
  hold,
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
  expect(message.html.indexOf("Hello Ida")).toBeLessThan(message.html.indexOf("Kind regards"));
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

test("a suggestion for earlier text is never taken", async ({ page }) => {
  await openInbox(page, "/acme/inbox");
  await page.getByRole("button", { name: "Compose" }).click();
  const panel = composer(page);
  const to = panel.getByRole("combobox", { name: "To" });
  await to.pressSequentially("nora");
  await expect(page.getByRole("option", { name: /nora@fjordhotel\.example/ })).toBeVisible();
  const search = await hold(page, "**/contacts?*");
  await to.fill("aisha");
  await page.keyboard.press("Enter");
  await expect(to).toHaveValue("aisha");
  await expect(panel.getByRole("button", { name: /^Remove / })).toHaveCount(0);
  search.release();
  await expect(page.getByRole("option", { name: /Aisha Bello/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("button", { name: /^Remove / })).toHaveAccessibleName(
    "Remove Aisha Bello",
  );
});

test("a full address is taken as typed, whatever is suggested", async ({ page }) => {
  await openInbox(page, "/acme/inbox");
  await page.getByRole("button", { name: "Compose" }).click();
  const panel = composer(page);
  const to = panel.getByRole("combobox", { name: "To" });
  const chip = panel.getByRole("button", { name: /^Remove / });
  const takes = [
    () => page.keyboard.press("Enter"),
    () => page.keyboard.press("Tab"),
    () => page.keyboard.press(","),
    () => panel.getByRole("heading", { name: "New message" }).click(),
  ];
  for (const take of takes) {
    // Also the start of a known address, which is therefore suggested.
    await to.pressSequentially("nora@fjordhotel.ex");
    await expect(page.getByRole("option", { name: /nora@fjordhotel\.example/ })).toBeVisible();
    await take();
    await expect(chip).toHaveAccessibleName("Remove nora@fjordhotel.ex");
    await chip.click();
  }
  // Going to the suggestion with the arrows is choosing it.
  await to.pressSequentially("nora@fjordhotel.ex");
  await expect(page.getByRole("option", { name: /nora@fjordhotel\.example/ })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(chip).toHaveAccessibleName("Remove Nora Lindqvist");
});

for (const [name, press] of [
  ["Ctrl+Enter", (page) => page.keyboard.press("Control+Enter")],
  // A browser that doesn't move the focus to a clicked button, as Safari.
  ["Send", (page) => page.getByRole("button", { name: "Send" }).dispatchEvent("click")],
]) {
  test(`${name} takes recipients that are typed but not confirmed`, async ({ page, server }) => {
    const panel = await startMessage(page, "Everyone");
    await panel.getByRole("button", { name: "Cc, Bcc" }).click();
    await panel.getByRole("combobox", { name: "Cc", exact: true }).fill("nobody");
    await press(page);
    await expect(panel.getByRole("alert")).toContainText(`"nobody" isn't a full email address`);
    await expect(panel.getByRole("combobox", { name: "Cc", exact: true })).toBeFocused();
    expect(await outbound(server, "Everyone")).not.toMatchObject([{ status: "sent" }]);
    await panel.getByRole("button", { name: "Remove nobody" }).click();
    await panel.getByRole("combobox", { name: "Bcc" }).fill("cleo@example.com");
    await panel.getByRole("combobox", { name: "To", exact: true }).fill("ben@example.com");
    await press(page);
    await expect(page.getByText("Message sent")).toBeVisible();
    const [sent] = await outbound(server, "Everyone");
    expect(sent.to.map((person) => person.address)).toEqual([
      "ida@fjord.example",
      "ben@example.com",
    ]);
    expect(sent.bcc.map((person) => person.address)).toEqual(["cleo@example.com"]);
  });
}

/** Where the message has room: beside the signature, below it, and at the panel's lower end. */
async function blankSpots(panel) {
  const body = await panel.getByRole("textbox", { name: "Message" }).boundingBox();
  const signature = await panel.locator("[data-signature]").first().boundingBox();
  const right = body.x + body.width - 30;
  return [
    [body.x + body.width / 2, signature.y + 10],
    [right, signature.y + signature.height - 8],
    [body.x + 30, signature.y + signature.height + 12],
  ];
}

const opens = {
  "a new message": async (page) => {
    await openInbox(page, "/acme/inbox");
    await page.getByRole("button", { name: "Compose" }).click();
    return composer(page);
  },
  "a reply": async (page) => {
    await openInbox(page, "/acme/t/acme-redesign");
    await conversation(page).getByRole("button", { name: "Reply", exact: true }).last().click();
    return composer(page, "Reply");
  },
  "a forward": async (page) => {
    await openInbox(page, "/acme/t/acme-redesign");
    await conversation(page).getByRole("button", { name: "Forward" }).click();
    return composer(page, "Forward");
  },
};

for (const isTouch of [false, true]) {
  test.describe(isTouch ? "by touch" : "by mouse", () => {
    test.use({
      contextOptions: isTouch ? { viewport: PHONE, hasTouch: true, isMobile: true } : {},
    });
    for (const [what, open] of Object.entries(opens)) {
      test(`the empty part of ${what} is above the signature`, async ({ page }) => {
        const panel = await open(page);
        const body = panel.getByRole("textbox", { name: "Message" });
        const signature = panel.locator("[data-signature]");
        const original = await signature.textContent();
        await signature.scrollIntoViewIfNeeded();
        for (const spot of [0, 1, 2]) {
          const [x, y] = (await blankSpots(panel))[spot];
          await (isTouch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
          await page.keyboard.type(`word${spot}`);
        }
        await expect(signature).toHaveText(original);
        await expect(body.locator("> p").first()).toHaveText("word0word1word2");
      });
    }
  });
}

test("the lowest part of the panel is part of the message", async ({ page }) => {
  const panel = await opens["a new message"](page);
  const toolbar = await panel.getByRole("toolbar", { name: "Formatting" }).boundingBox();
  await page.mouse.click(toolbar.x + 200, toolbar.y - 25);
  await page.keyboard.type("Down here");
  await expect(panel.getByRole("textbox", { name: "Message" }).locator("> p").first()).toHaveText(
    "Down here",
  );
});

test("another sender's signature replaces an untouched one only", async ({ page }) => {
  const panel = await startMessage(page, "Who writes");
  const body = panel.getByRole("textbox", { name: "Message" });
  const signature = panel.locator("[data-signature]");
  const from = async (name) => {
    await panel.getByRole("combobox", { name: "From" }).click();
    await page.getByRole("option", { name }).click();
  };
  await from(/billing@acme\.example/);
  await expect(signature).toHaveText("Acme Billing");
  await saved(panel);
  await page.getByRole("link", { name: "billing@acme.example" }).click();
  await page.getByRole("link", { name: "Drafts" }).click();
  await row(page, "Who writes").getByRole("link").click();
  await expect(body.locator("> p").first()).toHaveText("Hello Ida");

  // On the words themselves, a click edits them.
  const text = await signature.locator("p").boundingBox();
  await page.mouse.click(text.x + 20, text.y + text.height / 2);
  await page.keyboard.press("End");
  await page.keyboard.type(", back on Monday");
  await from(/hello@acme\.example/);
  await expect(page.getByText("Check your signature")).toBeVisible();
  await expect(signature).toHaveText("Acme Billing, back on Monday");
  await expect(body.locator("> p").first()).toHaveText("Hello Ida");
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

// The mock server cleans nothing, and the editor alone would keep the sanitizer's line.
const expectClean = async (page, body) => {
  await expect(body).toContainText("Please see the update below.");
  await expect(body).not.toContainText("Only a sanitizer drops this line");
  expect(await page.title()).not.toBe("owned");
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
};

test.describe("hostile HTML in the composer", () => {
  // The browser also reports what the sanitizer's own inert document would not run.
  test.use({ violations: "expected" });

  test("a quote is cleaned, and nothing in it passes for the writer's signature", async ({
    page,
  }) => {
    await openInbox(page, "/acme/t/acme-hostile");
    await conversation(page).getByRole("button", { name: "Reply" }).last().click();
    const body = composer(page, "Reply").getByRole("textbox", { name: "Message" });
    await expectClean(page, body);
    await expect(body).toContainText("Not a signature of yours");
    await expect(body.locator("[data-signature]")).toHaveCount(1);
  });

  test("a draft is cleaned", async ({ page, server }) => {
    const uuid = "5eed0000-0000-4000-8000-000000000001";
    await server.mock("editDraft", { slug: "acme", uuid, subject: "Draft", html: hostileHtml });
    await openInbox(page, `/acme/drafts?compose=acme/${uuid}`);
    await expectClean(page, page.getByRole("textbox", { name: "Message" }));
  });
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

const withMethod = (method) => (request) => request.method() === method;
const broken = (route) =>
  route.fulfill({ status: 500, json: { message: "The server had a problem", code: "" } });
const oneFile = [{ name: "plan.txt", mimeType: "text/plain", buffer: Buffer.from("a plan") }];

test("a send waits until a file is really removed", async ({ page, server }) => {
  const panel = await startMessage(page, "Without the plan");
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  await saved(panel);
  const removal = await hold(page, "**/attachments/*", withMethod("DELETE"));
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await removal.isAsked;
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByTestId("save-state")).toHaveText("Sending…");
  expect(await outbound(server, "Without the plan")).toMatchObject([{ status: "draft" }]);
  removal.release();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Without the plan")).toMatchObject([{ status: "sent", files: [] }]);
});

test("a file that can't be removed stops the send and is shown again", async ({ page, server }) => {
  const panel = await startMessage(page, "Stuck plan");
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  await saved(panel);
  const removal = await hold(page, "**/attachments/*", withMethod("DELETE"), broken);
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await removal.isAsked;
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByTestId("save-state")).toHaveText("Sending…");
  removal.release();
  await expect(panel.getByRole("alert")).toContainText("plan.txt wasn't removed");
  await expect(panel.getByRole("alert")).toBeInViewport({ ratio: 1 });
  await expect(panel.getByRole("button", { name: "Remove plan.txt" })).toBeVisible();
  expect(await outbound(server, "Stuck plan")).toMatchObject([
    { status: "draft", files: ["plan.txt"] },
  ]);
});

test("a send waits for a file on its way, and stops when it fails", async ({ page, server }) => {
  const panel = await startMessage(page, "With the plan");
  await saved(panel);
  const failing = await hold(page, "**/attachments", withMethod("POST"), broken);
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await failing.isAsked;
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByTestId("save-state")).toHaveText("Sending…");
  failing.release();
  await expect(panel.getByText("Not sent: a file wasn't attached")).toBeVisible();
  expect(await outbound(server, "With the plan")).toMatchObject([{ status: "draft" }]);
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await page.unroute("**/attachments");
  const upload = await hold(page, "**/attachments", withMethod("POST"));
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await upload.isAsked;
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByTestId("save-state")).toHaveText("Sending…");
  expect(await outbound(server, "With the plan")).toMatchObject([{ status: "draft" }]);
  upload.release();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "With the plan")).toMatchObject([
    { status: "sent", files: ["plan.txt"] },
  ]);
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
  await expect(question).toContainText("changed in another window");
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
  await question.getByRole("button", { name: "Keep what I have here" }).click();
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
  await expect(question).toContainText("changed in another window");
  await expect(question).toContainText("Confidential");
  expect(await outbound(server, "Private")).toMatchObject([{ status: "draft" }]);
  await question.getByRole("button", { name: "Keep what I have here" }).click();
  await expect(question).toHaveCount(0);
  await saved(panel);

  await server.mock("attach", { slug: "acme", uuid, filename: "salaries.txt" });
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(question).toContainText("Files: salaries.txt");
  expect(await outbound(server, "Plans")).toMatchObject([{ status: "draft" }]);
  await question.getByRole("button", { name: "Keep what I have here" }).click();
  await expect(question).toHaveCount(0);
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
  expect(asked.slice(2)).toEqual(["POST 409", "POST 200"]);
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
  await expect(panel.getByRole("alert")).toContainText("changed in another window");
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
  await expect(question).toContainText("changed in another window");
  await expect(question).toContainText("Finished on the desktop");
  expect(await outbound(server, "Rough note")).toMatchObject([{ status: "draft", html }]);
  await composer(again).getByRole("button", { name: "Send" }).click();
  await expect(question).toBeInViewport({ ratio: 1 });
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
  await expect(panel.getByRole("alert")).toContainText("changed in another window");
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
  const upload = await hold(page, "**/attachments", withMethod("POST"));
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

test("deleting after a send without an answer doesn't claim the message is gone", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Too late to delete");
  await saved(panel);
  await page.route("**/send", async (route) => {
    await route.fetch();
    return route.abort("connectionreset");
  });
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByRole("alert")).toContainText("can't go out twice");
  await panel.getByRole("button", { name: "Delete draft" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete draft" }).click();
  await expect(page.getByText("This was no longer a draft")).toBeVisible();
  await expect(page.getByText("Look in Sent to be sure")).toBeVisible();
  await expect(page.getByText("Draft deleted")).toHaveCount(0);
  expect(await outbound(server, "Too late to delete")).toMatchObject([{ status: "sent" }]);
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

test("a message being sent is asked for once and can't be changed", async ({ page, server }) => {
  const panel = await startMessage(page, "Only once");
  await saved(panel);
  let requests = 0;
  page.on("request", (request) => {
    requests += request.url().endsWith("/send") ? 1 : 0;
  });
  const sending = await hold(page, "**/send");
  const body = panel.getByRole("textbox", { name: "Message" });
  await page.keyboard.press("Control+Enter");
  await page.keyboard.press("Control+Enter");
  await expect(body).toHaveAttribute("contenteditable", "false");
  await page.keyboard.type(" too late");
  // The panel hears the shortcut also when its editor has lost the focus.
  await panel.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true });
  sending.release();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(requests).toBe(1);
  expect((await outbound(server, "Only once"))[0].html).not.toContain("too late");
});

test("a full device doesn't stop saving and sending, and is said", async ({ page, server }) => {
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });
  const panel = await startMessage(page, "No room");
  await expect(panel.getByText("This device has no room left")).toBeVisible();
  await saved(panel);
  expect((await outbound(server, "No room"))[0].html).toContain("Hello Ida");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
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
        `${key.slice(0, key.lastIndexOf("/"))}/${uuid}`,
        JSON.stringify({ ...draft, fields }),
      );
    }
    window.dispatchEvent(new Event("online"));
  });
  await expect.poll(async () => (await outbound(server, "Left behind")).length).toBe(2);
  expect(await outbound(server, "Still writing")).toEqual([]);
  await page.close();
  // The closed window's hold ends a moment after it.
  await expect
    .poll(async () => {
      await second.evaluate(() => window.dispatchEvent(new Event("online")));
      return (await outbound(server, "Still writing")).length;
    })
    .toBe(1);
});

test("a deleted forward is kept as a new one with the original's files", async ({
  page,
  server,
}) => {
  const panel = await opens["a forward"](page);
  await addRecipient(panel, "To", "ida@fjord.example");
  await saved(panel);
  const { uuid } = (await server.mock("messages", { slug: "acme", status: "draft" })).find((item) =>
    item.subject.startsWith("Fwd: "),
  );
  await server.mock("deleteDraft", { slug: "acme", uuid });
  await panel.getByRole("textbox", { name: "Subject" }).fill("Fwd: once more");
  await panel.getByRole("button", { name: "Keep as a new draft" }).click();
  await expect(panel.getByText("signed-offer.pdf")).toBeVisible();
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Fwd: once more")).toMatchObject([
    { status: "sent", files: ["signed-offer.pdf"] },
  ]);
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
  await expect(notice).toContainText("files you haven't seen");
  await expect(notice).toContainText("signed-offer.pdf");
  await expect(notice).toBeInViewport({ ratio: 1 });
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
  await expect(panel.getByRole("alert")).toContainText("files you haven't seen");
  expect(await outbound(server, "")).toMatchObject([{ status: "draft" }]);
});

test("a file removed from a deleted forward doesn't come back", async ({ page, server }) => {
  const panel = await opens["a forward"](page);
  await addRecipient(panel, "To", "ida@fjord.example");
  await panel.getByRole("textbox", { name: "Subject" }).fill("Fwd: without it");
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  await panel.getByRole("button", { name: "Remove signed-offer.pdf" }).click();
  await saved(panel);
  await expect
    .poll(async () => (await outbound(server, "Fwd: without it"))[0].files)
    .toEqual(["plan.txt"]);
  const { uuid } = (await outbound(server, "Fwd: without it"))[0];
  await server.mock("deleteDraft", { slug: "acme", uuid });
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByRole("alert")).toContainText("already sent or deleted");

  const creation = await hold(page, "**/drafts", withMethod("POST"));
  await panel.getByRole("button", { name: "Keep as a new draft" }).click();
  await creation.isAsked;
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByTestId("save-state")).toHaveText("Sending…");
  creation.release();
  await expect(panel.getByRole("alert")).toContainText("files are missing");
  await expect(panel.getByRole("alert")).toContainText("plan.txt");
  await expect(panel.getByText("signed-offer.pdf")).toHaveCount(0);
  expect(await outbound(server, "Fwd: without it")).toMatchObject([{ status: "draft" }]);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await outbound(server, "Fwd: without it")).toMatchObject([{ status: "sent", files: [] }]);
});

test("a paste keeps the recipient typed before it", async ({ page, context, server }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const panel = await startMessage(page, "Pasted");
  const field = panel.getByRole("combobox", { name: "To", exact: true });
  await page.evaluate(() => navigator.clipboard.writeText("legal@example.com"));
  await field.click();
  await page.keyboard.type('"Doe, Jane" <jane@example.com>, ');
  await page.keyboard.press("Control+v");
  await page.keyboard.type("tom@example.com");
  await page.keyboard.press("Control+v");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  const [{ to }] = await outbound(server, "Pasted");
  expect(to.map((person) => person.address)).toEqual([
    "ida@fjord.example",
    "jane@example.com",
    "legal@example.com",
    "tom@example.com",
  ]);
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

test("a reply goes to the address the sender asked for", async ({ page }) => {
  await openInbox(page, "/acme/t/acme-newsletter");
  await conversation(page).getByRole("button", { name: "Reply", exact: true }).last().click();
  await expect(
    composer(page, "Reply").getByRole("button", { name: /editors@paper\.example\.com/ }),
  ).toBeVisible();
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

  test("a send that is blocked shows why, also from the end of a long message", async ({
    page,
    server,
  }) => {
    const panel = await startMessage(page, "Long", "someone@gone.invalid");
    for (let line = 0; line < 40; line++) {
      await page.keyboard.press("Enter");
    }
    await page.keyboard.type("The end");
    await saved(panel);
    const send = panel.getByRole("button", { name: "Send" });
    const notice = panel.getByRole("alert");
    const about = panel.getByRole("group", { name: "What needs your attention" });
    const body = panel.getByRole("textbox", { name: "Message" });

    await send.tap();
    await expect(notice).toContainText("this domain can't receive mail");
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(about).toBeFocused();
    await expect(panel.getByTestId("save-state")).toHaveText("Not sent");

    const [{ uuid }] = await outbound(server, "Long");
    await server.mock("editDraft", { slug: "acme", uuid, subject: "Long", html: "<p>Theirs</p>" });
    const toTheEnd = async () => {
      await body.focus();
      await page.keyboard.press("Control+End");
      await expect(notice).not.toBeInViewport();
    };
    await toTheEnd();
    await send.tap();
    await expect(notice).toContainText("changed in another window");
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(about).toBeFocused();
    await expect(panel.getByTestId("save-state")).toHaveText("Not sent");
    await toTheEnd();
    await send.tap();
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(about).toBeFocused();
  });

  test("the composer fills the screen and follows the keyboard", async ({ page }) => {
    await openInbox(page, "/acme/t/acme-redesign");
    await page.getByRole("button", { name: "Reply", exact: true }).tap();
    const panel = composer(page, "Reply");
    await expect(panel).toBeInViewport({ ratio: 1 });
    expect((await panel.boundingBox()).height).toBe(PHONE.height);
    const tools = await panel.getByRole("toolbar", { name: "Formatting" }).boundingBox();
    expect(tools.width).toBeGreaterThan(PHONE.width * 0.75);
    // What an on-screen keyboard does to the page: the visible part gets shorter.
    await page.setViewportSize({ width: PHONE.width, height: 420 });
    await expect(panel.getByRole("button", { name: "Attach files" })).toBeInViewport({ ratio: 1 });
    await expect(panel.getByRole("button", { name: "Send" })).toBeInViewport({ ratio: 1 });
    await page.goBack();
    await expect(panel).toHaveCount(0);
    await expect(conversation(page)).toBeVisible();
  });
});

test.describe("on an Android phone", () => {
  test.use({
    contextOptions: {
      viewport: PHONE,
      hasTouch: true,
      isMobile: true,
      userAgent:
        "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    },
  });

  // The editor focuses in another way there, and any error on the page fails the test.
  test("a reply opens with the caret above the signature", async ({ page }) => {
    await openInbox(page, "/acme/t/acme-redesign");
    await page.getByRole("button", { name: "Reply", exact: true }).tap();
    const body = composer(page, "Reply").getByRole("textbox", { name: "Message" });
    await expect(body).toBeFocused();
    await page.keyboard.type("Fine by me");
    await expect(body.locator("> p").first()).toHaveText("Fine by me");
  });
});
