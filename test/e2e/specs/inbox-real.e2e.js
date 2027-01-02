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
  const inboxRequests = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/_/inbox/static/") || path.startsWith("/api/instance/inbox/")) {
      inboxRequests.push(path);
    }
  });
  const path = `/_/inbox/main/t/${thread}`;
  const query = "?q=A%2FB+%26+C&view=one&view=two";
  await page.goto(path + "/" + query);
  await expect(page).toHaveURL(/\/_\/admin\/instance\/login\?next=/);
  await expect(page.locator("input[name=next]")).toHaveValue(path + query);
  await expect(page.locator("#root")).toHaveCount(0);
  expect(inboxRequests).toEqual([]);
  const { user, password } = await server.mock("admin");
  await page.locator("input[name=username]").fill(user);
  await page.locator("input[name=password]").fill("a wrong password");
  await page.keyboard.press("Enter");
  await expect(page.locator(".error")).toBeVisible();
  await expect(page.locator("input[name=next]")).toHaveValue(path + query);
  expect(inboxRequests).toEqual([]);
  await page.locator("input[name=username]").fill(user);
  await page.locator("input[name=password]").fill(password);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(server.origin + path + query);
  await expect(conversation(page).getByRole("heading", { name: "Question" })).toBeVisible();
  await expect(conversation(page).frameLocator("iframe").getByText("Hi there")).toBeVisible();
  expect(inboxRequests.some((file) => file.endsWith(".js"))).toBe(true);
  await page.reload();
  await expect(page).toHaveURL(server.origin + path + query);
  await expect(conversation(page).getByRole("heading", { name: "Question" })).toBeVisible();

  const apps = page.getByRole("navigation", { name: "Applications" });
  await apps.getByRole("link", { name: "Admin" }).click();
  await expect(page).toHaveURL(`${server.origin}/_/admin`);
  await page.goto("/_/admin/login/");
  await expect(page).toHaveURL(`${server.origin}/_/admin`);
  await page.goto("/_/admin/instance/login/");
  await expect(page).toHaveURL(`${server.origin}/_/admin/instance/projects`);
  await apps.getByRole("link", { name: "Inbox" }).click();
  await expect(page).toHaveURL(`${server.origin}/_/inbox`);
  await page.getByRole("link", { name: "Other", exact: true }).click();
  await expect(page).toHaveURL(`${server.origin}/_/inbox/other/inbox`);
  await page.getByRole("link", { name: "All inboxes" }).click();
  await expect(page).toHaveURL(`${server.origin}/_/inbox`);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/_\/admin\/instance\/login\?next=%2F_%2Finbox$/);
  inboxRequests.length = 0;
  await page.goto("/_/inbox/");
  await expect(page).toHaveURL(/\/_\/admin\/instance\/login\?next=/);
  await page.reload();
  await expect(page.getByTestId("instance-login")).toBeVisible();
  expect(inboxRequests).toEqual([]);
  await page.goto("/_");
  await expect(page.getByLabel("Username")).toBeVisible();
});

test("the instance session alone gets back to Admin through the server", async ({
  page,
  server,
  signIn,
}) => {
  await signIn();
  await openInbox(page, "/");
  await page
    .getByRole("navigation", { name: "Applications" })
    .getByRole("link", { name: "Admin" })
    .click();
  await expect(page).toHaveURL(`${server.origin}/_/admin`);
  await expect(page.getByTestId("stat-subscribers")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("project-switcher")).toBeVisible();
});

