import { expect, openInbox, PHONE, row, test } from "../inbox-helpers.js";

const acme = { slug: "acme", id: "a" };
const north = { slug: "northwind", id: "b" };
const subject = "New website for Fjord Hotel";
const thread = "11111111-2222-4333-8444-555555555555";
const root = "/api/instance/inbox";

// Reuse the synthetic mail and the production page of the browser fixture. Its legacy
// project API supplies message bodies only; the UI sees the scoped wire format.
async function scoped(page, server, zero = false) {
  const read = async (path) =>
    (await (await page.request.get(server.origin + root + path)).json()).data;
  const summary = await read("/summary");
  const boxes = await read("/projects/acme/mailboxes");
  const detail = await read("/projects/acme/threads/acme-redesign");
  const projects = zero ? [] : [acme, north];
  const requests = [];
  let revision = "owner";
  const rows = summary.threads.map((item, index) => ({
    ...item,
    uuid: index === 0 ? thread : crypto.randomUUID(),
    projects:
      zero || index === 2
        ? []
        : index === 0
          ? projects
          : [item.project === "northwind" ? north : acme],
    has_owner_only: zero || index === 2 || index === 0,
  }));
  await page.route("**/api/instance/**", async (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const reply = (data) => route.fulfill({ json: { data } });
    const path = pathname.slice(root.length);
    requests.push({ path, searchParams, method: request.method(), body: request.postDataJSON() });
    if (pathname === "/api/instance/domain-mappings") {
      return reply({
        staged: false,
        revision: 8,
        projects,
        mappings: zero ? [] : [{ domain: "acme.example", project_id: "a" }],
      });
    }
    if (path === "/summary") {
      return reply({
        ...summary,
        threads: [],
        revision,
        version: "content",
        projects: summary.projects
          .slice(0, projects.length)
          .map((p) => ({ ...p, revision: p.slug })),
      });
    }
    if (path.endsWith("/mailboxes")) {
      return reply(boxes);
    }
    if (path.endsWith("/threads")) {
      if (request.method() !== "GET") {
        const { uuids, folder } = request.postDataJSON();
        const previous =
          folder === "trash"
            ? [
                { uuid: "a1", thread_uuid: uuids[0], folder: "archive" },
                { uuid: "a2", thread_uuid: uuids[0], folder: "inbox" },
                { uuid: "b1", thread_uuid: uuids[1], folder: "inbox" },
              ]
            : [];
        return reply({ changed: uuids.length, previous, revision, version: "next" });
      }
      return reply({
        threads: searchParams.has("owner_only") ? rows.filter((r) => r.has_owner_only) : rows,
        next: null,
        revision,
        version: "content",
      });
    }
    if (path === "/threads/" + thread) {
      return reply({
        ...detail,
        ...rows[0],
        revision,
        version: "content",
        messages: detail.messages.map((m, i) => ({
          ...m,
          thread_uuid: thread,
          is_read: true,
          project: projects[i % 3] ?? null,
          served_addresses: ["robin@acme.example"],
        })),
      });
    }
    if (path.startsWith("/messages/") || path.startsWith("/drafts")) {
      return route.continue({ url: server.origin + root + "/projects/acme" + path });
    }
    return route.continue();
  });
  return {
    requests,
    revoke: () => {
      revision = "changed";
    },
  };
}

