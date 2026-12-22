// The quoted original in the composer: shown and sent as it is, never edited
// (docs/design/16-inbox.md, section 11).
import {
  addRecipient,
  composer,
  conversation,
  expect,
  openInbox,
  PHONE,
  quoted,
  row,
  saved,
  test,
} from "../inbox-helpers.js";

const table =
  '<table><tbody><tr><th colspan="2">Rooms</th></tr><tr><td>Single</td><td>120</td></tr></tbody></table>';
const original = `<p>Our prices:</p>${table}<ol start="3"><li>Breakfast is <b>included</b></li></ol>`;

/** A conversation whose only message has a table, opened with a reply or a forward to it. */
async function answer(page, server, how = "Reply", html = original) {
  const { thread } = await server.mock("deliver", {
    slug: "acme",
    from: { name: "Ida Berg", address: "ida@fjord.example" },
    subject: "Prices",
    text: "Our prices",
    html: `${html}<img src="https://track.example.com/open.gif" alt="">`,
  });
  await openInbox(page, `/acme/t/${thread}`);
  await conversation(page).getByRole("button", { name: how, exact: true }).last().click();
  const panel = composer(page, how);
  await expect(editBox(panel)).toBeVisible();
  if (how === "Reply") {
    await expect(editBox(panel)).toBeFocused();
  }
  return panel;
}

const written = async (server, words) =>
  (await server.mock("messages", { slug: "acme" })).filter((item) => item.html.includes(words));
const editBox = (panel) => panel.getByRole("textbox", { name: "Message" });
const quoteIn = (html) => html.slice(html.indexOf('<div data-quote="">'));

async function reopen(page, subject) {
  await page.getByRole("link", { name: "Drafts" }).click();
  await row(page, subject).getByRole("link").click();
}

async function expectQuote(panel) {
  await expect(quoted(panel).getByRole("table")).toBeVisible();
  await expect(quoted(panel).getByRole("cell")).toHaveText(["Single", "120"]);
  await expect(quoted(panel).getByRole("columnheader")).toHaveAttribute("colspan", "2");
  await expect(editBox(panel)).not.toContainText("Single");
  await expect(editBox(panel)).not.toContainText("wrote:");
}

for (const how of ["Reply", "Forward"]) {
  test(`${how}: the original is shown and sent with its tables`, async ({ page, server }) => {
    const remote = [];
    page.on("request", (request) => {
      // The message above has a frame of its own, with its own rules about images.
      if (request.frame() === page.mainFrame() && !request.url().startsWith(server.origin)) {
        remote.push(request.url());
      }
    });
    const panel = await answer(page, server, how);
    await expectQuote(panel);
    if (how === "Forward") {
      await addRecipient(panel, "To", "tom@example.com");
      await editBox(panel).focus();
    }
    await page.keyboard.type("Thank you");
    await saved(panel);
    const [draft] = await written(server, "Thank you");
    expect(quoteIn(draft.html)).toContain(original);
    const shown = await quoted(panel)
      .locator(".quoted-text")
      .evaluate((element) => element.innerHTML);
    expect(quoteIn(draft.html)).toBe(shown);

    await page.reload();
    await expectQuote(panel);
    await editBox(panel).locator("> p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(" again");
    await panel.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText("Message sent")).toBeVisible();
    const [sent] = await written(server, "Thank you again");
    expect(sent.status).toBe("sent");
    expect(quoteIn(sent.html)).toBe(shown);
    expect(remote).toEqual([]);
  });
}

test("a quote is removed on request only, and can be put back", async ({ page, server }) => {
  const panel = await answer(page, server);
  await page.keyboard.type("Short answer");
  await panel.getByRole("button", { name: "Remove quoted text" }).click();
  await expect(quoted(panel)).toHaveCount(0);
  await page.getByText("The quoted text is removed").waitFor();
  await editBox(panel).locator("> p").first().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" here");
  await expect.poll(() => written(server, "Short answer here")).toHaveLength(1);
  const [short] = await written(server, "Short answer here");
  expect(short.html).not.toContain("Our prices");

  await panel.getByRole("button", { name: "Put it back" }).click();
  await expectQuote(panel);
  await panel.getByRole("button", { name: "Remove quoted text" }).click();
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  const [sent] = await written(server, "Short answer here");
  expect(sent).toMatchObject({ status: "sent" });
  expect(sent.html).not.toContain("Our prices");
});

test("a quote is kept without a connection and comes back with the draft", async ({
  page,
  context,
  server,
}) => {
  const panel = await answer(page, server);
  await context.setOffline(true);
  await page.keyboard.type("From the train");
  await expect(panel.getByTestId("save-state")).toHaveText("Offline. Kept on this device");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await conversation(page).getByRole("button", { name: "Reply", exact: true }).last().click();
  await expect(editBox(panel)).toContainText("From the train");
  await expectQuote(panel);
  await context.setOffline(false);
  await page.keyboard.type("Now ");
  await saved(panel);
  const [draft] = await written(server, "From the train");
  expect(quoteIn(draft.html)).toContain(original);
});