for (const broadcast of [true, false]) {
  test(`signing out in a second tab closes the open inbox ${broadcast ? "right away" : "on Back without tab messages"}`, async ({
    page,
    server,
    signIn,
    context,
  }) => {
    if (!broadcast) {
      await context.addInitScript(() => {
        delete window.BroadcastChannel;
      });
    }
    await signIn();
    const mail = "/_/inbox/main/inbox?q=bookmark";
    await page.goto(mail);
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    const settings = "/_/inbox/_/settings/mailboxes";
    await expect(page).toHaveURL(server.origin + settings);
    const other = await context.newPage();
    await openInbox(other);
    await other.getByRole("button", { name: "Sign out" }).click();
    await expect(other.getByTestId("instance-login")).toBeVisible();
    if (!broadcast) {
      await page.goBack();
    }
    const target = broadcast ? settings : mail;
    await expect(page).toHaveURL(
      server.origin + "/_/admin/instance/login?next=" + encodeURIComponent(target),
    );
    await expect(page.locator("input[name=next]")).toHaveValue(target);
    await expect(page.locator("#root, [role=alertdialog]")).toHaveCount(0);
    await expect(page.getByText("Your mail didn't load")).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("instance-login")).toBeVisible();
    const { user, password } = await server.mock("admin");
    await other.locator("input[name=username]").fill(user);
    await other.locator("input[name=password]").fill(password);
    await other.keyboard.press("Enter");
    await expect(other).toHaveURL(server.origin + "/_/inbox");
    await page.reload();
    await expect(page).toHaveURL(server.origin + target);
  });
}

test("Inbox logout closes Dashboard and Projects while an unfinished form waits for the same account", async ({
  page,
  server,
  context,
  signIn,
}) => {
  await signIn();
  await openInbox(page);
  await page
    .getByRole("navigation", { name: "Applications" })
    .getByRole("link", { name: "Admin" })
    .click();
  await page.reload();
  await expect(page.getByTestId("stat-subscribers")).toBeVisible();
  const instance = await context.newPage();
  await instance.goto("/_/admin/instance/projects?page=2");
  await expect(instance.locator('[data-testid="project-row"][data-slug="main"]')).toBeVisible();
  const editor = await context.newPage();
  await editor.goto("/_/admin/lists/new");
  const name = editor.locator('input[name="name"]');
  await name.fill("Unfinished list");
  const check = editor.waitForResponse(
    (response) => response.request().method() === "HEAD" && response.url() === editor.url(),
  );
  await editor.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  expect((await check).status()).toBe(200);
  await expect(name).toHaveValue("Unfinished list");

  const inbox = await context.newPage();
  await openInbox(inbox);
  await inbox.getByRole("button", { name: "Sign out" }).click();
  await expect(inbox.getByTestId("instance-login")).toBeVisible();
  await expect(page).toHaveURL(server.origin + "/_/admin/login?next=%2F_%2Fadmin");
  await expect(page.getByTestId("stat-subscribers")).toHaveCount(0);
  await expect(instance.getByTestId("instance-login")).toBeVisible();
  await expect(instance.locator('input[name="next"]')).toHaveValue(
    "/_/admin/instance/projects?page=2",
  );
  const paused = editor.getByRole("dialog", { name: "Sign in to resume editing" });
  await expect(paused).toBeVisible();
  await expect(paused.getByRole("alert")).toBeHidden();
  await editor.keyboard.press("Escape");
  await paused.getByRole("button", { name: "Resume editing" }).click();
  await expect(paused.getByRole("alert")).toBeVisible();
  const [login] = await Promise.all([
    context.waitForEvent("page"),
    paused.getByRole("link", { name: "Sign in" }).click(),
  ]);
  const { user, password } = await server.mock("admin");
  await login.locator("input[name=username]").fill(user);
  await login.locator("input[name=password]").fill(password);
  await login.keyboard.press("Enter");
  await expect(login).toHaveURL(server.origin + "/_/admin/lists/new");
  await editor.bringToFront();
  await editor.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(paused).toHaveCount(0);
  await expect(name).toHaveValue("Unfinished list");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toHaveURL(/\/_\/admin\/lists\/\d+$/);
  await expect(editor.getByRole("heading", { name: "Unfinished list", exact: true })).toBeVisible();
});

