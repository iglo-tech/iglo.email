// Writing mail in the inbox app: drafts, answers, send states and what happens without a connection
// (docs/design/16-inbox.md, sections 6 and 11).
import { hostileHtml } from "../../inbox/fixtures.ts";
import {
  addRecipient,
  broken,
  composer,
  conversation,
  expect,
  hold,
  oneFile,
  openInbox,
  opens,
  outbound,
  quoted,
  PHONE,
  row,
  saved,
  startMessage,
  test,
  withMethod,
} from "../inbox-helpers.js";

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
  const suggested = page.getByRole("option", { name: /nora@fjordhotel\.example/ });
  const takes = [
    () => page.keyboard.press("Enter"),
    () => page.keyboard.press("Tab"),
    () => page.keyboard.press(","),
    () => panel.getByRole("heading", { name: "New message" }).click(),
  ];
  for (const take of takes) {
    // Also the start of a known address, which is therefore suggested.
    await to.pressSequentially("nora@fjordhotel.ex");
    await expect(suggested).toBeVisible();
    await expect(to).toHaveAttribute("aria-expanded", "true");
    await take();
    await expect(chip).toHaveAccessibleName("Remove nora@fjordhotel.ex");
    await chip.click();
  }
  // Going to the suggestion with the arrows is choosing it.
  await to.pressSequentially("nora@fjordhotel.ex");
  await expect(suggested).toBeVisible();
  // Those for the text before the last letter show too, but can't be chosen.
  await expect(to).toHaveAttribute("aria-expanded", "true");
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
  await saved(panel);
  await from(/billing@acme\.example/);
  await expect(signature).toHaveText("Acme Billing");
  await saved(panel);
  await page.getByRole("link", { name: /^billing@acme\.example/ }).click();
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
  await expect(quoted(panel).getByRole("blockquote")).toContainText("Two small wishes");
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
    const panel = composer(page, "Reply");
    await expectClean(page, quoted(panel));
    await expect(quoted(panel)).toContainText("Not a signature of yours");
    await expect(panel.locator("[data-signature]")).toHaveCount(1);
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

test("a file that can't be removed stops the send and isn't shown as attached", async ({
  page,
  server,
}) => {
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
  await expect(panel.getByRole("alert")).toContainText("We don't know yet if plan.txt was removed");
  await expect(panel.getByRole("alert")).toBeInViewport({ ratio: 1 });
  await expect(panel.getByText("Removing…")).toBeVisible();
  expect(await outbound(server, "Stuck plan")).toMatchObject([
    { status: "draft", files: ["plan.txt"] },
  ]);
});

