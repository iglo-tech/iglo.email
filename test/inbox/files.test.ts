import { expect, test } from "bun:test";
import { inboxFile, inboxPage } from "@/server/inbox-app";

const paths = (html: string, pattern: RegExp) =>
  [...html.matchAll(pattern)].map((match) => match[1]);

test("the page has the policy of the design and names only files that are served", async () => {
  const page = inboxPage("GET");
  expect(page.headers.get("content-security-policy")).toBe(
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(page.headers.get("content-type")).toStartWith("text/html");
  const files = paths(await page.text(), /(?:src|href)="([^"]+)"/g);
  expect(files.length).toBeGreaterThanOrEqual(5);
  for (const file of files) {
    expect(inboxFile(file ?? "", "GET")?.status).toBe(200);
  }
});

test("the manifest makes an installable app with icons that are served", async () => {
  const response = inboxFile("/inbox/manifest.webmanifest", "GET");
  expect(response?.headers.get("content-type")).toStartWith("application/manifest+json");
  const manifest = await response?.json();
  expect(manifest).toMatchObject({
    id: "/inbox/",
    start_url: "/inbox/",
    scope: "/",
    display: "standalone",
  });
  const icons: Array<{ src: string; sizes: string; purpose?: string }> = manifest.icons;
  expect(icons.map((icon) => [icon.sizes, icon.purpose])).toEqual([
    ["192x192", undefined],
    ["512x512", undefined],
    ["512x512", "maskable"],
  ]);
  for (const { src } of icons) {
    expect(inboxFile(src, "GET")?.headers.get("content-type")).toBe("image/png");
  }
});

test("the service worker is asked for again every time, the hashed files never", async () => {
  const worker = inboxFile("/inbox/sw.js", "GET");
  expect(worker?.headers.get("cache-control")).toBe("no-cache");
  expect(worker?.headers.get("content-type")).toStartWith("text/javascript");
  const [script] = paths(await inboxPage("GET").text(), /script type="module" src="([^"]+)"/g);
  expect(inboxFile(script ?? "", "GET")?.headers.get("cache-control")).toContain("immutable");
});

test("no other path is a file of the app", () => {
  expect(inboxFile("/inbox/acme/inbox", "GET")).toBeUndefined();
  expect(inboxFile("/inbox/static/none.js", "GET")?.status ?? 404).toBe(404);
  expect(inboxFile("/inbox/sw.js", "POST")).toBeUndefined();
});