test("Dashboard logout ends the surviving instance session after a password change", async ({
  page,
  context,
  server,
}) => {
  const { user, password } = await server.mock("admin");
  await page.goto("/_/admin");
  await page.getByLabel("Username").fill(user);
  await page.getByLabel("Password").fill(password);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("stat-subscribers")).toBeVisible();
  const account = await context.newPage();
  await account.goto("/_/admin/instance/account");
  await account.locator("[name=current]").fill(password);
  await account.locator("[name=password]").fill(password + "-changed");
  await account.locator("[name=password2]").fill(password + "-changed");
  const changed = account.waitForResponse("**/api/instance/account/password");
  await account.getByTestId("instance-password-save").click();
  expect((await changed).status()).toBe(200);
  const status = async (path) => (await page.request.get(server.origin + path)).status();
  expect(await status("/api/profile")).toBe(403);
  expect(await status("/api/instance/account")).toBe(200);
  await page.locator(".user-trigger").click();
  const logout = page.waitForResponse(/\/api\/(instance\/)?logout$/);
  await page.getByRole("menuitem", { name: "Logout" }).click();
  expect((await logout).status()).toBe(200);
  await expect(page.getByLabel("Username")).toBeVisible();
  expect(await status("/api/profile")).toBe(403);
  expect(await status("/api/instance/account")).toBe(401);
  await page.goto("/_/inbox");
  await expect(page.getByTestId("instance-login")).toBeVisible();
});

test("a failed Dashboard logout reports the failure and leaves the page open", async ({
  page,
  signIn,
  server,
}) => {
  await signIn();
  await page.goto("/_/admin");
  await page.route("**/api/instance/logout", (route) => route.fulfill({ status: 503 }));
  await page.locator(".user-trigger").click();
  await page.getByRole("menuitem", { name: "Logout" }).click();
  await expect(page.getByText("Couldn't sign out. Please try again.")).toBeVisible();
  await expect(page).toHaveURL(server.origin + "/_/admin");
  expect((await page.request.get(server.origin + "/api/instance/account")).status()).toBe(200);
  expect((await page.request.get(server.origin + "/api/profile")).status()).toBe(200);
});

test("an expired save keeps the form and asks the server to reopen the same page", async ({
  page,
  context,
  server,
}) => {
  const { user, password } = await server.mock("admin");
  await page.goto("/_/admin/lists/new");
  await page.getByLabel("Username").fill(user);
  await page.getByLabel("Password").fill(password);
  await page.keyboard.press("Enter");
  await page.waitForURL("**/_/admin/lists/new");
  const name = page.locator('input[name="name"]');
  await name.fill("Unfinished after expiry");
  await server.mock("pass", { seconds: 7 * 86_400 });
  const saving = page.waitForResponse("**/api/lists");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const refusal = await saving;
  expect(refusal.status()).toBe(403);
  expect(await refusal.json()).toMatchObject({ code: "invalid_credentials" });
  const paused = page.getByRole("dialog", { name: "Sign in to resume editing" });
  await expect(paused).toBeVisible();
  await expect(name).toHaveValue("Unfinished after expiry");
  await expect(paused.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", page.url());
  const [login] = await Promise.all([
    context.waitForEvent("page"),
    paused.getByRole("link", { name: "Sign in" }).click(),
  ]);
  await login.getByLabel("Username").fill(user);
  await login.getByLabel("Password").fill(password);
  await login.keyboard.press("Enter");
  await expect(login).toHaveURL(server.origin + "/_/admin/lists/new");
  await paused.getByRole("button", { name: "Resume editing" }).click();
  await expect(paused).toHaveCount(0);
  await expect(name).toHaveValue("Unfinished after expiry");
  const retry = page.waitForResponse("**/api/lists");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect((await retry).status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Unfinished after expiry" })).toBeVisible();
});

test("pasting into Appearance without typing survives a logout in Inbox", async ({
  page,
  context,
  signIn,
  server,
}) => {
  await signIn();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.origin });
  await page.goto("/_/admin/instance/settings#tab=appearance");
  const css = page.locator("code-editor[lang=css] [role=textbox]");
  const text = "/* pasted into Appearance */";
  await css.click();
  await page.evaluate((value) => navigator.clipboard.writeText(value), text);
  await page.keyboard.press("Control+v");
  await expect(css).toHaveText(text);
  const other = await context.newPage();
  await openInbox(other);
  await other.getByRole("button", { name: "Sign out" }).click();
  const paused = page.getByRole("dialog", { name: "Sign in to resume editing" });
  await expect(paused).toBeVisible();
  const { user, password } = await server.mock("admin");
  await other.getByLabel("Username").fill(user);
  await other.getByLabel("Password").fill(password);
  await other.keyboard.press("Enter");
  await expect(other).toHaveURL(server.origin + "/_/inbox");
  await paused.getByRole("button", { name: "Resume editing" }).click();
  await expect(paused).toHaveCount(0);
  await expect(css).toHaveText(text);
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/instance/settings") && response.request().method() === "PUT",
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect((await saved).status()).toBe(200);
  await page.reload();
  await expect(css).toHaveText(text);
});

