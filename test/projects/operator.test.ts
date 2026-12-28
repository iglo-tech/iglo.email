// The operator's bookmarks and the two sign-in forms on a real instance (D215).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { must } from "@/invariant";
import { instanceLogin } from "@/test/projects/admin-fixture";
import { logIn, projectOnly, request, sessionHeaders } from "@/test/projects/fixture";
import { createProject, openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
import type { LifecycleFixture } from "@/test/projects/lifecycle-fixture";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";

const other = "other.example.test";
const query = "?q=A%2FB+%26+C&view=one&view=two";
const admin = "/_/admin";
const instance = "/_/admin/instance";
const inbox = "/_/inbox";
let f: LifecycleFixture;
let both: string;

beforeAll(async () => {
  f = await openLifecycle(new TestClock());
  await createProject(f, { slug: "other", name: "Other", hostname: other });
  both = (await logIn(f.port, PRIMARY, f.admin)).cookie;
});
afterAll(() => f.close());

const visit = (path: string, cookie = "", host = PRIMARY) =>
  request(f.port, host, path, { headers: { cookie } });
const destination = (response: Response) => {
  expect(response.status).toBeGreaterThanOrEqual(300);
  expect(response.status).toBeLessThan(400);
  expect(response.headers.get("cache-control")).toContain("no-store");
  return must(response.headers.get("location"), "redirect target");
};

test("the operator root and trailing slashes lead to the same dashboard or its login", async () => {
  for (const host of [PRIMARY, other]) {
    const signedIn = host === PRIMARY ? both : (await logIn(f.port, host, f.admin)).cookie;
    for (const cookie of ["", signedIn]) {
      expect(destination(await visit("/_/" + query, cookie, host))).toBe("/_" + query);
      expect(destination(await visit("/_" + query, cookie, host))).toBe(admin + query);
      for (const path of [
        admin,
        admin + "/lists",
        admin + "/login",
        admin + "/forgot",
        admin + "/reset",
      ]) {
        expect(destination(await visit(path + "//" + query, cookie, host))).toBe(path + query);
      }
    }
    const login = new URL(destination(await visit(admin + query, "", host)), "http://" + host);
    expect(login.pathname).toBe(admin + "/login");
    expect(login.searchParams.get("next")).toBe(admin + query);
    const dashboard = await visit(admin + query, signedIn, host);
    expect(dashboard.status).toBe(200);
    expect(await dashboard.text()).toContain("<title>Dashboard - ");
    expect(destination(await visit(admin + "/login", signedIn, host))).toBe(admin);
  }
  for (const path of [
    instance,
    instance + "/login",
    instance + "/projects",
    instance + "/account",
  ]) {
    expect(destination(await visit(path + "/" + query, both))).toBe(path + query);
  }
  expect(destination(await visit(instance + query, both))).toBe(instance + "/projects" + query);
});

test("an active login skips the matching form without issuing a nonce or changing sessions", async () => {
  for (const [path, home, deep] of [
    [admin + "/login", admin, admin + "/lists"],
    [instance + "/login", instance + "/projects", inbox + "/other/inbox"],
  ] as const) {
    for (const [next, expected] of [
      ["", home],
      [path + "/", home],
      [path + "/twofa", home],
      ["//outside.example.test/", home],
      ["/%5Coutside.example.test", home],
      [deep + "/" + query, deep + query],
    ] as const) {
      const response = await visit(path + "?" + new URLSearchParams({ next }), both);
      expect(destination(response)).toBe(expected);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await response.text()).toBe("");
    }
    for (const cookie of ["", `session=${"x".repeat(43)}; instance_session=${"y".repeat(43)}`]) {
      const login = await visit(path, cookie);
      expect(login.status).toBe(200);
      expect(await login.text()).toContain('name="nonce"');
    }
    const stale = await visit(
      path + "/twofa?" + new URLSearchParams({ token: "expired", next: deep + "/" + query }),
      both,
    );
    expect(destination(stale)).toBe(deep + query);
  }
  expect((await visit(admin + "/forgot", both)).status).toBe(200);
  expect((await visit(admin + "/reset?token=expired", both)).status).toBe(400);
});

test("the login in the first tab still works after a second tab lands on login", async () => {
  for (const root of [admin, instance]) {
    const path = root + "/login";
    const first = await visit(path);
    const field = /name="nonce" value="([^"]+)"/.exec(await first.text())?.[1] ?? "";
    const firstCookie = first.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    const second = await visit(path, firstCookie);
    const current = second.headers.getSetCookie()[0]?.split(";")[0] ?? firstCookie;
    const foreign = (await visit(path)).headers.getSetCookie()[0]?.split(";")[0] ?? "";
    const submit = (cookie: string, nonce: string) =>
      request(f.port, PRIMARY, path, {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          username: f.admin.user,
          password: f.admin.password,
          next: root + query,
          nonce,
        }).toString(),
      });
    expect((await submit(foreign, field)).status).toBe(403);
    expect((await submit("", field)).status).toBe(403);
    expect((await submit(current, "wrong")).status).toBe(403);
    expect(destination(await submit(current, field))).toBe(root + query);
  }
});

