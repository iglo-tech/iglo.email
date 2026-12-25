// Adapted from listmonk tests/helpers.js at 6fcd95f. The harness owns the servers, so there is
// no resetDB; each spec makes its own uniquely named data through the public API.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { expect } from "@playwright/test";
import { watchProgress } from "../progress.ts";
import { noteLostNetwork, pids, productTimer, test as base } from "./watch.js";

export { totp } from "./totp.ts";

export const ORIGIN = process.env.E2E_ORIGIN;
export const BLANK_ORIGIN = process.env.E2E_BLANK_ORIGIN;
export const ADMIN = { user: process.env.E2E_ADMIN_USER, password: process.env.E2E_ADMIN_PASSWORD };
export const PASSWORD = "e2e-user-password";

// The client address each test page presents through the trusted proxy; see `test` below.
const peers = new WeakMap();

export const unique = (prefix) => `${prefix}-${randomBytes(4).toString("hex")}`;

// Each test is its own client, through the trusted proxy run.ts configures, so a run of specs
// stays inside the real login limit of 20 posts a minute per client. Every page also reports what
// the admin policy (D71) refused and what Alpine's CSP build could not evaluate, and a test fails
// on either unless it sets `violations: "expected"`. A sandboxed preview runs no script, so what its
// own policy refuses there is not counted.
export const test = base.extend({
  violations: ["none", { option: true }],
  page: async ({ page, violations, reasons }, use) => {
    noteLostNetwork(page.context(), reasons);
    const peer = `203.0.113.${1 + (randomBytes(1)[0] % 254)}`;
    await page.setExtraHTTPHeaders({ "X-Forwarded-For": peer });
    peers.set(page, peer);
    const seen = [];
    await page.exposeBinding("__reportViolation", (_source, text) => seen.push(text));
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__reportViolation?.(
          `${event.effectiveDirective} ${event.blockedURI} on ${document.location.pathname}`,
        );
      });
    });
    page.on("console", (message) => {
      if (message.text().includes("Alpine Expression Error")) {
        seen.push(message.text());
      }
    });
    await use(page);
    if (violations === "none") {
      expect(seen).toEqual([]);
    }
  },
});

// Log in through the form and wait for the destination.
export async function login(
  page,
  username = ADMIN.user,
  password = ADMIN.password,
  next = "/admin",
) {
  await page.goto(`/admin/login?next=${encodeURIComponent(next)}`);
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password").fill(password);
  await Promise.all([
    page.waitForURL(`**${next}`),
    page.locator('form[action="/admin/login"] button[type=submit]').click(),
  ]);
}

// Start an administrator session the way `login` does, but without drawing the pages: fetch the
// login page for its nonce, post the form, and leave the page on a small same-origin document that
// holds the session and CSRF cookies, which is all `api` needs. The login, two-factor, reset and
// logout specs go through the form with `login`; every other test only needs the session, and
// each still gets a fresh one of its own. Navigate with `page.goto` afterwards.
export async function signIn(page, username = ADMIN.user, password = ADMIN.password) {
  const headers = { "X-Forwarded-For": peers.get(page) };
  const form = await page.request.get("/admin/login?next=%2Fadmin", { headers });
  const nonce = /name="nonce" value="([^"]+)"/.exec(await form.text())?.[1];
  expect(nonce, "the login page carries a nonce").toBeTruthy();
  const posted = await page.request.post("/admin/login", {
    headers,
    form: { username, password, next: "/admin", nonce },
    maxRedirects: 0,
  });
  expect(posted.status(), "the login form redirects to the admin").toBe(302);
  expect(posted.headers().location).toBe("/admin");
  await page.goto("/api/health");
}