test("a quote changed or removed elsewhere is a question that names it", async ({
  page,
  server,
}) => {
  const panel = await answer(page, server);
  await page.keyboard.type("Same words");
  await saved(panel);
  const change = async (from, to) => {
    const [draft] = await written(server, "Same words");
    const html = draft.html.replace(from, to);
    expect(html).not.toBe(draft.html);
    await server.mock("editDraft", {
      slug: "acme",
      uuid: draft.uuid,
      subject: draft.subject,
      html,
    });
    await panel.getByRole("button", { name: "Send" }).click();
  };
  const question = panel.getByRole("alert");
  await change("<td>120</td>", "<td>140</td>");
  await expect(question).toContainText("changed somewhere else");
  await expect(question).toContainText("Single 140");
  await panel.getByRole("button", { name: "Use the other version" }).click();
  await expect(quoted(panel).getByRole("cell")).toHaveText(["Single", "140"]);

  await change('colspan="2"', 'colspan="3"');
  await expect(question).toContainText("changed somewhere else");
  await panel.getByRole("button", { name: "Keep the text on this screen" }).click();
  await saved(panel);
  await change(/<div data-quote="">.*<\/div>$/s, "");
  await expect(question).toContainText("Quoted text: removed");
  expect(await written(server, "Same words")).toMatchObject([{ status: "draft" }]);
  await panel.getByRole("button", { name: "Keep the text on this screen" }).click();
  await expect(quoted(panel).getByRole("cell")).toHaveText(["Single", "140"]);
  await saved(panel);
  expect((await written(server, "Same words"))[0].html).toContain("<td>140</td>");
});

test("a draft recovered as text keeps its quote", async ({ page, server }) => {
  const panel = await answer(page, server);
  await page.keyboard.type("Rescued");
  await saved(panel);
  const [draft] = await written(server, "Rescued");
  await server.mock("deleteDraft", { slug: "acme", uuid: draft.uuid });
  await page.keyboard.type(" words");
  await panel.getByRole("button", { name: "Keep as a new draft" }).click();
  await expect(editBox(panel)).toContainText("Rescued words");
  await expectQuote(panel);
  await saved(panel);
  const [again] = await written(server, "Rescued words");
  expect(again.uuid).not.toBe(draft.uuid);
  expect(quoteIn(again.html)).toBe(quoteIn(draft.html));
});

test("only the last block of a draft is its quote", async ({ page, server }) => {
  const uuid = "5eed0000-0000-4000-8000-000000000001";
  const edit = (html) => server.mock("editDraft", { slug: "acme", uuid, subject: "Marks", html });
  await edit(
    '<div data-quote=""><p>In the middle</p></div><p>Mine</p><div data-quote=""><p>At the end</p></div>',
  );
  await openInbox(page, "/acme/inbox");
  await reopen(page, "Marks");
  const panel = page.getByRole("main").getByRole("region", { name: "New message" });
  await expect(quoted(panel)).toContainText("At the end");
  await expect(quoted(panel)).not.toContainText("In the middle");
  await expect(editBox(panel)).toContainText("In the middle");
  for (const after of ["<p>Mine</p>", "Mine without a paragraph"]) {
    await edit(`<div data-quote=""><p>Not at the end</p></div>${after}`);
    await page.reload();
    await expect(editBox(panel)).toContainText("Not at the end");
    await expect(editBox(panel)).toContainText("Mine");
    await expect(quoted(panel)).toHaveCount(0);
  }
});

test("a pasted table keeps its cells and rows apart", async ({ page, context, server }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const panel = await answer(page, server);
  await page.evaluate(async () => {
    const html =
      "<table><tr><td>Mon</td><td><p>10:00</p></td></tr><tr><td>Tue</td><td><b>11:30</b></td></tr></table>";
    await navigator.clipboard.write([
      new ClipboardItem({ "text/html": new Blob([html], { type: "text/html" }) }),
    ]);
  });
  await editBox(panel).focus();
  await page.keyboard.press("Control+v");
  await expect(editBox(panel).locator("> p", { hasText: "Mon" })).toHaveText("Mon | 10:00");
  await expect(editBox(panel).locator("> p", { hasText: "Tue" })).toHaveText("Tue | 11:30");
  await expect(editBox(panel).locator("strong", { hasText: "11:30" })).toBeVisible();
});

const line = (tag, cells) => `<tr>${cells.map((cell) => `<${tag}>${cell}</${tag}>`).join("")}</tr>`;

test.describe("on a phone", () => {
  test.use({ viewport: PHONE, hasTouch: true, isMobile: true });

  test("an invoice in a quote keeps its numbers whole", async ({ page, server }) => {
    const invoice = `<table border="1"><tbody>${[
      line("th", ["Description", "Quantity", "Net price", "VAT", "Total"]),
      line("td", [
        "Website maintenance and hosting for the whole year",
        "12",
        "1250.00",
        "23%",
        "18450.00",
      ]),
      line("td", [
        "Photography at the harbour, two days with an assistant",
        "1",
        "1000.00",
        "23%",
        "1230.00",
      ]),
    ].join("")}</tbody></table>`;
    const panel = await answer(page, server, "Reply", invoice);
    await expect(quoted(panel)).toContainText("18450.00");
    const broken = await quoted(panel).evaluate((element) =>
      [...element.querySelectorAll("th, td")].flatMap((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const lines = new Set([...range.getClientRects()].map(({ top }) => Math.round(top)));
        return !cell.textContent.includes(" ") && lines.size > 1 ? [cell.textContent] : [];
      }),
    );
    expect(broken).toEqual([]);
  });
});