for (const width of [1344, PHONE.width]) {
  test(
    "mixed and owner-only rows keep their labels and controls at " + width,
    async ({ page, server }) => {
      await page.setViewportSize({ width, height: PHONE.height });
      const { requests } = await scoped(page, server);
      await openInbox(page);
      const first = row(page, subject);
      await expect(first.getByText("Acme Studio", { exact: true })).toBeVisible();
      await expect(first.getByText("Palarnia Północ", { exact: true })).toBeVisible();
      await expect(first.getByText("Owner only")).toHaveCount(0);
      const adjacent = row(page, "Issue 48");
      await expect(adjacent).toBeVisible();
      const single = row(page, "Oferta na kawę");
      const badge = single.getByText("Palarnia Północ", { exact: true });
      await expect(badge).toBeVisible();
      const rect = await badge.boundingBox();
      const title = await single.getByRole("link").boundingBox();
      expect(rect.x).toBeGreaterThan(title.x + title.width);
      expect(Math.abs(rect.y - title.y)).toBeLessThan(3);
      if (width > PHONE.width) {
        const mixed = await first.getByText("Acme Studio", { exact: true }).boundingBox();
        const line = await first.getByRole("link").boundingBox();
        expect(Math.abs(mixed.y - line.y)).toBeLessThan(3);
      }
      await expect(adjacent.getByText(/Acme Studio|Palarnia Północ|Owner only/)).toHaveCount(0);
      await expect(first.locator("time")).toBeVisible();
      await expect(first.getByLabel("Has files")).toBeVisible();
      await expect(first.getByRole("button", { name: "Remove star" })).toBeVisible();
      await expect(first.getByRole("link")).toHaveAttribute("href", "/_/inbox/_/t/" + thread);
      expect(
        requests.filter((item) => item.path.endsWith("/threads")).map((item) => item.path),
      ).toEqual(["/threads"]);
      expect(requests.some((item) => item.path.startsWith("/projects/"))).toBe(false);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      if (process.env.E2E_SHOTS) {
        await page.screenshot({ path: process.env.E2E_SHOTS + "/domains-list-" + width + ".png" });
      }
    },
  );
}

test("a start without leftover drafts reads the list once, however late that is known", async ({
  page,
  server,
}) => {
  await page.addInitScript(() => {
    const query = navigator.locks.query.bind(navigator.locks);
    const asked = new Promise((resolve) => {
      window.answerLocks = resolve;
    });
    navigator.locks.query = async () => {
      await asked;
      return query();
    };
  });
  const { requests } = await scoped(page, server);
  await openInbox(page);
  await expect(row(page, subject)).toBeVisible();
  await page.evaluate(() => window.answerLocks());
  await page.waitForLoadState("networkidle");
  expect(requests.filter((item) => item.path.endsWith("/threads"))).toHaveLength(1);
});

