// The real instance gives each editor its own settings and a clock we can move past expiry.
import { createUser, login, logout, makeList, ok, PASSWORD } from "../helpers.js";
import { expect, PHONE, test } from "../inbox-helpers.js";

test.use({ script: "test/inbox/real-server.ts" });

test.beforeEach(async ({ page, server }) => {
  const { user, password } = await server.mock("admin");
  await login(page, user, password);
});

const paused = (page) => page.getByRole("dialog", { name: "Sign in to resume editing" });
const badge = (page, tag) => page.locator("ot-taginput .badge").filter({ hasText: tag });

async function remove(page, tag) {
  await badge(page, tag).hover();
  await page.getByRole("button", { name: `Remove ${tag}`, exact: true }).click();
  await expect(badge(page, tag)).toHaveCount(0);
}

async function openList(page) {
  const list = await ok(page, "/api/lists", "POST", {
    name: "Newsletter",
    type: "private",
    optin: "single",
    tags: ["keep", "pending"],
  });
  await page.goto(`/_/admin/lists/${list.id}/edit`);
  await expect(badge(page, "pending")).toBeVisible();
  return `/api/lists/${list.id}`;
}

async function resume(page, other, server) {
  const { user, password } = await server.mock("admin");
  await login(other, user, password);
  await paused(page).getByRole("button", { name: "Resume editing" }).click();
  await expect(paused(page)).toHaveCount(0);
}

function watchPuts(page) {
  const paths = [];
  page.on("request", (r) => {
    if (r.method() === "PUT") {
      paths.push(new URL(r.url()).pathname);
    }
  });
  return paths;
}

async function save(page, path) {
  const response = page.waitForResponse(
    (r) => r.url().endsWith(path) && r.request().method() === "PUT",
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  return response;
}

async function checkListSave(page, path) {
  await expect(badge(page, "keep")).toBeVisible();
  await expect(badge(page, "pending")).toHaveCount(0);
  expect((await ok(page, path)).tags).toEqual(["keep", "pending"]);
  const reload = page.waitForEvent("load");
  expect((await save(page, path)).status()).toBe(200);
  await reload;
  expect((await ok(page, path)).tags).toEqual(["keep"]);
}

test("clicking only a tag's remove button preserves the edit for the original account", async ({
  page,
  context,
  server,
}) => {
  const second = await createUser(page);
  const other = await context.newPage();
  const path = await openList(page);
  const puts = watchPuts(page);
  await remove(page, "pending");
  await logout(other);
  const dialog = paused(page);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await login(other, second.username, PASSWORD);
  await dialog.getByRole("button", { name: "Resume editing" }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await logout(other);
  await resume(page, other, server);
  expect(puts).toEqual([]);
  await checkListSave(page, path);
});

test.describe("on a phone", () => {
  test.use({ contextOptions: { viewport: PHONE, hasTouch: true, reducedMotion: "reduce" } });

  test("Backspace removes a tag and tapping outside the dialog cannot reveal the form", async ({
    page,
    context,
    server,
  }) => {
    const other = await context.newPage();
    const path = await openList(page);
    await page.getByPlaceholder("Tags").press("Backspace");
    await expect(badge(page, "pending")).toHaveCount(0);
    await logout(other);
    await expect(paused(page)).toBeVisible();
    await page.touchscreen.tap(6, 6);
    await expect(paused(page)).toBeVisible();
    await resume(page, other, server);
    await checkListSave(page, path);
  });
});

test("an expired list update keeps the removed tag off the form and never replays the PUT", async ({
  page,
  context,
  server,
}) => {
  const path = await openList(page);
  const puts = watchPuts(page);
  await remove(page, "pending");
  await server.mock("pass", { seconds: 7 * 86_400 });
  expect((await save(page, path)).status()).toBe(403);
  await expect(paused(page)).toBeVisible();
  await resume(page, await context.newPage(), server);
  expect(puts).toEqual([path]);
  await checkListSave(page, path);
  expect(puts).toEqual([path, path]);
});

test("removing only a Media uploads extension waits for sign-in and an explicit save", async ({
  page,
  context,
  server,
}) => {
  await page.goto("/_/admin/settings#tab=media");
  const other = await context.newPage();
  const puts = watchPuts(page);
  await remove(page, "gif");
  await logout(other);
  await expect(paused(page)).toBeVisible();
  await resume(page, other, server);
  await expect(badge(page, "gif")).toHaveCount(0);
  const extensions = async () => (await ok(page, "/api/settings"))["upload.extensions"];
  expect(await extensions()).toContain("gif");
  expect(puts).toEqual([]);
  expect((await save(page, "/api/settings")).status()).toBe(200);
  expect(await extensions()).not.toContain("gif");
});

test("a paused campaign ignores Save shortcuts until the original account resumes", async ({
  page,
  context,
  server,
}) => {
  const second = await createUser(page);
  const other = await context.newPage();
  const keep = await makeList(page, "Regular");
  const extra = await makeList(page, "Extra");
  const campaign = await ok(page, "/api/campaigns", "POST", {
    name: "Newsletter",
    subject: "News",
    type: "regular",
    content_type: "html",
    body: "<p>News</p>",
    lists: [keep.id, extra.id],
  });
  const path = `/api/campaigns/${campaign.id}`;
  await page.goto(`/_/admin/campaigns/${campaign.id}`);
  const puts = watchPuts(page);
  await remove(page, extra.name);
  await logout(other);
  const dialog = paused(page);
  await expect(dialog).toBeVisible();
  await login(other, second.username, PASSWORD);
  await dialog.getByRole("button", { name: "Resume editing" }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await page.keyboard.press("Control+s");
  await page.keyboard.press("Meta+s");
  await logout(other);
  await resume(page, other, server);
  await expect(badge(page, keep.name)).toBeVisible();
  await expect(badge(page, extra.name)).toHaveCount(0);
  expect(puts).toEqual([]);
  expect((await ok(page, path)).lists).toHaveLength(2);
  const saved = page.waitForResponse(
    (r) => r.url().endsWith(path) && r.request().method() === "PUT",
  );
  await page.keyboard.press("Control+s");
  expect((await saved).status()).toBe(200);
  expect((await ok(page, path)).lists.map((list) => list.id)).toEqual([keep.id]);
});

test("loading saved tags without editing leaves the editor free to reload on logout", async ({
  page,
  context,
}) => {
  await openList(page);
  const settings = await context.newPage();
  await settings.goto("/_/admin/settings#tab=media");
  await expect(badge(settings, "gif")).toBeVisible();
  await logout(await context.newPage());
  for (const editor of [page, settings]) {
    await expect(editor.getByLabel("Username")).toBeVisible();
    await expect(paused(editor)).toHaveCount(0);
  }
});