test("the instance session alone can return to the primary, never to a different project by cookie", async () => {
  const cookie = f.operator.cookie;
  expect(destination(await visit(instance + "/login", cookie))).toBe(instance + "/projects");
  expect((await visit(admin + "/login", cookie, other)).status).toBe(200);
  expect((await visit("/api/profile", cookie)).status).toBe(403);
  const next = admin + "/lists" + query;
  const login = await visit(admin + "/login?" + new URLSearchParams({ next }), cookie);
  expect(destination(login)).toBe(instance + "/open/main?" + new URLSearchParams({ next }));
  expect(await login.text()).not.toContain('name="password"');
});

test("a project-only login, including a Super Admin, never grants instance access", async () => {
  const owner = await logIn(f.port, PRIMARY, f.admin);
  const credentials = { user: "project-admin", password: "example-project-password" };
  const created = await request(f.port, PRIMARY, "/api/users", {
    method: "POST",
    headers: sessionHeaders(owner),
    body: JSON.stringify({
      username: credentials.user,
      email: "project-admin@example.test",
      type: "user",
      status: "enabled",
      password_login: true,
      password: credentials.password,
      user_role_id: 1,
    }),
  });
  expect(created.status).toBe(200);
  const project = await logIn(f.port, PRIMARY, credentials);
  const profile = await visit("/api/profile", project.cookie);
  const { data } = await readJson<{ data: { id: number } }>(profile);
  for (const [cookie, status] of [
    [project.cookie, 200],
    [both, 412],
    ["", 307],
  ] as const) {
    const check = await request(f.port, PRIMARY, admin + "/lists/new", {
      method: "HEAD",
      headers: { cookie, "X-Iglo-Email-Page-User": String(data.id) },
    });
    expect(check.status).toBe(status);
  }
  for (const { cookie } of [project, projectOnly(owner)]) {
    expect(destination(await visit(admin + "/login", cookie))).toBe(admin);
    expect((await visit(instance + "/login", cookie)).status).toBe(200);
    expect((await visit("/api/instance/account", cookie)).status).toBe(401);
  }
  expect(await (await visit(admin, project.cookie)).text()).not.toContain(
    'aria-label="Applications"',
  );
});

test("only operator pages redirect a trailing slash", async () => {
  for (const path of [
    "/api/profile/",
    "/api/instance/account/",
    "/health/",
    "/webhooks/service/ses/",
    "/subscription/form/",
    "/public/static/style.css/",
    "/_/admin/static/style.css/",
    "/_/admin/custom.js/",
    "/_/administrator/",
    "/_/inbox-extra/",
    "/_/other/",
  ]) {
    const response = await visit(path, both);
    expect([path, response.status, response.headers.get("location")]).toEqual([path, 404, null]);
  }
  const head = await request(f.port, PRIMARY, admin + "/lists/" + query, { method: "HEAD" });
  expect(destination(head)).toBe(admin + "/lists" + query);
  const post = await request(f.port, PRIMARY, admin + "/login/", {
    method: "POST",
    headers: sessionHeaders(await logIn(f.port, PRIMARY, f.admin)),
  });
  expect([post.status, post.headers.get("location")]).toEqual([404, null]);
});

test("document probes follow the page's login decision and leave the browser cookies alone", async () => {
  for (const cookie of ["", both]) {
    for (const path of [
      admin,
      admin + "/login",
      admin + "/lists",
      instance + "/login",
      instance + "/projects",
    ]) {
      const get = await visit(path + query, cookie);
      const head = await request(f.port, PRIMARY, path + query, {
        method: "HEAD",
        headers: { cookie },
      });
      expect([path, head.status, head.headers.get("location")]).toEqual([
        path,
        get.status,
        get.headers.get("location"),
      ]);
      expect(head.headers.getSetCookie()).toEqual([]);
      expect(await head.text()).toBe("");
    }
  }
  const action = await request(f.port, PRIMARY, instance + "/open/main", {
    method: "HEAD",
    headers: { cookie: both },
  });
  expect(action.status).toBe(404);
  expect(action.headers.get("location")).toBeNull();
});

test("an expired session sees both login forms again", async () => {
  const clock = new TestClock();
  const fresh = await openLifecycle(clock);
  try {
    const { response } = await instanceLogin(fresh.port, PRIMARY, fresh.admin, {
      next: admin + "/lists/" + query,
    });
    expect(destination(response)).toBe(admin + "/lists" + query);
    const { cookie } = await logIn(fresh.port, PRIMARY, fresh.admin);
    clock.advance(7 * 86_400 * 1000);
    for (const path of [admin + "/login", instance + "/login"]) {
      const login = await request(fresh.port, PRIMARY, path, { headers: { cookie } });
      expect(login.status).toBe(200);
      expect(await login.text()).toContain('name="nonce"');
    }
  } finally {
    await fresh.close();
  }
});