// An administrator session on the `request` fixture, for a hook that changes settings back. A test
// that times out has closed its page before its `afterEach` runs, so the hook cannot use `page`.
// Returns `call(path, method, body)`, which answers `{ status, body }` as `api` does.
export async function requestAdmin(request) {
  const headers = { "X-Forwarded-For": `203.0.113.${1 + (randomBytes(1)[0] % 254)}` };
  const form = await request.get("/admin/login?next=%2Fadmin", { headers });
  const nonce = /name="nonce" value="([^"]+)"/.exec(await form.text())?.[1];
  expect(nonce, "the login page carries a nonce").toBeTruthy();
  const posted = await request.post("/admin/login", {
    headers,
    form: { username: ADMIN.user, password: ADMIN.password, next: "/admin", nonce },
    maxRedirects: 0,
  });
  expect(posted.status(), "the login form redirects to the admin").toBe(302);
  // B139 (D154): and the instance session, for a hook that puts an instance key back.
  const instanceForm = await request.get("/admin/instance/login", { headers });
  const instanceNonce = /name="nonce" value="([^"]+)"/.exec(await instanceForm.text())?.[1];
  const instancePosted = await request.post("/admin/instance/login", {
    headers,
    form: { username: ADMIN.user, password: ADMIN.password, next: "", nonce: instanceNonce },
    maxRedirects: 0,
  });
  expect(instancePosted.status(), "the instance login redirects").toBe(302);
  const state = await request.storageState();
  const csrf = state.cookies.find((cookie) => cookie.name === "csrf")?.value ?? "";
  const instanceCsrf = state.cookies.find((cookie) => cookie.name === "instance_csrf")?.value ?? "";
  const send = async (path, method, body, token) => {
    // JSON for every body, strings included, as `api` sends them: a bare string would go as text.
    const response = await request.fetch(path, {
      method,
      headers: { ...headers, "X-CSRF-Token": token, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { data: JSON.stringify(body) }),
    });
    return { status: response.status(), body: await response.json() };
  };
  return async (path, method = "GET", body = undefined) => {
    const first = await send(path, method, body, csrf);
    // A one-key write of an instance key: the project refuses it, and the instance takes it.
    if (
      first.status === 400 &&
      method.toUpperCase() === "PUT" &&
      path.startsWith("/api/settings/") &&
      String(first.body?.message ?? "").startsWith("Not a project setting")
    ) {
      return send(
        `/api/instance/settings/${path.slice("/api/settings/".length)}`,
        method,
        body,
        instanceCsrf,
      );
    }
    return first;
  };
}

// Log out through the user menu. After `signIn` the page holds no admin screen yet, so open one.
export async function logout(page) {
  if (!new URL(page.url()).pathname.startsWith("/admin")) {
    await page.goto("/admin");
  }
  await page.locator(".user-trigger").click();
  await Promise.all([
    page.waitForURL("**/admin/login"),
    page.getByRole("menuitem", { name: "Logout" }).click(),
  ]);
}

// Open a table row's "More" actions dropdown.
export async function openMenu(row) {
  await row.getByRole("button", { name: "More" }).click();
}

// Click the "Ok" button on the confirmation dialog.
export async function confirm(page) {
  await page.locator("dialog[open] [data-confirm-ok]").click();
}

// Pick a list by name in an <ot-taginput> list selector. Filling the input matches a datalist
// option, which the component turns into a badge. Upstream stops there; a run here can have more
// lists than the ten suggestions on focus, so an option that only filling brought up is handed to
// the component as the browser's own pick would be.
export async function selectList(scope, name) {
  const input = scope.locator("ot-taginput input");
  await input.click();
  await input.fill(name);
  await input.evaluate((el, wanted) => {
    const option = [...el.list.options].find((o) => o.value === wanted);
    if (option) {
      el.closest("ot-taginput").add(option.data);
    }
  }, name);
  await expect(scope.locator("ot-taginput .badge").filter({ hasText: name })).toBeVisible();
}

// A session-authenticated API call from the logged in page, with the CSRF header of `cookie`'s
// session (`csrf` for the project, `instance_csrf` for the instance).
function pageCall(page, path, method, body, cookie = "csrf") {
  return page.evaluate(
    async ([uri, verb, data, name]) => {
      const csrf =
        document.cookie
          .split("; ")
          .find((c) => c.startsWith(`${name}=`))
          ?.slice(name.length + 1) ?? "";
      const response = await fetch(uri, {
        method: verb,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      });
      return { status: response.status, body: await response.json() };
    },
    [path, method, body, cookie],
  );
}

// B139 (D154): the instance session of a page, logged in once through the instance login form on
// the page's own request context, so the browser's fetches carry `instance_session` too. Its
// settings' keys are the instance keys: what /api/instance/settings serves.
const instances = new WeakMap();
export function signInInstance(page, origin = "") {
  let pending = instances.get(page);
  if (!pending) {
    pending = (async () => {
      const headers = peers.has(page) ? { "X-Forwarded-For": peers.get(page) } : {};
      const form = await page.request.get(`${origin}/admin/instance/login`, { headers });
      const nonce = /name="nonce" value="([^"]+)"/.exec(await form.text())?.[1];
      expect(nonce, "the instance login page carries a nonce").toBeTruthy();
      const posted = await page.request.post(`${origin}/admin/instance/login`, {
        headers,
        form: { username: ADMIN.user, password: ADMIN.password, next: "", nonce },
        maxRedirects: 0,
      });
      expect(posted.status(), "the instance login redirects").toBe(302);
      const shared = await pageCall(
        page,
        "/api/instance/settings",
        "GET",
        undefined,
        "instance_csrf",
      );
      expect(shared.status, "the instance settings answer").toBe(200);
      return new Set(Object.keys(shared.body.data));
    })();
    instances.set(page, pending);
  }
  return pending;
}