test("unfinished mailbox settings stay in this window until the instance signs in again", async ({
  page,
  context,
  signIn,
  server,
}) => {
  await signIn();
  await openInbox(page, "/_/settings/mailboxes?edit=main");
  const address = page.getByRole("textbox", { name: "Address", exact: true });
  const name = page.getByRole("textbox", { name: "Your name" });
  const signature = page.getByRole("textbox", { name: "Signature" });
  await address.fill("pending@example.com");
  await name.fill("Pending mailbox");
  await signature.click();
  await page.keyboard.type("Working signature");
  const other = await context.newPage();
  await openInbox(other);
  await other.getByRole("button", { name: "Sign out" }).click();
  await expect(other.getByTestId("instance-login")).toBeVisible();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("only in this window");
  await expect(page.locator("main, [contenteditable=true], input")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("Working signature");
  await dialog.getByRole("button", { name: "I've signed in" }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(address).toHaveCount(0);
  const { user, password } = await server.mock("admin");
  await other.getByLabel("Username").fill(user);
  await other.getByLabel("Password").fill(password);
  await other.keyboard.press("Enter");
  await expect(other).toHaveURL(server.origin + "/_/inbox");
  await dialog.getByRole("button", { name: "I've signed in" }).click();
  await expect(address).toHaveValue("pending@example.com");
  await expect(name).toHaveValue("Pending mailbox");
  await expect(signature).toContainText("Working signature");
  const before = await page.request.get("/api/instance/inbox/projects/main/mailboxes");
  expect((await before.json()).data.map((box) => box.address)).toEqual(["team@example.com"]);
  await page.getByRole("button", { name: "Add mailbox" }).click();
  await page.getByRole("button", { name: "Edit pending@example.com" }).click();
  await page.reload();
  await expect(name).toHaveValue("Pending mailbox");
  await expect(signature).toContainText("Working signature");
});

test("returning to Dashboard ignores temporary errors and rechecks expiry without tab messages", async ({
  page,
  server,
  signIn,
  context,
}) => {
  await context.addInitScript(() => {
    delete window.BroadcastChannel;
  });
  await signIn();
  await page.goto("/_/admin/");
  await expect(page.getByTestId("stat-subscribers")).toBeVisible();
  const url = page.url();
  const check = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const navigations = [];
  page.on("framenavigated", (frame) => navigations.push(frame.url()));
  await page.route(url, (route) => route.fulfill({ status: 503 }), { times: 1 });
  const unavailable = page.waitForResponse(url);
  await check();
  expect((await unavailable).status()).toBe(503);
  const confirmed = page.waitForResponse(url);
  await check();
  expect((await confirmed).status()).toBe(200);
  await expect(page.getByTestId("stat-subscribers")).toBeVisible();
  expect(navigations).toEqual([]);
  await server.mock("pass", { seconds: 7 * 86_400 });
  await check();
  await expect(page).toHaveURL(server.origin + "/_/admin/login?next=%2F_%2Fadmin");
  await expect(page.getByLabel("Username")).toBeVisible();
});

for (const instance of [false, true]) {
  test(`${instance ? "Instance" : "Project"} logout closes an open Inbox through the server`, async ({
    page,
    context,
    server,
    signIn,
  }) => {
    await signIn();
    await openInbox(page, "/main/inbox?q=bookmark");
    const admin = await context.newPage();
    if (instance) {
      await admin.goto("/_/admin/instance/account");
      await admin.getByTestId("instance-logout").click();
    } else {
      await admin.goto("/_/admin");
      await admin.locator(".user-trigger").click();
      await admin.getByRole("menuitem", { name: "Logout" }).click();
    }
    await expect(admin.getByLabel("Username")).toBeVisible();
    await expect(page).toHaveURL(
      server.origin + "/_/admin/instance/login?next=%2F_%2Finbox%2Fmain%2Finbox%3Fq%3Dbookmark",
    );
    await expect(page.getByTestId("instance-login")).toBeVisible();
    await expect(page.locator("#root")).toHaveCount(0);
  });
}

test("a draft saved on this device survives expiry and a fresh server login", async ({
  page,
  server,
  signIn,
}) => {
  await signIn();
  const panel = await compose(page, "Original");
  await saved(panel);
  const draft = new URL(page.url());
  expect(draft.searchParams.get("compose")).toBeTruthy();
  await server.mock("pass", { seconds: 7 * 86_400 });
  const subject = panel.getByRole("textbox", { name: "Subject" });
  await subject.fill("Still writing");
  await expect(page.getByTestId("instance-login")).toBeVisible();
  await expect(page.locator("input[name=next]")).toHaveValue(draft.pathname + draft.search);
  await expect(page.locator("#root")).toHaveCount(0);
  const { user, password } = await server.mock("admin");
  await page.locator("input[name=username]").fill(user);
  await page.locator("input[name=password]").fill(password);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(draft.href);
  await expect(subject).toHaveValue("Still writing");
  await saved(panel);
});

test("a suspended Inbox goes back through the server before displaying its screen", async ({
  page,
  server,
  signIn,
}) => {
  await signIn();
  await openInbox(page);
  // A suspended page gets no answers. One that came after the expiry would lead to the login by itself.
  await page.waitForLoadState("networkidle");
  await page.route("**/api/**", () => {});
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })),
  );
  await expect(page.locator("main")).toBeHidden();
  await server.mock("pass", { seconds: 7 * 86_400 });
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
  );
  await expect(page.getByTestId("instance-login")).toBeVisible();
  await expect(page.locator("#root")).toHaveCount(0);
});

