import { afterAll, beforeAll, expect, test } from "bun:test";
import { admin, api, get, login, userWith } from "@/test/admin/support";
import type { Fixture } from "@/test/admin/support";
import { startUserFixture } from "@/test/users/fixture";
import { readJson } from "@/test/read-body";

let f: Fixture;
let cookie = "";
beforeAll(async () => {
  f = await startUserFixture();
  cookie = (await login(f, admin.user, admin.password)).cookie;
});
afterAll(() => f.close());

test("a page request without a session goes to login and names its way back", async () => {
  for (const [path, next] of [
    ["/_/admin", "%2F_%2Fadmin"],
    ["/_/admin/lists?status=archived", "%2F_%2Fadmin%2Flists%3Fstatus%3Darchived"],
    ["/_/admin/no-such-view", "%2F_%2Fadmin%2Fno-such-view"],
  ] as const) {
    const response = await get(f, path);
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`/_/admin/login?next=${next}`);
  }
  const stale = await get(f, "/_/admin", `session=${"x".repeat(43)}`);
  expect(stale.status).toBe(307);
});

test("the dashboard renders the upstream shell without caching", async () => {
  const response = await get(f, "/_/admin", cookie);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toBe("text/html; charset=UTF-8");
  const html = await response.text();
  expect(html).toStartWith("<!DOCTYPE html>");
  expect(html).toContain("<title>Dashboard - ");
  expect(html).toContain('x-data="dashboardView"');
  expect(html).toContain("/_/admin/static/js/views/dashboard.js?v=");
  expect(html).toContain('href="/_/admin/user/profile"');
  expect(html).toContain('<a href="/_/admin" aria-current="page">');
  expect(html).toContain('"globals.terms.draft":"Draft"');
});

test("the dashboard shows campaign activity without host or process statistics", async () => {
  const limited = await userWith(f, cookie, "campaign-reader", ["campaigns:get"]);
  for (const session of [cookie, limited]) {
    const response = await get(f, "/_/admin", session);
    expect(response.status).toBe(200);
    const html = await response.text();
    for (const stat of ["lists", "subscribers", "campaigns", "messages"]) {
      expect(html).toContain(`data-testid="stat-${stat}"`);
    }
    for (const title of ["Recent campaigns", "Campaign views", "Link clicks"]) {
      expect(html).toContain(title);
    }
    expect(html.includes('href="/_/admin/sends?status=sent"')).toBe(session === cookie);
    expect(html).not.toContain('data-testid="system"');
    for (const label of ["Uptime", "App memory", "System memory", "CPU load", "CPU cores"]) {
      expect(html).not.toContain(label);
    }
  }
});

test("navigation is filtered by permission and a denied view says why", async () => {
  const everything = await (await get(f, "/_/admin", cookie)).text();
  for (const path of ["/_/admin/subscribers", "/_/admin/users", "/_/admin/settings/maintenance"]) {
    expect(everything).toContain(`href="${path}"`);
  }
  const limited = await userWith(f, cookie, "limited-nav", ["campaigns:get"]);
  const page = await (await get(f, "/_/admin", limited)).text();
  const html = page.slice(page.indexOf("<nav>"), page.indexOf("</nav>"));
  expect(html).toContain('href="/_/admin/campaigns"');
  expect(html).not.toContain('href="/_/admin/campaigns/new"');
  expect(html).not.toContain('href="/_/admin/subscribers"');
  expect(html).not.toContain('href="/_/admin/users"');
  expect(html).not.toContain('href="/_/admin/settings');
  const denied = await get(f, "/_/admin/settings", limited);
  expect(denied.status).toBe(403);
  expect(await denied.text()).toContain("settings:get");
  expect((await get(f, "/_/admin/lists/analytics", limited)).status).toBe(200);
});

test("every navigation link answers", async () => {
  const html = await (await get(f, "/_/admin", cookie)).text();
  const nav = html.slice(html.indexOf("<nav>"), html.indexOf("</nav>"));
  const links = [...nav.matchAll(/href="(\/_\/admin[^"]*)"/g)].map((match) => match[1]!);
  expect(links.length).toBeGreaterThan(15);
  for (const link of links) {
    const response = await get(f, link.replaceAll("&amp;", "&"), cookie);
    expect(response.status).toBe(200);
  }
});

test("an unknown admin path is the admin error page, and assets still resolve", async () => {
  const missing = await get(f, "/_/admin/no-such-view", cookie);
  expect(missing.status).toBe(404);
  const html = await missing.text();
  expect(html).toContain("404 page not found");
  expect(html).toContain("/_/admin/static/oat.min.css");
  expect((await get(f, "/_/admin/static/style.css")).status).toBe(200);
  expect((await get(f, "/not-admin")).status).toBe(404);
  expect(await (await get(f, "/not-admin")).text()).not.toContain("404 page not found");
});

test("a stored site name reaches the page escaped", async () => {
  const settings = await readJson<{ data: Record<string, unknown> }>(
    await get(f, "/api/settings", cookie),
  );
  const hostile = '</title><script>globalThis.injected=1</script>"';
  const saved = await api(f, cookie, "/api/settings", "PUT", {
    ...settings.data,
    "app.site_name": hostile,
  });
  expect(saved.status).toBe(200);
  const html = await (await get(f, "/_/admin", cookie)).text();
  expect(html).not.toContain("<script>globalThis.injected");
  expect(html).toContain("&lt;/title&gt;&lt;script&gt;");
});

test("a path that only begins like /_/admin is not an admin path", async () => {
  const response = await get(f, "/administrator", cookie);
  expect(response.status).toBe(404);
  expect(await response.text()).not.toContain("404 page not found");
});

test("the profile page offers a session user the second factor", async () => {
  const html = await (await get(f, "/_/admin/user/profile", cookie)).text();
  expect(html).toContain('x-data="profileView"');
  expect(html).toContain("Enable 2FA for additional security");
  expect(html).toContain('"user_id":"1"');
});