// An instance call with the page's instance session; a session the page lost (its cookies cleared)
// logs in again once.
export async function instanceCall(page, path, method, body) {
  await signInInstance(page);
  let response = await pageCall(page, path, method, body, "instance_csrf");
  if (response.status === 401) {
    instances.delete(page);
    await signInInstance(page);
    response = await pageCall(page, path, method, body, "instance_csrf");
  }
  return response;
}

// The key a project's settings API refused as not its own (B139), if it did.
const refused = (response) =>
  response.status === 400
    ? /^Not a project setting: (.+?)\. Instance settings/.exec(response.body?.message ?? "")?.[1]
    : undefined;

// A session-authenticated API call from the logged in page, with its CSRF header. B139 (D154): a
// settings call reaches its side, as the contract harness does (test/contract/settings-split.ts): a
// full GET merges the project's and the instance's keys, a full PUT sends each side its keys, and a
// one-key PUT of an instance key goes to the instance after the project refused it.
export async function api(page, path, method = "GET", body = undefined) {
  const verb = method.toUpperCase();
  if (path === "/api/settings" && verb === "GET") {
    const project = await pageCall(page, path, verb);
    if (project.status !== 200) {
      return project;
    }
    const shared = await instanceCall(page, "/api/instance/settings", "GET");
    return { status: 200, body: { data: { ...project.body.data, ...shared.body.data } } };
  }
  if (path === "/api/settings" && verb === "PUT" && body && typeof body === "object") {
    await instanceCall(page, "/api/instance/settings", "GET");
    const keys = await signInInstance(page);
    const own = {};
    const other = {};
    for (const [key, value] of Object.entries(body)) {
      (keys.has(key) ? other : own)[key] = value;
    }
    let project = await pageCall(page, path, verb, own);
    // A secret the instance masks away while empty is not in its GET: the project's refusal names it.
    for (
      let named = refused(project);
      named && Object.hasOwn(own, named);
      named = refused(project)
    ) {
      other[named] = own[named];
      delete own[named];
      project = await pageCall(page, path, verb, own);
    }
    if (project.status !== 200 || !Object.keys(other).length) {
      return project;
    }
    return instanceCall(page, "/api/instance/settings", verb, other);
  }
  const key = path.startsWith("/api/settings/") ? path.slice("/api/settings/".length) : "";
  if (verb === "PUT" && key && key !== "smtp/test") {
    const first = await pageCall(page, path, verb, body);
    if (refused(first) !== key) {
      return first;
    }
    return instanceCall(page, `/api/instance/settings/${key}`, verb, body);
  }
  return pageCall(page, path, method, body);
}

// A session-authenticated API call that must succeed; returns `data`.
export async function ok(page, path, method, body) {
  const response = await api(page, path, method, body);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.data;
}

export const makeList = (page, name = unique("Audience"), optin = "single") =>
  ok(page, "/api/lists", "POST", { name, type: "private", optin });

// One subscriber on a new list, for mail the sink can be asked about.
export async function audience(page, count = 1) {
  const list = await makeList(page);
  const emails = Array.from({ length: count }, () => `${unique("reader")}@example.com`);
  // One round trip for all of them, in order; the first refusal is reported with its answer.
  const refused = await page.evaluate(
    async ([listID, addresses]) => {
      const csrf =
        document.cookie
          .split("; ")
          .find((c) => c.startsWith("csrf="))
          ?.slice(5) ?? "";
      for (const [i, email] of addresses.entries()) {
        const response = await fetch("/api/subscribers", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify({ email, name: `Reader ${i}`, status: "enabled", lists: [listID] }),
        });
        if (response.status !== 200) {
          return { status: response.status, body: await response.text() };
        }
      }
      return null;
    },
    [list.id, emails],
  );
  expect(refused, "seeding the audience").toBeNull();
  return { list, emails };
}

// Create a user with its own role, and the list role given (none by default). The page must hold an admin session.
export async function createUser(page, permissions = null, listRoleId = null) {
  const name = unique("e2e");
  let role = 1;
  if (permissions) {
    const created = await api(page, "/api/roles/users", "POST", { name, permissions });
    expect(created.status).toBe(200);
    role = created.body.data.id;
  }
  const email = `${name}@example.test`;
  const user = await api(page, "/api/users", "POST", {
    username: name,
    email,
    name,
    type: "user",
    status: "enabled",
    password_login: true,
    password: PASSWORD,
    password2: PASSWORD,
    user_role_id: role,
    list_role_id: listRoleId,
  });
  expect(user.status).toBe(200);
  return { id: user.body.data.id, username: name, email };
}