test.describe("installed Inbox", () => {
  test.use({ serviceWorkers: "allow" });

  test("offline and expired reloads never restore the signed-in app", async ({
    page,
    server,
    context,
    signIn,
  }) => {
    await page.goto("/_/admin/instance/login");
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/_/inbox/sw.js", { scope: "/_/inbox/" });
    });
    await signIn();
    const manifest = await (await page.request.get("/_/inbox/manifest.webmanifest")).json();
    expect(manifest).toMatchObject({ start_url: "/_/inbox", id: "/_/inbox/", scope: "/_/" });
    await page.goto(manifest.start_url);
    await expect(page.getByRole("main")).toBeVisible();
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    await expect
      .poll(() =>
        page.evaluate(async () =>
          (await navigator.serviceWorker.getRegistrations()).map(({ scope }) => scope),
        ),
      )
      .toEqual([server.origin + "/_/inbox"]);
    expect(await page.evaluate(async () => (await navigator.serviceWorker.ready).scope)).toBe(
      server.origin + "/_/inbox",
    );
    const script = await page.locator('script[type="module"]').getAttribute("src");
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole("heading", { name: "You're offline" })).toBeVisible();
    await expect(page.locator("#root,script")).toHaveCount(0);
    expect(await page.evaluate(() => caches.keys())).toEqual([]);
    await context.setOffline(false);
    await page.getByRole("link", { name: "Try again" }).click();
    await expect(page.getByRole("main")).toBeVisible();
    await server.mock("pass", { seconds: 7 * 86_400 });
    await page.reload();
    await expect(page).toHaveURL(server.origin + "/_/admin/instance/login?next=%2F_%2Finbox");
    await expect(page.getByTestId("instance-login")).toBeVisible();
    await expect(page.locator("#root")).toHaveCount(0);
    expect(
      await page.evaluate(() =>
        performance
          .getEntriesByType("resource")
          .some(({ name }) => name.includes("/_/inbox/static/")),
      ),
    ).toBe(false);
    expect(await page.evaluate(async (file) => (await fetch(file)).status, script)).toBe(401);
  });
});

