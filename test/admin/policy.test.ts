// The policy of admin pages (D71), read over HTTP, and every Alpine expression those pages render,
// through the parser of the CSP build they load.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  generateRuntimeFunction as untypedGenerate,
  Parser as UntypedParser,
  Tokenizer as UntypedTokenizer,
  // @ts-expect-error The package ships this source without types.
} from "@alpinejs/csp/src/parser.js";
import { admin, get, login } from "@/test/admin/support";
import type { Fixture } from "@/test/admin/support";
import { startUserFixture } from "@/test/users/fixture";
import { asBody } from "@/test/read-body";

const screens = [
  "/_/admin",
  "/_/admin/user/profile",
  "/_/admin/lists",
  "/_/admin/lists/new",
  "/_/admin/lists/1",
  "/_/admin/lists/1/edit",
  "/_/admin/lists/analytics",
  "/_/admin/lists/forms",
  "/_/admin/subscribers",
  "/_/admin/subscribers/new",
  "/_/admin/subscribers/lists/1",
  "/_/admin/subscribers/1",
  "/_/admin/subscribers/1/edit",
  "/_/admin/subscribers/1/lists",
  "/_/admin/subscribers/1/bounces",
  "/_/admin/subscribers/1/events",
  "/_/admin/subscribers/1/enrollments",
  "/_/admin/subscribers/1/sends",
  "/_/admin/subscribers/import",
  "/_/admin/subscribers/bounces",
  "/_/admin/campaigns",
  "/_/admin/campaigns/new",
  "/_/admin/campaigns/1",
  "/_/admin/campaigns/media",
  "/_/admin/campaigns/media/fragment",
  "/_/admin/campaigns/analytics",
  "/_/admin/templates",
  "/_/admin/templates/new",
  "/_/admin/templates/1",
  "/_/admin/sequences",
  "/_/admin/sequences/new",
  "/_/admin/sequences/enrollments",
  "/_/admin/sequences/enrollments/1",
  "/_/admin/sequences/1",
  "/_/admin/users",
  "/_/admin/users/new",
  "/_/admin/users/roles",
  "/_/admin/users/roles/new",
  "/_/admin/users/roles/lists",
  "/_/admin/users/roles/lists/new",
  "/_/admin/users/roles/1",
  "/_/admin/users/1",
  "/_/admin/settings",
  "/_/admin/settings/logs",
  "/_/admin/settings/maintenance",
];