// Mail the sink received for one address, waited for.
export async function mailFor(address, count = 1) {
  let mails = [];
  await expect(async () => {
    const response = await fetch(`${process.env.E2E_MAIL}?to=${encodeURIComponent(address)}`);
    mails = await response.json();
    expect(mails.length).toBeGreaterThanOrEqual(count);
  }).toPass();
  return mails;
}

// How many mails the sink holds for each address, right now.
export async function mailCounts(addresses) {
  return Promise.all(
    addresses.map(async (address) => {
      const response = await fetch(`${process.env.E2E_MAIL}?to=${encodeURIComponent(address)}`);
      return (await response.json()).length;
    }),
  );
}

// Counts per address once they have held still while the servers were idle for `settle` ms. Nothing is
// signalled when a send finishes, so a quiet window is the only evidence that no more are coming; time
// in which a server still computes or waits for a CPU is not quiet.
export async function settledMail(addresses, { settle = 1500 } = {}) {
  let counts = await mailCounts(addresses);
  let isQuiet = false;
  const stop = watchProgress({
    label: "The mail",
    pids,
    progress: () => counts.join(),
    idleMs: settle,
    cpuMs: Infinity,
    onStall: () => (isQuiet = true),
  });
  await productTimer("the quiet after the last mail", settle, async () => {
    while (!isQuiet) {
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      counts = await mailCounts(addresses);
    }
  });
  stop();
  return counts;
}

// A loopback HTTP receiver: a webhook target, or a link a page fetches. Every request is recorded in
// `requests` (method, path, headers and the raw body), and `hits` keeps the request URLs. It answers
// with `statuses` in order, and the last one for every later request. Its port is the kernel's own;
// `close` drops the connections still open, so a test that times out cannot leave it listening.
export async function receiver({ statuses = [204] } = {}) {
  const hits = [];
  const requests = [];
  const answers = [...statuses];
  const sockets = new Set();
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      hits.push(request.url);
      requests.push({
        method: request.method,
        path: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf-8"),
      });
      const status = answers.length > 1 ? answers.shift() : answers[0];
      response.writeHead(status, { "Access-Control-Allow-Origin": "*" }).end();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    hits,
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => {
        server.close(resolve);
      });
    },
  };
}

// The paths a campaign mail's links take (src/campaigns/render.ts, src/campaigns/runner/runner.ts):
// the open pixel, a tracked link, and the unsubscribe page a mail's `unsubscribe_url` names.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const TRACKED = {
  pixel: new RegExp(`^/campaign/${UUID}/${UUID}/px\\.png$`, "i"),
  click: new RegExp(`^/link/${UUID}/${UUID}/${UUID}$`, "i"),
  unsubscribe: new RegExp(`^/subscription/${UUID}/${UUID}$`, "i"),
};

// Every absolute link in a mail body, with HTML's `&amp;` read as `&`, as a reader's click would.
export const linksIn = (mail) =>
  [...mail.body.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((match) =>
    match[0].replaceAll("&amp;", "&"),
  );

// The one link in a mail whose path matches `pattern`; the test fails if the mail has none.
export function linkTo(mail, pattern, what) {
  const found = linksIn(mail).find((url) => pattern.test(new URL(url).pathname));
  expect(found, `the mail links to ${what}`).toBeTruthy();
  return found;
}

// The mail a campaign sent to one address, by its subject. Waited for: the reader may already have
// the mail of an earlier campaign, which is not the one asked for.
export async function mailAbout(address, subject) {
  let found;
  await expect(async () => {
    found = (await mailFor(address)).find((mail) => mail.subject === subject);
    expect(found, `a mail with the subject "${subject}"`).toBeTruthy();
  }).toPass();
  return found;
}

/**
 * Counts what the page asks this path for, in the page: a request counts once it is made, however
 * late it arrives. Answers a reader of the count.
 */
export async function countAsked(page, path) {
  await page.addInitScript((end) => {
    const fetch = window.fetch.bind(window);
    window.asked = 0;
    window.fetch = (url, ...rest) => {
      window.asked += Number(String(url).endsWith(end));
      return fetch(url, ...rest);
    };
  }, path);
  return () => page.evaluate(() => window.asked);
}
/** Hides the page or shows it again, and answers how much `countAsked` had counted right then. */
export const setHidden = (page, hidden) =>
  page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
    return window.asked;
  }, hidden);