test("Reply still opens when the message loads during the click", async ({
  page,
  server,
  signIn,
}) => {
  await signIn();
  const { thread } = await server.mock("deliver", { slug: "main", id: "early@example.net" });
  const body = await hold(page, "**/document");
  await openInbox(page, `/main/t/${thread}`);
  await body.isAsked;
  const view = conversation(page);
  const answers = view.getByRole("group", { name: "Answer" });
  await answers.getByRole("button", { name: "Reply", exact: true }).hover();
  await page.mouse.down();
  body.release();
  await expect(view.locator("iframe")).toBeVisible();
  await expect(view.frameLocator("iframe").getByText("Hi there")).toBeVisible();
  await page.mouse.up();
  await expect(composer(page, "Reply").getByRole("textbox", { name: "Message" })).toBeFocused();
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
  const [{ uuid }] = (
    await (await page.request.get("/api/instance/inbox/projects/main/mailboxes")).json()
  ).data;
  const scopedUrl = (view, identity) =>
    `/main/${view}?` + new URLSearchParams({ mailbox: uuid, identity });
  await openInbox(page, "/main/inbox");
  const nav = page.getByRole("navigation", { name: "Mail", exact: true });
  const link = (name) => nav.getByRole("link", { name, exact: true });
  await expect(nav.getByRole("button", { name: /Domains and addresses/ })).toHaveCount(0);
  await openInbox(page, scopedUrl("inbox", "team@example.com"));
  await expect(page.getByRole("heading", { name: "Inbox Only team@example.com" })).toBeVisible();
  await expect(row(page, "Primary")).toBeVisible();
  await expect(row(page, "Invoice")).toHaveCount(0);
  await openInbox(page, scopedUrl("inbox", "@example.org"));
  await expect(row(page, "Invoice")).toBeVisible();
  await expect(row(page, "Offer")).toBeVisible();
  await expect(row(page, "Primary")).toHaveCount(0);
  await expect(row(page, "Elsewhere")).toHaveCount(0);
  await openInbox(page, scopedUrl("inbox", vip));
  await page.reload();
  await expect(page.getByRole("heading", { name: "Inbox " + vip })).toBeVisible();
  await expect(row(page, "Offer")).toBeVisible();
  await expect(row(page, "Invoice")).toHaveCount(0);
  await openInbox(page, scopedUrl("inbox", sales));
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
  await openInbox(page, scopedUrl("sent", vip));
  await expect(page.getByRole("heading", { name: "Sent " + vip })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Nothing sent yet" })).toBeVisible();
  await expect(row(page, "Receipt")).toHaveCount(0);
  await nav.getByRole("link", { name: /^Other/ }).click();
  await expect(row(page, "Elsewhere")).toBeVisible();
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
    const boxes = (
      await (await page.request.get("/api/instance/inbox/projects/main/mailboxes")).json()
    ).data;
    const second = boxes.find((box) => box.address === address);
    const query = new URLSearchParams({
      mailbox: second.uuid,
      ...(phone ? { identity: "info@example.org" } : {}),
    });
    await openInbox(page, "/main/inbox?" + query);
    const nav = page.getByRole("navigation", { name: "Mail", exact: true });
    const choose = async (name) => {
      if (phone) {
        await page.getByRole("button", { name: "Menu", exact: true }).click();
      }
      await nav.getByRole("link", { name, exact: true }).click();
    };
    await page
      .getByRole("navigation", { name: "Applications" })
      .getByRole("link", { name: "Settings", exact: true })
      .click();
    await page.getByRole("button", { name: "Edit " + address }).click();
    await page.getByRole("button", { name: "Delete mailbox" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete mailbox" }).click();
    await expect(page).toHaveURL(/\/settings\/mailboxes$/);
    await page.goBack();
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
  await expect(page.getByRole("heading", { name: "Sent " + alias })).toBeVisible();
  await context.setOffline(true);
  await page.goBack();
  await expect(row(page, "VIP offer")).toBeVisible();
  expect(new URL(page.url()).searchParams.toString()).toBe(query.toString());
  await context.setOffline(false);
  await expect(page.getByRole("heading", { name: "Inbox " + alias })).toBeVisible();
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

test("phone settings edits mailboxes with long domains without horizontal overflow", async ({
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
  await expect(nav.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: /Edit mailbox/ })).toHaveCount(0);
  expect(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page
    .getByRole("button", { name: "Close the menu" })
    .click({ position: { x: 340, y: 400 } });
  await expect(menu).toBeFocused();
  await page
    .getByRole("navigation", { name: "Applications" })
    .getByRole("link", { name: "Settings", exact: true })
    .click();
  await expect(page.getByText(alias)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(PHONE.width);
  await page.getByRole("button", { name: "Edit team@example.com" }).click();
  await expect(page.getByRole("textbox", { name: "Address 1" })).toHaveValue(alias);
  await page.getByRole("textbox", { name: "Address 1" }).fill("support@example.org");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(page.getByText("support@example.org")).toBeVisible();
  await expect(page.getByText(alias)).toHaveCount(0);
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
  const [{ uuid }] = (
    await (await page.request.get("/api/instance/inbox/projects/main/mailboxes")).json()
  ).data;
  await openInbox(page, "/main/sent?" + new URLSearchParams({ mailbox: uuid, identity: alias }));
  await expect(row(page, "ASCII 1")).toBeVisible();
  await expect(row(page, "Other 1")).toHaveCount(0);
  await expect(row(page, "Unicode 1")).toBeVisible();
  await expect(rows).toHaveCount(2);
  await page.setViewportSize(PHONE);
  await openInbox(
    page,
    "/main/sent?" + new URLSearchParams({ mailbox: uuid, identity: "@xn--bcher-kva.example" }),
  );
  const nav = page.getByRole("navigation", { name: "Mail", exact: true });
  const menu = page.getByRole("button", { name: "Menu", exact: true });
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

test("feature rail and simplified Inbox sidebar across desktop and mobile", async ({
  page,
  server,
  signIn,
}) => {
  await server.mock("deliver", { slug: "main", id: "rail-1@example.net", subject: "Rail check" });
  await signIn();

  // Desktop (1344x900)
  await page.setViewportSize({ width: 1344, height: 900 });
  await openInbox(page);
  const apps = page.getByRole("navigation", { name: "Applications" });
  const mailNav = page.getByRole("navigation", { name: "Mail", exact: true });
  await expect(mailNav.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  await expect(mailNav.getByRole("link", { name: "Owner only" })).toHaveCount(0);
  await expect(mailNav.getByRole("heading", { name: "Mailboxes" })).toHaveCount(0);
  await expect(page.getByLabel("Domain or address")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Keyboard shortcuts/ })).toHaveCount(0);
  await page.keyboard.press("?");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const inboxRail = await apps.boundingBox();
  expect(inboxRail.x).toBe(0);
  expect(Math.round(inboxRail.width)).toBe(64);
  expect(Math.round(inboxRail.height)).toBe(900);
  const inboxSidebar = await page.locator("aside").boundingBox();
  expect(Math.round(inboxSidebar.x)).toBe(64);
  await expect(apps.getByRole("link", { name: "Inbox" })).toHaveAttribute("aria-current", "page");
  await expect(apps.getByRole("link", { name: "Settings" })).not.toHaveAttribute("aria-current");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1344);

  // Inbox Settings highlights Settings on the rail
  await apps.getByRole("link", { name: "Settings" }).click();
  await expect(page).toHaveURL(`${server.origin}/_/inbox/_/settings/mailboxes`);
  await expect(apps.getByRole("link", { name: "Settings" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(apps.getByRole("link", { name: "Inbox" })).not.toHaveAttribute("aria-current");

  // Project Admin desktop: left rail + Projects link + zero layout jump vs Inbox
  await apps.getByRole("link", { name: "Admin" }).click();
  await expect(page).toHaveURL(`${server.origin}/_/admin`);
  const adminRail = await apps.boundingBox();
  expect(adminRail.x).toBe(0);
  expect(Math.round(adminRail.width)).toBe(64);
  const adminSidebar = await page.locator("aside[data-sidebar]").boundingBox();
  expect(Math.round(adminSidebar.x)).toBe(64);
  expect(Math.round(adminSidebar.width)).toBe(Math.round(inboxSidebar.width));
  await expect(apps.getByRole("link", { name: "Admin" })).toHaveAttribute("aria-current", "page");
  await expect(apps.getByRole("link", { name: "Projects" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1344);

  // Project Admin Settings highlights Settings on the rail
  await apps.getByRole("link", { name: "Settings" }).click();
  await expect(page).toHaveURL(`${server.origin}/_/admin/settings`);
  await expect(apps.getByRole("link", { name: "Settings" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(apps.getByRole("link", { name: "Admin" })).not.toHaveAttribute("aria-current");

  // Projects rail link jumps to Instance Projects (no duplicate Projects item on instance pages)
  await apps.getByRole("link", { name: "Projects" }).click();
  await expect(page).toHaveURL(`${server.origin}/_/admin/instance/projects`);
  await expect(apps.getByRole("link", { name: "Admin" })).toHaveAttribute("aria-current", "page");
  await expect(apps.getByRole("link", { name: "Projects" })).toHaveCount(0);
  await apps.getByRole("link", { name: "Settings" }).click();
  await expect(page).toHaveURL(`${server.origin}/_/admin/instance/settings`);
  await expect(apps.getByRole("link", { name: "Settings" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  // Mobile (390x844): bottom rail in Inbox and Admin, >= 44px touch targets, zero FAB overlap
  await page.setViewportSize(PHONE);
  await openInbox(page);
  const mobileInboxRail = await apps.boundingBox();
  expect(mobileInboxRail.x).toBe(0);
  expect(Math.round(mobileInboxRail.width)).toBe(PHONE.width);
  expect(Math.round(mobileInboxRail.y + mobileInboxRail.height)).toBe(PHONE.height);
  for (const link of await apps.getByRole("link").all()) {
    const rect = await link.boundingBox();
    expect(rect.width).toBeGreaterThanOrEqual(44);
    expect(rect.height).toBeGreaterThanOrEqual(44);
  }
  const fab = await page.getByRole("button", { name: "Compose" }).boundingBox();
  expect(fab.y + fab.height).toBeLessThanOrEqual(mobileInboxRail.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(PHONE.width);

  // Full-screen mobile thread hides the bottom rail
  await row(page, "Rail check").getByRole("link").click();
  await expect(conversation(page)).toBeVisible();
  await expect(apps).toBeHidden();
  await conversation(page).getByRole("button", { name: "Back to the list" }).click();
  await expect(apps).toBeVisible();

  // Mobile Admin: bottom rail, >= 44px touch targets, zero overflow
  await apps.getByRole("link", { name: "Admin" }).click();
  await expect(page).toHaveURL(`${server.origin}/_/admin`);
  const mobileAdminRail = await apps.boundingBox();
  expect(mobileAdminRail.x).toBe(0);
  expect(Math.round(mobileAdminRail.width)).toBe(PHONE.width);
  expect(Math.round(mobileAdminRail.y + mobileAdminRail.height)).toBe(PHONE.height);
  for (const link of await apps.getByRole("link").all()) {
    const rect = await link.boundingBox();
    expect(rect.width).toBeGreaterThanOrEqual(44);
    expect(rect.height).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(PHONE.width);
});
