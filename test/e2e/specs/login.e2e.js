// Adapted from the login and first-time setup cases of listmonk tests/specs/users.spec.js at
// 6fcd95f. D26 replaces upstream's public first-account form with provisioning instructions.
import { expect } from "@playwright/test";
import { ADMIN, BLANK_ORIGIN, PASSWORD, createUser, login, logout, test } from "../helpers.js";

test.describe("Login", () => {
  for (const root of ["/_/admin/instance", "/_/admin"]) {
    test(`three simultaneous first visits to ${root} leave every login form usable`, async ({
      context,
      page,
    }) => {
      const tabs = [page, await context.newPage(), await context.newPage()];
      const target = root === "/_/admin" ? root : root + "/projects";
      await Promise.all(tabs.map((tab, i) => tab.goto(`${target}?bookmark=${i}`)));
      for (const [i, tab] of tabs.entries()) {
        await tab.getByLabel("Username").fill(ADMIN.user);
        await tab.getByLabel("Password").fill(ADMIN.password);
        const reply = tab.waitForResponse((response) => response.request().method() === "POST");
        await tab.getByRole("button", { name: "Login" }).click();
        expect((await reply).status()).toBe(302);
        await expect(tab).toHaveURL(`${target}?bookmark=${i}`);
      }
    });

    test(`a bookmark opens the Appearance tab of ${root}/settings after sign-in`, async ({
      page,
    }) => {
      const target = `${root}/settings`;
      const query = "?source=bookmark";
      const fragment = "#tab=appearance";
      await page.goto(target + "/" + query + fragment);
      await expect(page.locator("input[name=next]")).toHaveValue(target + query);
      await page.getByLabel("Username").fill(ADMIN.user);
      await page.getByLabel("Password").fill(ADMIN.password);
      await page.getByRole("button", { name: "Login" }).click();
      await expect(page).toHaveURL(target + query + fragment);
      const appearance = page.getByRole("tab", { name: "Appearance", selected: true });
      await expect(appearance).toBeVisible();
      await page.reload();
      await expect(appearance).toBeVisible();
    });
  }

  test("old dashboard links and a login bookmark return to the signed-in page, including its query", async ({
    page,
    context,
  }) => {
    const query = "?q=A%2FB+%26+C&view=one&view=two";
    await page.goto("/_/admin/lists/" + query);
    await expect(page.locator("input[name=next]")).toHaveValue("/_/admin/lists" + query);
    const second = await context.newPage();
    await second.goto("/_/");
    await expect(second.getByLabel("Username")).toBeVisible();
    await second.close();
    await page.getByLabel("Username").fill(ADMIN.user);
    await page.getByLabel("Password").fill(ADMIN.password);
    await page.getByRole("button", { name: "Login" }).click();
    await expect(page).toHaveURL("/_/admin/lists" + query);
    await page.reload();
    await expect(page).toHaveURL("/_/admin/lists" + query);
    await page.getByRole("link", { name: "Dashboard" }).click();
    await expect(page).toHaveURL("/_/admin");
    for (const path of ["/_", "/_/", "/_/admin/", "/_/admin/login", "/_/admin/login/"]) {
      await page.goto(path);
      await expect(page).toHaveURL("/_/admin");
      await expect(page.getByTestId("stat-subscribers")).toBeVisible();
    }
    await page.goto("/_/admin/login/?" + new URLSearchParams({ next: "/_/admin/lists/" + query }));
    await expect(page).toHaveURL("/_/admin/lists" + query);
    await logout(page);
    await page.goto("/_/");
    await expect(page).toHaveURL("/_/admin/login?next=%2F_%2Fadmin");
    await expect(page.getByLabel("Username")).toBeVisible();
  });

  test("sends a page request to login and back to where it was going", async ({ page }) => {
    await page.goto("/_/admin/users");
    await expect(page).toHaveURL(/\/_\/admin\/login\?next=%2F_%2Fadmin%2Fusers$/);
    await page.getByLabel("Username").fill(ADMIN.user);
    await page.getByLabel("Password").fill(ADMIN.password);
    await page.getByRole("button", { name: "Login" }).click();
    await page.waitForURL("**/_/admin/users");
    await expect(page.getByTestId("user-row").first()).toBeVisible();
  });

  test("refuses a wrong password without saying which field was wrong", async ({ page }) => {
    await page.goto("/_/admin/login");
    await page.getByLabel("Username").fill(ADMIN.user);
    await page.getByLabel("Password").fill("not-the-password");
    await page.getByRole("button", { name: "Login" }).click();
    await expect(page.locator(".error")).toHaveText("Invalid login or password");
    await expect(page).toHaveURL(/\/_\/admin\/login/);
  });

  test("a user sees their name, can log out and is then out", async ({ page }) => {
    await login(page);
    const user = await createUser(page);
    await logout(page);

    await login(page, user.username, PASSWORD);
    await expect(page.locator(".user-label")).toHaveText(user.username);
    await logout(page);
    await page.goto("/_/admin");
    await expect(page).toHaveURL(/\/_\/admin\/login/);
  });

  test("navigation shows a role only what it can reach", async ({ page }) => {
    await login(page);
    const user = await createUser(page, ["campaigns:get", "templates:get"]);
    await logout(page);

    await login(page, user.username, PASSWORD);
    const nav = page.locator("aside nav");
    await page.goto("/_/admin/login/");
    await expect(page).toHaveURL("/_/admin");
    await expect(page.locator(".user-label")).toHaveText(user.username);
    await page.goto("/_/admin/instance/login/");
    await expect(page.getByTestId("instance-login")).toBeVisible();
    await page.goto("/_/admin/");
    await expect(nav.getByText("Campaigns", { exact: true })).toBeVisible();
    await expect(nav.getByText("Subscribers", { exact: true })).toHaveCount(0);
    await expect(nav.getByText("Users", { exact: true })).toHaveCount(0);
    await expect(nav.getByText("Settings", { exact: true })).toHaveCount(0);
    const denied = await page.goto("/_/admin/settings/");
    expect(denied.status()).toBe(403);
    await expect(page.getByRole("heading", { name: "Error" })).toBeVisible();
  });
});

test.describe("First-time setup", () => {
  test("a fresh install explains provisioning and offers no account claim", async ({ page }) => {
    await page.goto(`${BLANK_ORIGIN}/_/`);
    await expect(page).toHaveURL(`${BLANK_ORIGIN}/_/admin/login?next=%2F_%2Fadmin`);
    await expect(page.getByText("IGLO_EMAIL_ADMIN_USER")).toBeVisible();
    await expect(page.locator("input[name=email]")).toHaveCount(0);
    await expect(page.locator("input[name=password2]")).toHaveCount(0);
    await page.getByLabel("Username").fill("claim-this-install");
    await page.getByLabel("Password").fill("claim-this-password");
    await page.getByRole("button", { name: "Login" }).click();
    await expect(page.locator(".error")).toHaveText("Invalid login or password");
  });
});
