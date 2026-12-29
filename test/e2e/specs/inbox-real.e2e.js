// The inbox app on the real server: what the mock in the other inbox specs can only assume
// (docs/design/16-inbox.md, sections 7, 8 and 11).
import {
  addRecipient,
  composer,
  conversation,
  expect,
  hold,
  oneFile,
  PHONE,
  openInbox,
  row,
  saved,
  sayOnline,
  test as base,
  dropRequestLimits,
  keepNotices,
} from "../inbox-helpers.js";

const test = base.extend({
  script: ["test/inbox/real-server.ts", { option: true }],
  /** The operator's session, as after the sign-in page. */
  signIn: async ({ context, server }, use) => {
    await use(async () => {
      const cookies = (await server.mock("session")).split("; ").map((pair) => pair.split("="));
      await context.addCookies(
        cookies.map(([name, value]) => ({ name, value, url: server.origin })),
      );
    });
  },
});
const picker = (panel) => panel.locator('input[type="file"]');
const compose = async (page, subject, to = "ana@example.net") => {
  await openInbox(page, "/main/inbox");
  await page.getByRole("button", { name: "Compose" }).click();
  const panel = composer(page);
  await addRecipient(panel, "To", to);
  await panel.getByRole("textbox", { name: "Subject" }).fill(subject);
  await panel.getByRole("textbox", { name: "Message" }).click();
  await page.keyboard.type("Hello Ana");
  return panel;
};
const base64 = (text) => Buffer.from(text).toString("base64");