test("zero projects supports an owner reply and a changed revision closes it", async ({
  page,
  server,
}) => {
  const { requests, revoke } = await scoped(page, server, true);
  await openInbox(page);
  await row(page, subject).getByRole("link").click();
  await expect(page).toHaveURL(new RegExp("/_/inbox/_/t/" + thread + "$"));
  await page.getByRole("button", { name: "Reply", exact: true }).last().click();
  await expect(page.getByRole("region", { name: "Reply" })).toContainText("robin@acme.example");
  await expect(page).toHaveURL(/compose=[a-f0-9-]+$/);
  expect(requests.some((item) => item.path.startsWith("/projects/"))).toBe(false);
  revoke();
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText(/Inbox access changed/)).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Reply" })).toHaveCount(0);
});
test("filters and mutations stay on their selected mount", async ({ page, server }) => {
  const { requests } = await scoped(page, server);
  await openInbox(page);
  const mailNav = page.getByRole("navigation", { name: "Mail", exact: true });
  await expect(mailNav.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  await expect(mailNav.getByRole("link", { name: "Owner only" })).toHaveCount(0);
  await expect(mailNav.getByRole("heading", { name: "Mailboxes" })).toHaveCount(0);
  await expect(page.getByLabel("Domain or address")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Keyboard shortcuts/ })).toHaveCount(0);

  await openInbox(page, "/?owner_only=1&identity=%40acme.example");
  await row(page, subject).getByRole("button", { name: "Remove star" }).click();
  const patch = () => requests.find((r) => r.method === "PATCH");
  await expect.poll(patch).toBeTruthy();
  expect(Object.fromEntries(patch().searchParams)).toEqual({
    view: "inbox",
    domain: "acme.example",
    owner_only: "1",
    revision: "owner",
    version: "content",
  });
  await openInbox(page, "/acme/inbox?identity=robin%40acme.example");
  await expect
    .poll(() =>
      requests.some(
        (r) =>
          r.path === "/projects/acme/threads" &&
          r.searchParams.get("address") === "robin@acme.example" &&
          r.searchParams.get("revision") === "acme" &&
          !r.searchParams.has("owner_only"),
      ),
    )
    .toBe(true);
});
test("a transfer names both projects and requires confirmation", async ({ page, server }) => {
  const { requests } = await scoped(page, server);
  await openInbox(page, "/_/settings/domains");
  await page.getByRole("button", { name: "Edit acme.example" }).click();
  await page.getByRole("combobox", { name: "Project" }).selectOption("b");
  await page.getByRole("button", { name: "Review change" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("acme → northwind");
  await expect(dialog).toContainText("past and future messages");
  expect(requests.some((r) => r.method === "PUT")).toBe(false);
  await dialog.getByRole("button", { name: "Confirm assignment" }).click();
  await expect(page.getByText(/Inbox access changed/)).toBeVisible();
  expect(requests.find((r) => r.method === "PUT").body).toEqual({
    revision: 8,
    mappings: [{ domain: "acme.example", project_id: "b" }],
  });
});

test("Undo restores each folder in a mixed search across two threads", async ({ page, server }) => {
  const { requests } = await scoped(page, server);
  await openInbox(page, "?q=hotel");
  for (const name of [subject, "Issue 48"]) {
    await row(page, name).getByRole("checkbox").click();
  }
  await page
    .getByRole("toolbar", { name: "Selected conversations" })
    .getByRole("button", { name: "Move to trash" })
    .click();
  await page.getByRole("button", { name: "Undo" }).click();
  const changes = () => requests.filter((item) => item.method === "PATCH");
  await expect.poll(() => changes().length).toBe(3);
  const [move, archive, inbox] = changes();
  expect(move.body.folder).toBe("trash");
  expect(move.searchParams.get("q")).toBe("hotel");
  expect(archive.body).toEqual({
    folder: "archive",
    uuids: [move.body.uuids[0]],
    messages: ["a1"],
  });
  expect(inbox.body).toEqual({ folder: "inbox", uuids: move.body.uuids, messages: ["a2", "b1"] });
  for (const action of [archive, inbox]) {
    expect(Object.fromEntries(action.searchParams)).toEqual({ revision: "owner" });
  }
});

test("an agent token is shown once and can be revoked", async ({ page, server }) => {
  await scoped(page, server);
  const secret = "iglo_inbox_synthetic";
  const token = {
    uuid: "33333333-2222-4333-8444-555555555555",
    name: "Laptop",
    created_at: "2026-12-30 10:00:00",
    last_used_at: null,
  };
  let tokens = [];
  await page.route("**/api/instance/inbox/agent-tokens**", async (route) => {
    const method = route.request().method();
    if (method === "POST") {
      expect(route.request().postDataJSON()).toEqual({ name: "Laptop" });
      tokens = [token];
      return route.fulfill({ json: { data: { ...token, token: secret } } });
    }
    if (method === "DELETE") {
      expect(new URL(route.request().url()).pathname).toBe(`${root}/agent-tokens/${token.uuid}`);
      tokens = [];
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ json: { data: tokens } });
  });
  await openInbox(page, "/_/settings/agents");
  await expect(page.getByLabel("MCP address", { exact: true })).toHaveValue(
    server.origin + root + "/mcp",
  );
  await expect(page.getByText("None yet.")).toBeVisible();
  await page.getByLabel("Name of the new token").fill("Laptop");
  await page.getByRole("button", { name: "Create token" }).click();
  await expect(page.getByLabel("Token", { exact: true })).toHaveValue(secret);
  await expect(page.getByLabel("Command for Claude Code", { exact: true })).toHaveValue(
    new RegExp(`/api/instance/inbox/mcp --header "Authorization: Bearer ${secret}"$`),
  );
  await page.reload();
  await expect(page.getByText("never used")).toBeVisible();
  await expect(page.getByLabel("Token", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Revoke Laptop" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("None yet.")).toBeVisible();
});
