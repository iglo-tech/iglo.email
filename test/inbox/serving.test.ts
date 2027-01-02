// B192f: `/_/inbox` from the instance (docs/design/16-inbox.md, section 8): who gets the app, who is
// sent elsewhere, and the compressed files.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { must } from "@/invariant";
import { takesGzip } from "@/server/assets";
import { instanceLogin } from "@/test/projects/admin-fixture";
import { logIn, projectOnly, request } from "@/test/projects/fixture";
import { createProject, PRIMARY } from "@/test/projects/lifecycle-fixture";
import { OTHER, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";

let f: Wired;
beforeAll(async () => {
  f = await wired();
});
afterAll(() => f.close());

const visit = (path: string, init: BunFetchRequestInit = {}, host = PRIMARY) =>
  request(f.port, host, path, { redirect: "manual", ...init });
const signedIn = (init: RequestInit = {}): RequestInit => ({
  ...init,
  headers: { cookie: f.operator.cookie, ...asRecord(init.headers) },
});
const asRecord = (headers: RequestInit["headers"]) =>
  Object.fromEntries(new Headers(headers).entries());
const where = (response: Response) => [response.status, response.headers.get("location")];

test("operator pages and assets are served only below the proxy prefix", async () => {
  for (const path of [
    "/admin",
    "/admin/login",
    "/admin/instance/login",
    "/admin/forgot",
    "/admin/reset",
    "/admin/static/style.css",
    "/inbox/",
    "/inbox/sw.js",
    "/inbox/manifest.webmanifest",
  ]) {
    expect([path, (await visit(path, signedIn())).status]).toEqual([path, 404]);
  }
  for (const path of ["/_/admin/login", "/_/admin/instance/login", "/_/admin/forgot"]) {
    const response = await visit(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await response.text();
    expect(html).toContain('href="/_/admin/static/auth/style.css?');
    expect(html).toContain('action="/_/admin/');
  }
  const manifest = await visit("/_/inbox/manifest.webmanifest");
  expect(await manifest.json()).toMatchObject({
    scope: "/_/",
    start_url: "/_/inbox",
    id: "/_/inbox/",
    name: "iglo.email",
    short_name: "iglo.email",
  });
});

test("one primary admin login opens all three surfaces with app navigation", async () => {
  const { cookie } = await logIn(f.port, PRIMARY, f.admin);
  for (const [path, expectProjects, expectSettingsHref, settingsActive] of [
    ["/_/admin", true, "/_/admin/settings", false],
    ["/_/admin/settings", true, "/_/admin/settings", true],
    ["/_/admin/instance/projects", false, "/_/admin/instance/settings", false],
    ["/_/admin/instance/settings", false, "/_/admin/instance/settings", true],
  ] as const) {
    const page = await visit(path, { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("/_/admin/static/app-rail.css?v=");
    expect(html).toContain('class="app-rail" aria-label="Applications"');
    const rail = html.slice(
      html.indexOf('<nav class="app-rail"'),
      html.indexOf("</nav>", html.indexOf('<nav class="app-rail"')),
    );
    expect(rail).toContain('href="/_/inbox"');
    expect(rail).toContain('href="/_/admin"');
    expect(rail.includes("<span>Projects</span>")).toBe(expectProjects);
    expect(rail).toContain(`href="${expectSettingsHref}"`);
    expect(rail.includes(`href="${expectSettingsHref}" aria-current="page"`)).toBe(settingsActive);
    expect(rail.includes('href="/_/admin" aria-current="page"')).toBe(!settingsActive);
  }
  expect((await visit("/_/inbox", { headers: { cookie } })).status).toBe(200);
});

test("with a session every path under /_/inbox/ is the app's page", async () => {
  for (const path of ["/_/inbox", "/_/inbox/main/inbox", "/_/inbox/main/t/unknown?compose=reply"]) {
    const page = await visit(path, signedIn());
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await page.text()).toContain("/_/inbox/static/main-");
  }
  for (const path of ["/_/inbox", "/_/inbox/main/inbox", "/_/inbox/_/settings/mailboxes"]) {
    for (const init of [{}, signedIn(), signedIn({ method: "HEAD" })]) {
      expect(where(await visit(path + "/?q=a%2Fb&x=1", init))).toEqual([
        308,
        path + "?q=a%2Fb&x=1",
      ]);
    }
  }
  const post = await visit("/_/inbox/main/inbox", signedIn({ method: "POST" }));
  expect([post.status, post.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
});

test("without a session a page leads to the sign-in, which comes back to it", async () => {
  const path = "/_/inbox/main/t/0b0e?compose=reply&q=from%3Aana";
  const ended = { headers: { cookie: `instance_session=${"a".repeat(43)}` } };
  const { cookie } = projectOnly(await logIn(f.port, PRIMARY, f.admin));
  const header = signedIn({ headers: { authorization: "Bearer ignored" } });
  for (const init of [{}, ended, { headers: { cookie } }, header, { method: "HEAD" }]) {
    const answer = await visit(path, init);
    const location = must(answer.headers.get("location"), "location");
    expect(answer.status).toBe(302);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    const url = new URL(location, "http://instance.example.test");
    expect(url.pathname).toBe("/_/admin/instance/login");
    expect(url.searchParams.get("next")).toBe(path);
  }
  const { response } = await instanceLogin(f.port, PRIMARY, f.admin, { next: path });
  expect(where(response)).toEqual([302, path]);
});

test("installation and worker updates work without a session, but private bundles require it", async () => {
  const page = await (await visit("/_/inbox", signedIn())).text();
  expect(page).toContain('<meta name="apple-mobile-web-app-title" content="iglo.email" />');
  const files = page.match(/\/_\/inbox\/static\/[^"]+/g) ?? [];
  const icons = files.filter((path) => path.endsWith(".png"));
  const bundles = files.filter((path) => /\.(js|css)$/.test(path));
  expect(icons.length).toBeGreaterThan(0);
  expect(bundles.length).toBeGreaterThan(1);
  for (const path of ["/_/inbox/sw.js", "/_/inbox/manifest.webmanifest", ...icons]) {
    const answer = await visit(path);
    expect([path, answer.status]).toEqual([path, 200]);
    expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
    expect(answer.headers.get("cache-control")).toBe(
      path.startsWith("/_/inbox/static/") ? "public, max-age=31536000, immutable" : "no-cache",
    );
  }
  expect((await visit("/_/inbox/sw.js")).headers.get("service-worker-allowed")).toBe("/_/inbox");
  const project = projectOnly(await logIn(f.port, PRIMARY, f.admin));
  for (const path of bundles) {
    for (const method of ["GET", "HEAD"]) {
      const allowed = await visit(path, signedIn({ method }));
      expect(allowed.status).toBe(200);
      expect(allowed.headers.get("cache-control")).toContain("no-store");
      const header = signedIn({ method, headers: { authorization: "Bearer ignored" } });
      expect((await visit(path, header)).status).toBe(401);
      for (const cookie of [
        "",
        project.cookie,
        "instance_csrf=present",
        `instance_session=${"x".repeat(43)}`,
      ]) {
        const denied = await visit(path, { method, headers: { cookie } });
        expect(denied.status).toBe(401);
        expect(denied.headers.get("cache-control")).toContain("no-store");
        expect(await denied.text()).toBe("");
      }
      expect((await visit(path.replace(".", "%2E"), { method })).status).toBe(401);
    }
  }
  expect((await visit("/_/inbox/static/none.js")).status).toBe(404);
  expect((await visit(bundles[0] + "/", signedIn())).status).toBe(404);
});

test("the page, the manifest and the worker have no second address", async () => {
  for (const name of ["index.html", "sw.js", "manifest.webmanifest"]) {
    for (const path of [
      `/_/inbox/static/${name}`,
      `/_/inbox/static/${name.replace(".", "%2E")}`,
      `/_/inbox/static//${name}`,
      `/_/inbox/static/x/%2e%2e/${name}`,
      `/_/inbox/static/..%2f..%2F_%2Finbox-fixed/static/${name}`,
      `/inbox-fixed/static/${name}`,
    ]) {
      const answer = await visit(path);
      expect([path, answer.status === 200]).toEqual([path, false]);
    }
  }
});

test("a project may be called static", async () => {
  await createProject(f, { slug: "static", name: "Static", hostname: "static.example.test" });
  expect(where(await visit("/_/inbox", {}, "static.example.test"))).toEqual([
    302,
    `http://${PRIMARY}/_/inbox/static`,
  ]);
  const thread = "/_/inbox/static/t/5eed0000-0000-4000-8000-000000000001";
  expect(where(await visit("/_/inbox/static/", signedIn()))).toEqual([308, "/_/inbox/static"]);
  for (const path of ["/_/inbox/static", "/_/inbox/static/inbox", thread]) {
    const page = await visit(path, signedIn());
    expect([path, page.status]).toEqual([path, 200]);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect((await visit(path)).headers.get("location")).toStartWith("/_/admin/instance/login?");
  }
});

test("a project's own host leads to its mail on the instance host", async () => {
  for (const path of ["/_/inbox", "/_/inbox/", "/_/inbox/main/t/0b0e", "/_/inbox/sw.js"]) {
    expect(where(await visit(path, signedIn(), OTHER))).toEqual([
      302,
      `http://${PRIMARY}/_/inbox/other`,
    ]);
  }
  const query = "?compose=other%2F123&q=word+two";
  for (const path of ["/_/inbox/other", "/_/inbox/other/t/0b0e"]) {
    expect(where(await visit(path + "/" + query, {}, OTHER))).toEqual([
      302,
      `http://${PRIMARY}${path}${query}`,
    ]);
  }
});

test("off, nothing under /_/inbox is there, whoever asks", async () => {
  await f.settings({ "inbox.enabled": false });
  for (const host of [PRIMARY, OTHER]) {
    for (const path of ["/_/inbox", "/_/inbox/", "/_/inbox/main/inbox", "/_/inbox/sw.js"]) {
      expect((await visit(path, signedIn(), host)).status).toBe(404);
      expect((await visit(path, {}, host)).status).toBe(404);
    }
  }
  await f.settings({ "inbox.enabled": true });
  expect((await visit("/_/inbox", signedIn())).status).toBe(200);
});

test("scripts and styles go out compressed to a client that takes gzip", async () => {
  const page = await (await visit("/_/inbox", signedIn())).text();
  const script = must(/\/_\/inbox\/static\/main-[^"]+\.js/.exec(page)?.[0], "script");
  for (const path of [script, "/_/inbox/sw.js", "/_/admin/static/oat.min.css"]) {
    const get = (coding: string, method = "GET") =>
      visit(path, {
        ...signedIn({ method, headers: { "accept-encoding": coding } }),
        decompress: false,
      });
    const plain = await get("identity");
    const packed = await get("br, gzip;q=0.5");
    const body = new Uint8Array(await packed.arrayBuffer());
    const whole = new Uint8Array(await plain.arrayBuffer());
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(packed.headers.get("content-encoding")).toBe("gzip");
    expect(packed.headers.get("content-type")).toBe(plain.headers.get("content-type"));
    expect([plain.headers.get("vary"), packed.headers.get("vary")]).toEqual([
      "Accept-Encoding",
      "Accept-Encoding",
    ]);
    expect(body.byteLength).toBeLessThan(whole.byteLength * 0.6);
    expect(Buffer.from(Bun.gunzipSync(body)).equals(whole)).toBe(true);
    const head = await get("gzip", "HEAD");
    expect(head.headers.get("content-length")).toBe(String(body.byteLength));
    expect(head.headers.get("content-encoding")).toBe("gzip");
  }
});

test.each([
  [null, false],
  ["", false],
  ["gzip", true],
  ["GZIP ; Q=0.1", true],
  ["br, *", true],
  ["*;q=0", false],
  ["gzip;q=0, *", false],
  ["gzip;q=0.000", false],
  ["br, zstd", false],
  ["gzip;q=nonsense", false],
])("Accept-Encoding %p takes gzip: %p", (header, takes) => {
  expect(takesGzip(header)).toBe(takes);
});