const policy = (images: string) =>
  [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src ${images}`,
    "font-src 'self'",
    "connect-src 'self'",
    "frame-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'self'",
  ].join("; ");

let f: Fixture;
let cookie = "";
let strict = "";
beforeAll(async () => {
  f = await startUserFixture();
  cookie = (await login(f, admin.user, admin.password)).cookie;
  strict = (await get(f, "/_/admin/lists", cookie)).headers.get("content-security-policy") ?? "";
});
/** D201: an authentication page's policy is the same, except that no frame may hold it. */
const signIn = () => strict.replace("frame-ancestors 'self'", "frame-ancestors 'none'");
afterAll(() => f.close());

test("the policy names only what the admin uses", () => {
  const images = /img-src ([^;]+)/.exec(strict)?.[1] ?? "";
  expect(images.split(" ").slice(0, 3)).toEqual(["'self'", "data:", "blob:"]);
  expect(strict).toBe(policy(images));
  expect(strict).not.toContain("unsafe-eval");
  expect(images).not.toContain("https:");
});

test("every screen carries it, and loads no inline script", async () => {
  for (const path of screens) {
    const response = await get(f, path, cookie);
    expect(`${path} ${response.status}`).toBe(`${path} 200`);
    expect(response.headers.get("content-security-policy")).toBe(strict);
    const inline: Array<string> = [];
    await new HTMLRewriter()
      .on("script", {
        element(element) {
          const type = element.getAttribute("type");
          if (!element.hasAttribute("src") && type !== "application/json") {
            inline.push(path);
          }
        },
      })
      .on("*", {
        element(element) {
          for (const [name] of element.attributes) {
            if (/^on[a-z]+$/.test(name)) {
              inline.push(`${path} ${element.tagName} ${name}`);
            }
          }
        },
      })
      .transform(response)
      .text();
    expect(inline).toEqual([]);
  }
});

test("pages outside the session check and error pages carry it", async () => {
  for (const [path, status, session, expected] of [
    ["/_/admin/login", 200, "", signIn()],
    ["/_/admin/forgot", 200, "", signIn()],
    ["/_/admin/reset?token=missing", 400, "", signIn()],
    ["/_/admin/no-such-page", 404, cookie, strict],
    ["/_/admin/lists/not-a-number", 400, cookie, strict],
  ] as const) {
    const response = await get(f, path, session);
    expect([path, response.status]).toEqual([path, status]);
    expect(response.headers.get("content-type")).toStartWith("text/html");
    expect(response.headers.get("content-security-policy")).toBe(expected);
  }
});

test("remote images are allowed on the one screen that asks, for that response only", async () => {
  const own = (path: string) =>
    fetch(`${f.origin}${path}`, {
      redirect: "manual",
      headers: { cookie, "sec-fetch-site": "same-origin" },
    });
  const asked = await own("/_/admin/campaigns/1?remote_images=1");
  const header = asked.headers.get("content-security-policy") ?? "";
  expect(/img-src ([^;]+)/.exec(header)?.[1]).toEndWith(" http: https:");
  expect(header).not.toContain("unsafe-eval");
  expect(await asked.text()).toContain('"remote_images":true');
  // A crafted link from another site, a typed address or a client that sends no origin hint.
  for (const site of ["cross-site", "same-site", "none"]) {
    const crafted = await fetch(`${f.origin}/_/admin/campaigns/1?remote_images=1`, {
      headers: { cookie, "sec-fetch-site": site },
    });
    expect(crafted.headers.get("content-security-policy")).toBe(strict);
    expect(await crafted.text()).toContain('"remote_images":false');
  }
  // No header at all: a plain-HTTP admin reached by a network address, where browsers send none.
  const bare = await get(f, "/_/admin/campaigns/1?remote_images=1", cookie);
  expect(/img-src ([^;]+)/.exec(bare.headers.get("content-security-policy") ?? "")?.[1]).toEndWith(
    " http: https:",
  );
  expect(await bare.text()).toContain('"remote_images":true');
  const other = await own("/_/admin/lists?remote_images=1");
  expect(other.headers.get("content-security-policy")).toBe(strict);
  const plain = await get(f, "/_/admin/campaigns/1", cookie);
  expect(plain.headers.get("content-security-policy")).toBe(strict);
  expect(await plain.text()).toContain('"remote_images":false');
});

test("every kind of response has nosniff", async () => {
  const session = { cookie };
  for (const [path, headers] of [
    ["/", {}],
    ["/_/admin/login", {}],
    ["/_/admin/lists", session],
    ["/_/admin/no-such-page", session],
    ["/_/admin/custom.js", session],
    ["/_/admin/static/js/main.js", {}],
    ["/_/admin/static/no-such-asset.js", {}],
    ["/api/lists", session],
    ["/api/no-such-route", session],
    ["/api/health", {}],
    ["/%00", {}],
  ] as Array<[string, Record<string, string>]>) {
    const response = await fetch(`${f.origin}${path}`, { redirect: "manual", headers });
    expect(`${path} ${response.headers.get("x-content-type-options")}`).toBe(`${path} nosniff`);
  }
});

test("assets and the session's custom files are not pages", async () => {
  const script = await get(f, "/_/admin/custom.js", cookie);
  expect(script.headers.get("content-type")).toStartWith("application/javascript");
  expect(script.headers.has("content-security-policy")).toBe(false);
});

// Attribute values as the browser reads them.
const decode = (value: string) =>
  value
    .replaceAll("&#39;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

interface Node {
  readonly type: string;
  readonly name?: string;
  readonly left?: Node;
  readonly argument?: Node;
  readonly object?: Node;
  readonly [child: string]: unknown;
}

// The Alpine CSP parser is untyped JavaScript: this is the typed view of the three exports this file uses.
const { generateRuntimeFunction, Parser, Tokenizer } = asBody<{
  generateRuntimeFunction: (expression: string) => unknown;
  Parser: new (tokens: unknown) => { parse(): Node };
  Tokenizer: new (source: string) => { tokenize(): unknown };
}>({
  generateRuntimeFunction: untypedGenerate,
  Parser: UntypedParser,
  Tokenizer: UntypedTokenizer,
});

/**
 * Globals a browser has and Bun does not, so `name in globalThis` alone would let them through:
 * the CSP build resolves a name in the component's scope only, and these are all undefined there.
 * Names a component may well use for its own data (`open`, `history`, `top`) are left out.
 */
const browserGlobals = new Set([
  "window",
  "document",
  "location",
  "navigator",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "caches",
  "alert",
  "confirm",
  "prompt",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "requestIdleCallback",
  "XMLHttpRequest",
  "FileReader",
  "HTMLElement",
  "CustomEvent",
  "MutationObserver",
  "IntersectionObserver",
  "ResizeObserver",
  "DOMParser",
  "Alpine",
]);
const isGlobal = (name: string) => name in globalThis || browserGlobals.has(name);

/** What the CSP build refuses at run time rather than when it parses. */
function refused(node: Node, found: Array<string>): void {
  if (node.type === "AssignmentExpression" || node.type === "UpdateExpression") {
    let target = node.left ?? node.argument;
    while (target?.type === "MemberExpression") {
      target = target.object;
    }
    if (target?.name?.startsWith("$")) {
      found.push(`assigns through ${target.name}`);
    }
  }
  if (node.type === "Identifier" && node.name && isGlobal(node.name)) {
    found.push(`reads global ${node.name}`);
  }
  for (const [key, child] of Object.entries(node)) {
    if (key === "property" && !node.computed) {
      continue;
    }
    if (key === "key") {
      continue;
    }
    for (const item of Array.isArray(child) ? child : [child]) {
      if (item && typeof item === "object") {
        refused(asBody<Node>(item), found);
      }
    }
  }
}

test("refused() names a browser global even where this runtime has none", () => {
  for (const expression of [
    "window.location.reload()",
    "document.title",
    "localStorage.getItem('k')",
    "navigator.clipboard",
    "confirm('sure?')",
    "Alpine.store('x')",
    "items.includes(location.hash)",
  ]) {
    const found: Array<string> = [];
    refused(new Parser(new Tokenizer(expression).tokenize()).parse(), found);
    expect(found.length, expression).toBeGreaterThan(0);
  }
  // Names in the scope, and properties that merely share a global's name, are not reads of it.
  for (const expression of ["open", "item.window", "items.length > 0", "$store.x.open"]) {
    const found: Array<string> = [];
    refused(new Parser(new Tokenizer(expression).tokenize()).parse(), found);
    expect(found, expression).toEqual([]);
  }
});

test("every rendered Alpine expression is one the CSP build can run", async () => {
  const seen = new Map<string, string>();
  const framed: Array<string> = [];
  for (const path of screens) {
    await new HTMLRewriter()
      .on("*", {
        element(element) {
          for (const [name, value] of element.attributes) {
            if (!/^(x-|@|:)/.test(name) || /^x-(ref|cloak|ignore|transition)\b/.test(name)) {
              continue;
            }
            if (/^(iframe|script)$/.test(element.tagName)) {
              framed.push(`${path} ${name}`);
            }
            if (value) {
              seen.set(`${name}\0${decode(value)}`, path);
            }
          }
        },
      })
      .transform(await get(f, path, cookie))
      .text();
  }
  expect(framed).toEqual([]);
  expect(seen.size).toBeGreaterThan(900);

  const failures: Array<string> = [];
  for (const [key, path] of seen) {
    const [name, value] = asBody<[string, string]>(key.split("\0"));
    const expression = name === "x-for" ? value.replace(/^.*?\s(?:in|of)\s/, "") : value;
    try {
      generateRuntimeFunction(expression);
      const found: Array<string> = [];
      refused(new Parser(new Tokenizer(expression).tokenize()).parse(), found);
      for (const reason of found) {
        failures.push(`${path} ${name}="${value}": ${reason}`);
      }
    } catch (error) {
      failures.push(`${path} ${name}="${value}": ${asBody<Error>(error).message}`);
    }
  }
  expect(failures).toEqual([]);
});
