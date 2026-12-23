// B192f: `/inbox/` from the instance (docs/design/16-inbox.md, section 8): who gets the app, who is
// sent elsewhere, and the compressed files.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { must } from "@/invariant";
import { takesGzip } from "@/server/assets";
import { instanceLogin } from "@/test/projects/admin-fixture";
import { request } from "@/test/projects/fixture";
import { createProject, PRIMARY } from "@/test/projects/lifecycle-fixture";
import { OTHER, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";

setDefaultTimeout(60_000);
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

test("with a session every path under /inbox/ is the app's page", async () => {
  for (const path of ["/inbox/", "/inbox/main/inbox", "/inbox/main/t/unknown?compose=reply"]) {
    const page = await visit(path, signedIn());
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await page.text()).toContain("/inbox/static/main-");
  }
  expect(where(await visit("/inbox?x=1", signedIn()))).toEqual([302, "/inbox/?x=1"]);
  const post = await visit("/inbox/main/inbox", signedIn({ method: "POST" }));
  expect([post.status, post.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
});

test("without a session a page leads to the sign-in, which comes back to it", async () => {
  const path = "/inbox/main/t/0b0e?compose=reply&q=from%3Aana";
  const ended = { headers: { cookie: `instance_session=${"a".repeat(43)}` } };
  for (const init of [{}, ended]) {
    const answer = await visit(path, init);
    const location = must(answer.headers.get("location"), "location");
    expect(answer.status).toBe(302);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    const url = new URL(location, "http://instance.example.test");
    expect(url.pathname).toBe("/admin/instance/login");
    expect(url.searchParams.get("next")).toBe(path);
  }
  const { response } = await instanceLogin(f.port, PRIMARY, f.admin, { next: path });
  expect(where(response)).toEqual([302, path]);
});

test("the files a browser fetches without cookies need no session", async () => {
  const page = await (await visit("/inbox/", signedIn())).text();
  const files = page.match(/\/inbox\/static\/[^"]+/g) ?? [];
  expect(files.length).toBeGreaterThan(2);
  for (const path of ["/inbox/sw.js", "/inbox/manifest.webmanifest", ...files]) {
    const answer = await visit(path);
    expect([path, answer.status]).toEqual([path, 200]);
    expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
    expect(answer.headers.get("cache-control")).toBe(
      path.startsWith("/inbox/static/") ? "public, max-age=31536000, immutable" : "no-cache",
    );
  }
  expect((await visit("/inbox/static/none.js")).status).toBe(404);
});

test("the page, the manifest and the worker have no second address", async () => {
  for (const name of ["index.html", "sw.js", "manifest.webmanifest"]) {
    for (const path of [
      `/inbox/static/${name}`,
      `/inbox/static/${name.replace(".", "%2E")}`,
      `/inbox/static//${name}`,
      `/inbox/static/x/%2e%2e/${name}`,
      `/inbox/static/..%2f..%2finbox-fixed/static/${name}`,
      `/inbox-fixed/static/${name}`,
    ]) {
      const answer = await visit(path);
      expect([path, answer.status === 200]).toEqual([path, false]);
    }
  }
});

test("a project may be called static", async () => {
  await createProject(f, { slug: "static", name: "Static", hostname: "static.example.test" });
  expect(where(await visit("/inbox", {}, "static.example.test"))).toEqual([
    302,
    `http://${PRIMARY}/inbox/static/`,
  ]);
  const thread = "/inbox/static/t/5eed0000-0000-4000-8000-000000000001";
  for (const path of ["/inbox/static", "/inbox/static/", "/inbox/static/inbox", thread]) {
    const page = await visit(path, signedIn());
    expect([path, page.status]).toEqual([path, 200]);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect((await visit(path)).headers.get("location")).toStartWith("/admin/instance/login?");
  }
});

test("a project's own host leads to its mail on the instance host", async () => {
  for (const path of ["/inbox", "/inbox/", "/inbox/main/t/0b0e", "/inbox/sw.js"]) {
    expect(where(await visit(path, signedIn(), OTHER))).toEqual([
      302,
      `http://${PRIMARY}/inbox/other/`,
    ]);
  }
});

test("off, nothing under /inbox is there, whoever asks", async () => {
  await f.settings({ "inbox.enabled": false });
  for (const host of [PRIMARY, OTHER]) {
    for (const path of ["/inbox", "/inbox/", "/inbox/main/inbox", "/inbox/sw.js"]) {
      expect((await visit(path, signedIn(), host)).status).toBe(404);
      expect((await visit(path, {}, host)).status).toBe(404);
    }
  }
  await f.settings({ "inbox.enabled": true });
  expect((await visit("/inbox/", signedIn())).status).toBe(200);
});

test("scripts and styles go out compressed to a client that takes gzip", async () => {
  const page = await (await visit("/inbox/", signedIn())).text();
  const script = must(/\/inbox\/static\/main-[^"]+\.js/.exec(page)?.[0], "script");
  for (const path of [script, "/inbox/sw.js", "/admin/static/oat.min.css"]) {
    const get = (coding: string, method = "GET") =>
      visit(path, { method, headers: { "accept-encoding": coding }, decompress: false });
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