test("a send waits for a file on its way, and stops when it fails", async ({ page, server }) => {
  const panel = await startMessage(page, "With the plan");
  await saved(panel);
  const failing = await hold(page, "**/attachments/*", withMethod("PUT"), broken);
  await panel.locator('input[type="file"]').setInputFiles(oneFile);
  await failing.isAsked;
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByTestId("save-state")).toHaveText("Sending…");
  failing.release();
  await expect(panel.getByRole("alert")).toContainText("plan.txt isn't attached");
  await expect(panel.getByTestId("save-state")).toHaveText("Not sent");
  expect(await outbound(server, "With the plan")).toMatchObject([{ status: "draft" }]);
  await panel.getByRole("button", { name: "Remove plan.txt" }).click();
  await page.unroute("**/attachments/*");
  const upload = await hold(page, "**/attachments/*", withMethod("PUT"));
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
  await expect(page.getByText("they may already have it")).toBeVisible();
  await expect(page.getByText("old-priya@example.com: No such mailbox.")).toBeVisible();
  await page.goto("/_/inbox/acme/t/acme-bounced");
  await expect(page.getByText("This message didn't reach everyone")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send again" })).toBeVisible();
  await page.goto("/_/inbox/acme/t/acme-refused");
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
    await expect(notice).toContainText("changed somewhere else");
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

for (const size of [
  { width: 1400, height: 900 },
  { width: 1366, height: 650 },
]) {
  test.describe(`on a ${size.width}x${size.height} screen`, () => {
    test.use({ viewport: size });

    test("a reply opens with its text box and Send in view, and Send stays", async ({ page }) => {
      const panel = await opens["a reply"](page);
      const body = panel.getByRole("textbox", { name: "Message" });
      const send = panel.getByRole("button", { name: "Send" });
      const tools = panel.getByRole("toolbar", { name: "Formatting" });
      await expect(body).toBeFocused();
      await expect(body.locator("> p").first()).toBeInViewport({ ratio: 0.99 });
      const isClear = async () => {
        const [text, bar] = [await body.boundingBox(), await tools.boundingBox()];
        return bar.y - text.y;
      };
      await expect.poll(isClear).toBeGreaterThanOrEqual(150);
      for (const control of [send, tools]) {
        await expect(control).toBeInViewport({ ratio: 0.99 });
      }
      for (let line = 0; line < 30; line++) {
        await page.keyboard.press("Enter");
      }
      await page.keyboard.type("The end");
      await expect(body.getByText("The end")).toBeInViewport({ ratio: 0.99 });
      const end = await body.getByText("The end").boundingBox();
      expect(end.y + end.height).toBeLessThanOrEqual((await tools.boundingBox()).y + 1);
      for (const control of [send, tools]) {
        await expect(control).toBeInViewport({ ratio: 0.99 });
      }
    });
  });
}

test("Escape closes the composer from everywhere in it and keeps the draft", async ({
  page,
  server,
}) => {
  const panel = await startMessage(page, "Escaped");
  const places = {
    text: panel.getByRole("textbox", { name: "Message" }),
    toolbar: panel.getByRole("button", { name: "Bold" }),
    subject: panel.getByRole("textbox", { name: "Subject" }),
  };
  for (const [name, place] of Object.entries(places)) {
    await place.focus();
    await page.keyboard.press("Escape");
    await expect(panel, name).toHaveCount(0);
    await expect.poll(async () => (await outbound(server, "Escaped")).length).toBe(1);
    await page.getByRole("link", { name: "Drafts" }).click();
    await row(page, "Escaped").getByRole("link").click();
    await expect(places.text).toContainText("Hello Ida");
  }
  // A list of suggestions takes the first Escape for itself.
  const to = panel.getByRole("combobox", { name: "To", exact: true });
  await to.pressSequentially("nora");
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(panel).toBeVisible();
});

test("a second reply to the same message opens the one begun before", async ({ page, server }) => {
  const panel = await opens["a reply"](page);
  await page.keyboard.type("Begun before");
  await saved(panel);
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await expect(panel).toHaveCount(0);
  const drafts = async () =>
    (await server.mock("messages", { slug: "acme" })).filter(
      (item) => item.status === "draft" && item.threadUuid === "acme-redesign",
    );
  const again = async () => {
    await conversation(page).getByRole("button", { name: "Reply", exact: true }).last().click();
    await expect(page.getByText("You already started this reply")).toBeVisible();
    await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Begun before");
    expect(await drafts()).toHaveLength(1);
  };
  // A window that has never seen the draft asks the server.
  await page.reload();
  await expect(conversation(page).getByText("Continue writing")).toBeVisible();
  await again();
  // An unused reply is no reason to stay: another one takes its place.
  await panel.getByRole("button", { name: "Delete draft" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete draft" }).click();
  await expect(panel).toHaveCount(0);
  await conversation(page).getByRole("button", { name: "Reply", exact: true }).last().click();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("textbox", { name: "Message" })).not.toContainText("Begun before");
});

test("a reply that is only on this device is found again too", async ({ page, context }) => {
  const panel = await opens["a reply"](page);
  await context.setOffline(true);
  await page.keyboard.type("Written offline");
  await expect(panel.getByTestId("save-state")).toHaveText("Offline. Kept on this device");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await conversation(page).getByRole("button", { name: "Reply", exact: true }).last().click();
  await expect(panel.getByRole("textbox", { name: "Message" })).toContainText("Written offline");
});

test("Compose and Reply pressed too early wait for the mailboxes", async ({ page }) => {
  let mailboxes = await hold(page, "**/acme/mailboxes");
  await openInbox(page, "/acme/inbox");
  await mailboxes.isAsked;
  await page.getByRole("button", { name: "Compose" }).click();
  await expect(composer(page)).toHaveCount(0);
  mailboxes.release();
  await expect(composer(page)).toBeVisible();
  await expect(page.getByText("Add a mailbox first")).toHaveCount(0);

  await page.unroute("**/acme/mailboxes");
  mailboxes = await hold(page, "**/acme/mailboxes");
  await openInbox(page, "/acme/t/acme-redesign");
  await conversation(page).getByRole("button", { name: "Reply", exact: true }).last().click();
  mailboxes.release();
  await expect(composer(page, "Reply").getByRole("textbox", { name: "Message" })).toBeFocused();
});

test("a sent message shows every problem its recipients had", async ({ page, server }) => {
  const lines = ["ida@fjord.example: mailbox full", "tom@example.com: reported it as spam"];
  await server.mock("nextSends", [{ status: "sent", detail: lines.join("\n") }]);
  const panel = await startMessage(page, "Two problems");
  await panel.getByRole("button", { name: "Send" }).click();
  await page.getByRole("button", { name: "View" }).click();
  await expect(conversation(page).getByText("There was a problem with a recipient")).toBeVisible();
  const detail = conversation(page).getByText(lines[0]);
  expect(await detail.evaluate((element) => element.innerText)).toBe(lines.join("\n"));
  await expect(page.getByRole("button", { name: "Send again" })).toHaveCount(0);
});

test("closing the composer gives the keyboard back", async ({ page }) => {
  await openInbox(page, "/acme/inbox");
  await expect(row(page, "Issue 48")).toBeVisible();
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await page.keyboard.press("c");
  await expect(composer(page)).toBeVisible();
  await expect(composer(page).getByRole("combobox", { name: "To" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(composer(page)).toHaveCount(0);
  await expect(row(page, "Issue 48").getByRole("link")).toBeFocused();

  const compose = page.getByRole("button", { name: "Compose" });
  await compose.click();
  await composer(page).getByRole("button", { name: "Close and keep the draft" }).click();
  await expect(composer(page)).toHaveCount(0);
  await expect(compose).toBeFocused();
});

test("a reply that is sent or closed leaves the keyboard at the answers", async ({ page }) => {
  const answers = conversation(page).getByRole("group", { name: "Answer" });
  const panel = await opens["a reply"](page);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(answers.last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(answers.last().getByRole("button", { name: "Reply", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("textbox", { name: "Message" })).toBeFocused();
  await page.keyboard.type("See you there");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByText("Message sent")).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect(answers.last()).toBeFocused();
});

test("a message refused for its only recipient gives the reason once", async ({ page, server }) => {
  const reason = "550 no such user";
  await server.mock("nextSends", [
    {
      status: "failed",
      detail: `The mail server refused the message: ${reason}`,
      refused: [{ address: "ida@fjord.example", reason }],
    },
  ]);
  const panel = await startMessage(page, "Refused");
  await panel.getByRole("button", { name: "Send" }).click();
  const notice = conversation(page).getByText(`ida@fjord.example: ${reason}`);
  await expect(conversation(page).getByText("This message wasn't sent")).toBeVisible();
  await expect(notice).toHaveText(`ida@fjord.example: ${reason}`);
  await expect(conversation(page).getByText("refused the message")).toHaveCount(0);
});