test("a link in a notification leads through the sign-in to its conversation", async ({
  page,
  server,
}) => {
  const { thread } = await server.mock("deliver", { slug: "main", id: "a@example.net" });
  await page.goto(`/_/inbox/main/t/${thread}`);
  await expect(page).toHaveURL(/\/_\/admin\/instance\/login\?next=/);
  const { user, password } = await server.mock("admin");
  await page.locator("input[name=username]").fill(user);
  await page.locator("input[name=password]").fill(password);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${server.origin}/_/inbox/main/t/${thread}`);
  await expect(conversation(page).getByRole("heading", { name: "Question" })).toBeVisible();
  await expect(conversation(page).frameLocator("iframe").getByText("Hi there")).toBeVisible();

  const apps = page.getByRole("navigation", { name: "Applications" });
  await apps.getByRole("link", { name: "Admin" }).click();
  await expect(page).toHaveURL(`${server.origin}/_/admin`);
  await page.goto("/_/admin/instance");
  await apps.getByRole("link", { name: "Inbox" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/_\/admin\/instance\/login\?next=%2F_%2Finbox%2F$/);
  await page.goto("/_/inbox/");
  await expect(page).toHaveURL(/\/_\/admin\/instance\/login\?next=/);
});

test("a reply with a file reaches the mail server in its conversation", async ({
  page,
  server,
  signIn,
}) => {
  await signIn();
  const { thread } = await server.mock("deliver", { slug: "main", id: "a@example.net" });
  await openInbox(page, "/main/inbox");
  await row(page, "Question").getByRole("link").click();
  await conversation(page).getByRole("button", { name: "Reply", exact: true }).last().click();
  const panel = composer(page, "Reply");
  await expect(panel.getByRole("textbox", { name: "Message" })).toBeFocused();
  await page.keyboard.type("Yes, on Monday");
  await picker(panel).setInputFiles(oneFile);
  await saved(panel);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  const [message, ...others] = await server.mock("sent");
  expect(others).toEqual([]);
  expect(message.to).toEqual(["ana@example.net"]);
  expect(message.data).toContain("In-Reply-To: <a@example.net>");
  expect(message.data).toContain("Yes, on Monday");
  expect(message.data).toContain("plan.txt");
  expect(message.data).toContain(base64("a plan"));
  await page.goto(`/_/inbox/main/t/${thread}`);
  await expect(conversation(page).getByText("plan.txt")).toBeVisible();
});

test("a file removed in another tab is not sent", async ({ page, context, server, signIn }) => {
  await signIn();
  const panel = await compose(page, "Plans");
  await picker(panel).setInputFiles([
    ...oneFile,
    { name: "old.txt", mimeType: "text/plain", buffer: Buffer.from("an old plan") },
  ]);
  await saved(panel);
  const other = await context.newPage();
  await other.goto("/_/inbox/main/drafts");
  await row(other, "Plans").getByRole("link").click();
  const there = other.getByRole("region", { name: "New message" });
  await there.getByRole("button", { name: "Remove old.txt" }).click();
  await expect(there.getByRole("button", { name: "Remove old.txt" })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Remove old.txt" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  const [message, ...others] = await server.mock("sent");
  expect(others).toEqual([]);
  expect(message.data).toContain(base64("a plan"));
  expect(message.data).not.toContain("old.txt");
});

test("a forward carries the files of the message", async ({ page, server, signIn }) => {
  await signIn();
  const { thread } = await server.mock("deliver", {
    slug: "main",
    raw: [
      "From: Ana <ana@example.net>",
      "To: team@example.com",
      "Subject: Drawings",
      "Message-ID: <files@example.net>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "See the drawing",
      "--b",
      "Content-Type: text/plain",
      'Content-Disposition: attachment; filename="drawing.txt"',
      "Content-Transfer-Encoding: base64",
      "",
      base64("lines and dots"),
      "--b--",
      "",
    ].join("\r\n"),
  });
  await openInbox(page, `/main/t/${thread}`);
  await conversation(page).getByRole("button", { name: "Forward" }).click();
  const panel = composer(page, "Forward");
  await expect(panel.getByRole("button", { name: "Remove drawing.txt" })).toBeVisible();
  await addRecipient(panel, "To", "bo@example.net");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  const [message] = await server.mock("sent");
  expect(message.to).toEqual(["bo@example.net"]);
  expect(message.data).toContain(base64("lines and dots"));
});

test("search finds a message, and archiving it can be undone", async ({ page, server, signIn }) => {
  await signIn();
  await server.mock("deliver", { slug: "main", id: "a@example.net", subject: "Invoice" });
  await server.mock("deliver", { slug: "main", id: "b@example.net", subject: "Lunch" });
  await keepNotices(page);
  await openInbox(page, "/main/inbox");
  const search = page.getByRole("textbox", { name: /^Search / });
  await search.fill("invoice");
  await search.press("Enter");
  await expect(row(page, "Invoice")).toBeVisible();
  await expect(row(page, "Lunch")).toHaveCount(0);
  await openInbox(page, "/main/inbox");
  await row(page, "Lunch").getByRole("link").click();
  await conversation(page).getByRole("button", { name: "Archive" }).click();
  await expect(row(page, "Lunch")).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(row(page, "Lunch")).toBeVisible();
  await page.reload();
  await expect(row(page, "Lunch")).toBeVisible();
});

test("a shared mailbox filters by delivery and sender through search, back and project changes", async ({
  page,
  server,
  signIn,
}) => {
  const sales = "sales@example.org";
  const vip = "sales+vip@example.org";
  await server.mock("aliases", [sales, vip]);
  const deliver = (subject, deliveredTo) =>
    server.mock("deliver", {
      slug: "main",
      id: subject + "@example.net",
      subject,
      to: "team@example.com",
      meta: { deliveredTo },
    });
  await deliver("Invoice", "sales+invoice@example.org");
  await deliver("Offer", vip);
  await deliver("Primary", "team@example.com");
  await server.mock("deliver", {
    slug: "main",
    subject: "Receipt",
    id: "sent@example.net",
    from: sales,
    to: "ana@example.net",
    meta: { direction: "outbound", folder: "archive" },
  });
  await server.mock("deliver", { slug: "other", subject: "Elsewhere", id: "else@example.net" });
  await signIn();
  await openInbox(page, "/main/inbox");
  const nav = page.getByRole("navigation", { name: "Mail", exact: true });
  const link = (name) => nav.getByRole("link", { name, exact: true });
  const toggle = nav.getByRole("button", { name: "Domains and addresses for team@example.com" });
  await expect(toggle).toHaveText("2 domains · 3 addresses");
  await toggle.press("Space");
  await expect(toggle).toBeFocused();
  await expect(link(sales)).toHaveCount(0);
  await toggle.press("Enter");
  await expect(toggle).toBeFocused();
  await link("team@example.com (Primary)").click();
  await expect(page.getByRole("heading", { name: "Inbox Only team@example.com" })).toBeVisible();
  await expect(row(page, "Primary")).toBeVisible();
  await expect(row(page, "Invoice")).toHaveCount(0);
  await link("@example.org").click();
  await expect(row(page, "Invoice")).toBeVisible();
  await expect(row(page, "Offer")).toBeVisible();
  await expect(row(page, "Primary")).toHaveCount(0);
  await expect(row(page, "Elsewhere")).toHaveCount(0);
  await link(vip).click();
  await page.reload();
  await expect(link(vip)).toHaveAttribute("aria-current", "page");
  await expect(row(page, "Offer")).toBeVisible();
  await expect(row(page, "Invoice")).toHaveCount(0);
  await link(sales).click();
  const search = page.getByRole("textbox", { name: "Search " + sales });
  await search.fill("subject:invoice");
  await search.press("Enter");
  await expect(page.getByRole("heading", { name: "Search results " + sales })).toBeVisible();
  await row(page, "Invoice").getByRole("link").click();
  await conversation(page).getByRole("button", { name: "Back to the list" }).click();
  await expect(search).toHaveValue("subject:invoice");
  await expect(row(page, "Invoice").getByRole("link")).toBeFocused();
  await expect(row(page, "Invoice")).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(row(page, "Offer")).toHaveCount(0);
  await link("Sent").click();
  await expect(row(page, "Receipt")).toBeVisible();
  await link(vip).click();
  await expect(page.getByRole("heading", { name: "Sent " + vip })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Nothing sent yet" })).toBeVisible();
  await expect(row(page, "Receipt")).toHaveCount(0);
  await nav.getByRole("link", { name: /^Other/ }).click();
  await expect(row(page, "Elsewhere")).toBeVisible();
  await expect(link(vip)).toHaveCount(0);
  await expect(nav.getByText("hello@example.org")).toBeVisible();
  await nav.getByRole("link", { name: /^All inboxes/ }).click();
  await expect(row(page, "Invoice")).toBeVisible();
  await expect(row(page, "Elsewhere")).toBeVisible();
});

for (const phone of [false, true]) {
  test(`Back after deleting the selected mailbox clears its filter on ${phone ? "mobile" : "desktop"}`, async ({
    page,
    server,
    signIn,
  }) => {
    if (phone) {
      await page.setViewportSize(PHONE);
    }
    await server.mock("deliver", { slug: "main", id: "in@example.net", subject: "Still here" });
    await server.mock("deliver", {
      slug: "main",
      id: "out@example.net",
      subject: "Sent here",
      from: "team@example.com",
      meta: { direction: "outbound", folder: "archive" },
    });
    await signIn();
    await openInbox(page, "/_/settings/mailboxes?edit=main");
    const address = "second@example.com";
    await page.getByRole("textbox", { name: "Address", exact: true }).fill(address);
    await page.getByRole("button", { name: "Add an address" }).click();
    await page.getByRole("textbox", { name: "Address 1" }).fill("info@example.org");
    await page.getByRole("button", { name: "Add mailbox" }).click();
    await expect(page.getByText("Mailbox added")).toBeVisible();
    await openInbox(page, "/main/inbox");
    const nav = page.getByRole("navigation", { name: "Mail", exact: true });
    const choose = async (name) => {
      if (phone) {
        await page.getByRole("button", { name: "Menu", exact: true }).click();
      }
      await nav.getByRole("link", { name, exact: true }).click();
    };
    await choose(address);
    if (phone) {
      await choose("info@example.org");
      await expect(page).toHaveURL(/identity=info%40example.org/);
    }
    await choose("Edit mailbox " + address);
    await page.getByRole("button", { name: "Delete mailbox" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete mailbox" }).click();
    await expect(page).toHaveURL(/\/settings\/mailboxes$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/main\/inbox$/);
    await expect(row(page, "Still here")).toBeVisible();
    const sent = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname.endsWith("/main/threads") && url.searchParams.get("view") === "sent";
    });
    await choose("Sent");
    const params = new URL((await sent).url()).searchParams;
    expect(params.has("mailbox") || params.has("identity")).toBe(false);
    await expect(row(page, "Sent here")).toBeVisible();
    await choose(/^Inbox\b/);
    await expect(page).toHaveURL(/\/main\/inbox$/);
    await expect(row(page, "Still here")).toBeVisible();
  });
}

test("a scoped link keeps the mailbox and alias while its addresses load", async ({
  page,
  context,
  server,
  signIn,
}) => {
  const alias = "sales+vip@example.org";
  await server.mock("aliases", [alias]);
  await server.mock("deliver", {
    slug: "main",
    id: "offer@example.net",
    subject: "VIP offer",
    meta: { deliveredTo: alias },
  });
  await signIn();
  const boxes = "/api/instance/inbox/projects/main/mailboxes";
  const [{ uuid }] = (await (await page.request.get(boxes)).json()).data;
  const query = new URLSearchParams({ mailbox: uuid, identity: alias });
  const pending = await hold(page, "**" + boxes);
  await openInbox(page, "/main/inbox?" + query);
  await pending.isAsked;
  await expect(row(page, "VIP offer")).toBeVisible();
  await page.getByRole("link", { name: "Sent", exact: true }).click();
  expect(new URL(page.url()).searchParams.toString()).toBe(query.toString());
  pending.release();
  await expect(page.getByRole("link", { name: alias })).toHaveAttribute("aria-current", "page");
  await context.setOffline(true);
  await page.goBack();
  await expect(row(page, "VIP offer")).toBeVisible();
  expect(new URL(page.url()).searchParams.toString()).toBe(query.toString());
  await context.setOffline(false);
  await expect(page.getByRole("link", { name: alias })).toHaveAttribute("aria-current", "page");
});

test("a failed mailbox lookup keeps the link until the selected project confirms the deletion", async ({
  page,
  server,
  signIn,
}) => {
  await server.mock("deliver", { slug: "main", id: "in@example.net", subject: "Invoice" });
  await signIn();
  const missing = crypto.randomUUID();
  const filter = new URLSearchParams({
    mailbox: missing,
    identity: "sales@example.org",
    q: "Invoice",
  });
  const other = await hold(page, "**/other/mailboxes");
  await page.route("**/main/mailboxes", (route) =>
    route.fulfill({ status: 403, json: { message: "Lookup failed" } }),
  );
  // A reachable server can answer even when the browser reports that it is offline.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "onLine", { value: false });
  });
  await openInbox(page, "/main/search?" + filter);
  await expect(page.getByText("Lookup failed")).toBeVisible();
  expect(new URL(page.url()).searchParams.toString()).toBe(filter.toString());
  await expect(page.getByRole("heading", { name: "No mailbox yet" })).toHaveCount(0);
  await page.unroute("**/main/mailboxes");
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page).toHaveURL(/\/main\/search\?q=Invoice$/);
  await expect(row(page, "Invoice")).toBeVisible();
  other.release();
});

test("phone menu fits long domains and edits the chosen mailbox", async ({
  page,
  server,
  signIn,
}) => {
  const domain = "a-very-long-domain-name-for-a-shared-mailbox.example.org";
  const alias = "support@" + domain;
  await server.mock("aliases", [alias]);
  await page.setViewportSize(PHONE);
  await signIn();
  await openInbox(page, "/main/inbox");
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  await menu.click();
  const nav = page.getByRole("navigation", { name: "Mail", exact: true });
  const edit = nav.getByRole("link", { name: "Edit mailbox team@example.com" });
  const address = nav.getByRole("link", { name: alias });
  await expect(address).toBeVisible();
  for (const target of [
    edit,
    address,
    nav.getByRole("link", { name: "@" + domain, exact: true }),
    nav.getByRole("button", { name: /Domains and addresses/ }),
  ]) {
    const rect = await target.boundingBox();
    expect(rect.width).toBeGreaterThanOrEqual(44);
    expect(rect.height).toBeGreaterThanOrEqual(44);
  }
  expect(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await address.click();
  await expect(menu).toBeFocused();
  await expect(page.getByRole("button", { name: "Close the menu" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Inbox " + alias })).toBeVisible();
  await menu.click();
  await edit.click();
  await expect(page.getByRole("heading", { name: "team@example.com" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Address 1" })).toHaveValue(alias);
  await page.getByRole("textbox", { name: "Address 1" }).fill("support@example.org");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await openInbox(page, "/main/inbox");
  await menu.click();
  await expect(nav.getByRole("link", { name: "support@example.org" })).toBeVisible();
  await expect(address).toHaveCount(0);
});

test("a mailbox is added and edited, and another project keeps its own", async ({
  page,
  signIn,
}) => {
  await signIn();
  await openInbox(page, "/_/settings/mailboxes?edit=main");
  await page.getByRole("textbox", { name: "Address", exact: true }).fill("sales@example.com");
  await page.getByRole("textbox", { name: "Your name" }).fill("Sales");
  await page.getByRole("button", { name: "Add mailbox" }).click();
  await expect(page.getByText("Mailbox added")).toBeVisible();
  await page.getByRole("button", { name: "Edit sales@example.com" }).click();
  await page.getByRole("textbox", { name: "Your name" }).fill("Sales team");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText("Sales team")).toBeVisible();
  const of = async (slug) =>
    (await (await page.request.get(`/api/instance/inbox/projects/${slug}/mailboxes`)).json()).data
      .map((mailbox) => mailbox.address)
      .sort();
  expect(await of("main")).toEqual(["sales@example.com", "team@example.com"]);
  expect(await of("other")).toEqual(["hello@example.org"]);
});

test("a refused message says why, and can be sent again", async ({ page, server, signIn }) => {
  await signIn();
  await server.mock("refuse", { to: "ana@example.net" });
  const panel = await compose(page, "Hours");
  await saved(panel);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(conversation(page).getByText("550 no such user")).toBeVisible();
  expect(await server.mock("sent")).toEqual([]);
  await server.mock("refuse", {});
  await page.getByRole("button", { name: "Send again" }).click();
  const second = conversation(page).getByRole("region", { name: /message|Reply/ });
  await second.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  expect(await server.mock("sent")).toHaveLength(1);
});

test("an edit on another device is a question, not a loss", async ({
  page,
  browser,
  server,
  signIn,
}) => {
  await signIn();
  const panel = await compose(page, "Hours");
  await saved(panel);
  const context = await browser.newContext({
    baseURL: server.origin,
    serviceWorkers: "block",
    storageState: { cookies: await page.context().cookies(), origins: [] },
  });
  await sayOnline(context);
  await dropRequestLimits(context);
  const phone = await context.newPage();
  await openInbox(phone, "/main/drafts");
  await row(phone, "Hours").getByRole("link").click();
  const save = phone.waitForResponse((response) => response.request().method() === "PUT");
  await composer(phone).getByRole("textbox", { name: "Subject" }).fill("Opening hours");
  expect((await save).status()).toBe(200);
  await context.close();

  await panel.getByRole("textbox", { name: "Subject" }).fill("New hours");
  await expect(panel.getByLabel("Other version")).toContainText("Opening hours");
  await panel.getByRole("button", { name: "Keep the text on this screen" }).click();
  await saved(panel);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  const [message] = await server.mock("sent");
  expect(message.data).toContain("Subject: New hours");
});

async function importForm(page, port) {
  await openInbox(page, "/_/settings/import");
  await page.getByRole("combobox", { name: "Import from" }).click();
  await page.getByRole("option", { name: "Another provider" }).click();
  await page.getByRole("textbox", { name: "IMAP server" }).fill(`localhost:${port}`);
  await page.getByRole("textbox", { name: "Email address there" }).fill("old@example.net");
  return async (password) => {
    await page.getByLabel("App password").fill(password);
    await page.getByRole("button", { name: "Start import" }).click();
  };
}

const sentFolder = (from) => ({ flag: String.raw`\Sent`, count: 1, from });

test("the imported sender appears under both the alias and its domain", async ({
  page,
  server,
  signIn,
}) => {
  const alias = "konto@xn--bcher-kva.example";
  await server.mock("aliases", ["konto@bücher.example"]);
  const port = await server.mock("imap", {
    Unicode: sentFolder("konto@bücher.example"),
    ASCII: sentFolder(alias),
    Other: sentFolder("konto@bucher.example"),
  });
  await signIn();
  const run = await importForm(page, port);
  await run("fixture-secret");
  await expect(page.getByText(/^3 messages imported/)).toBeVisible();
  await openInbox(page, "/main/sent");
  const rows = page.getByRole("list", { name: "Conversations" }).getByRole("listitem");
  await expect(rows).toHaveCount(3);
  const nav = page.getByRole("navigation", { name: "Mail", exact: true });
  await nav.getByRole("link", { name: alias, exact: true }).click();
  await expect(row(page, "ASCII 1")).toBeVisible();
  await expect(row(page, "Other 1")).toHaveCount(0);
  await expect(row(page, "Unicode 1")).toBeVisible();
  await expect(rows).toHaveCount(2);
  await page.setViewportSize(PHONE);
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  await menu.click();
  await nav.getByRole("link", { name: "@xn--bcher-kva.example", exact: true }).click();
  await menu.click();
  await nav.getByRole("link", { name: "Archive", exact: true }).click();
  await expect(row(page, "Unicode 1")).toBeVisible();
  await expect(row(page, "ASCII 1")).toBeVisible();
  await expect(rows).toHaveCount(2);
});

test("an import reports skipped mail, deduplicates a second run and preserves the reply identity", async ({
  page,
  server,
  signIn,
}) => {
  const alias = "support@example.org";
  await server.mock("aliases", [alias]);
  const port = await server.mock("imap", {
    INBOX: { count: 3, to: `Customer service <${alias}>` },
    Spam: { flag: String.raw`\Junk`, count: 2 },
  });
  await signIn();
  const run = await importForm(page, port);
  await run("wrong");
  await expect(
    page.getByRole("listitem").getByText("The mail server refused the sign-in"),
  ).toBeVisible();
  await expect(page.getByText("You can close this page")).toHaveCount(0);
  await run("fixture-secret");
  await expect(page.getByText(/^3 messages imported/)).toBeVisible();
  await expect(page.getByText("Not imported: Spam (2 messages).")).toContainText(
    "Move messages you want to keep to another folder and run the import again.",
  );
  await run("fixture-secret");
  await expect(page.getByText(/^0 messages imported, 3 already processed/)).toBeVisible();

  const reply = async (subject) => {
    await openInbox(page, "/main/inbox");
    await row(page, subject).getByRole("link").click();
    await conversation(page).getByRole("button", { name: "Reply", exact: true }).last().click();
    return composer(page, "Reply");
  };
  const panel = await reply("INBOX 1");
  await expect(panel.getByRole("combobox", { name: "From" })).toContainText(alias);
  await panel.getByRole("textbox", { name: "Message" }).pressSequentially("Thank you");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Message sent")).toBeVisible();
  const [message] = await server.mock("sent");
  expect(message.to).toEqual(["ana@example.net"]);
  expect(message.data).toMatch(/^From: .*<support@example\.org>/m);
  expect(message.data).toContain("In-Reply-To: <INBOX-1@example.net>");

  await server.mock("aliases", []);
  const later = await reply("INBOX 2");
  await expect(later.getByText("Team <team@example.com>", { exact: true })).toBeVisible();
});

test("undelivered mail says why it waits, and what is no longer there is said", async ({
  page,
  server,
  signIn,
}) => {
  const address = "sales@example.net";
  await server.mock("received", {
    id: "moved",
    state: "unrouted",
    remaining: [address],
    review: [address],
  });
  await server.mock("received", { id: "unknown", state: "unrouted", remaining: [address] });
  await server.mock("received", {
    id: "lost",
    state: "failed",
    error: "The original is missing from S3 and a mailbox copy could not be verified.",
  });
  await signIn();
  await openInbox(page, "/_/settings/unrouted");
  const item = (text) => page.getByRole("listitem").filter({ hasText: text });
  await expect(item("ID lost")).toContainText("The original is missing from S3");
  await item("ID lost").getByRole("button", { name: "Dismiss" }).click();
  const question = page.getByRole("alertdialog");
  await expect(question).not.toContainText("original stays");
  await question.getByRole("button", { name: "Dismiss" }).click();
  await expect(item("ID lost")).toHaveCount(0);

  const adds = { name: "Add this address" };
  await expect(item("moved")).toContainText("Address ownership may have changed");
  await expect(item("moved").getByRole("link", adds)).toHaveCount(0);
  await expect(item("unknown").getByRole("link", adds)).toBeVisible();

  await server.mock("settled", { id: "moved" });
  await item("moved").getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("no longer waiting")).toBeVisible();
  await expect(item("moved")).toHaveCount(0);
  await server.mock("settled", { id: "unknown" });
  await item("unknown").getByRole("button", { name: "Delete" }).click();
  await question.getByRole("button", { name: "Delete" }).click();
  await expect(item("unknown")).toHaveCount(0);
});

for (const colorScheme of ["light", "dark"]) {
  test.describe(`in ${colorScheme} colors`, () => {
    test.use({ contextOptions: { colorScheme } });

    test("a message that shows nothing leads to its original", async ({ page, server, signIn }) => {
      await signIn();
      const html = (id, body) =>
        server.mock("deliver", {
          slug: "main",
          raw: [
            "From: Ana <ana@example.net>",
            "To: team@example.com",
            `Subject: ${id}`,
            `Message-ID: <${id}@example.net>`,
            "MIME-Version: 1.0",
            "Content-Type: text/html; charset=utf-8",
            "",
            body,
          ].join("\r\n"),
        });
      const fixed = await html("fixed", '<div style="position:fixed;top:0">Pinned words</div>');
      const plain = await html(
        "plain",
        '<body style="margin:0"><div style="line-height:30px">One line</div></body>',
      );
      const bare = await html(
        "bare",
        '<body style="margin:0;padding:0"><div style="line-height:32px">One line</div></body>',
      );
      const hint = conversation(page).getByText("This message can't be shown here.");
      await page.goto(`/_/inbox/main/t/${fixed.thread}`);
      await expect(hint).toBeVisible();
      await expect(conversation(page).locator("iframe")).toBeHidden();
      await conversation(page).getByRole("button", { name: "Show original" }).click();
      await expect(page.getByRole("dialog")).toContainText("Pinned words");
      // As high as an empty document in one of the two color schemes.
      for (const { thread } of [plain, bare]) {
        await page.goto(`/_/inbox/main/t/${thread}`);
        const frame = conversation(page).frameLocator("iframe");
        await expect(frame.getByText("One line")).toBeVisible();
        await expect
          .poll(() => frame.locator("html").evaluate(() => document.readyState))
          .toBe("complete");
        await expect(conversation(page).locator("iframe")).toBeVisible();
        await expect(hint).toHaveCount(0);
      }
    });
  });
}
