import { afterAll, beforeAll, expect, test } from "bun:test";
import { admin, get, login, userWith } from "@/test/admin/support";
import type { Fixture } from "@/test/admin/support";
import { startUserFixture } from "@/test/users/fixture";

let f: Fixture;
let cookie = "";
beforeAll(async () => {
  f = await startUserFixture();
  cookie = (await login(f, admin.user, admin.password)).cookie;
});
afterAll(() => f.close());

test("each screen arrives with its module", async () => {
  for (const [path, script, marker] of [
    ["/_/admin/sequences", "sequences", 'x-data="sequencesView"'],
    ["/_/admin/sequences/new", "sequences", 'x-data="sequenceForm"'],
    ["/_/admin/sequences/7", "sequences", 'data-testid="btn-test-mode"'],
    ["/_/admin/sequences/enrollments", "enrollments", 'x-data="enrollmentsView"'],
    ["/_/admin/sequences/enrollments/7", "enrollments", 'data-testid="timeline"'],
    ["/_/admin/subscribers/7/events", "subscribers", "event-row"],
    ["/_/admin/subscribers/7/enrollments", "subscribers", "enrollment-row"],
    ["/_/admin/subscribers/7/sends", "subscribers", "send-row"],
  ] as const) {
    const response = await get(f, path, cookie);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`/_/admin/static/js/views/${script}.js?v=`);
    expect(html).toContain(marker);
  }
});

test("the test dialog says it sends real mail and what it needs", async () => {
  const html = await (await get(f, "/_/admin/sequences/7", cookie)).text();
  expect(html).toContain("sends real mail to this subscriber");
  expect(html).toContain("not blocklisted");
});

test("the timeline says why a step without a send is not listed", async () => {
  const html = await (await get(f, "/_/admin/sequences/enrollments/7", cookie)).text();
  expect(html).toContain("Only sends are recorded");
  expect(html).toContain("its outcome is unknown");
  expect(html).not.toContain("its condition was false");
});

test("each route asks for its endpoint's permission", async () => {
  const none = await userWith(f, cookie, "m55-nothing", ["lists:get_all"]);
  for (const path of [
    "/_/admin/sequences",
    "/_/admin/sequences/new",
    "/_/admin/sequences/7",
    "/_/admin/sequences/enrollments",
    "/_/admin/sequences/enrollments/7",
    "/_/admin/subscribers/7/events",
    "/_/admin/subscribers/7/enrollments",
    "/_/admin/subscribers/7/sends",
  ]) {
    expect((await get(f, path, none)).status).toBe(403);
  }

  const reader = await userWith(f, cookie, "m55-reader", ["sequences:get"]);
  const screen = await get(f, "/_/admin/sequences", reader);
  expect(screen.status).toBe(200);
  const html = await screen.text();
  expect(html).toContain('href="/_/admin/sequences/enrollments"');
  expect(html).not.toContain('data-testid="btn-new"');
  expect((await get(f, "/_/admin/sequences/new", reader)).status).toBe(403);
  const editor = await (await get(f, "/_/admin/sequences/7", reader)).text();
  expect(editor).not.toContain('data-testid="btn-save"');
  expect(editor).not.toContain('data-testid="btn-test-mode"');

  // A subscriber reader reaches only the tabs its other permissions allow.
  const subscribers = await userWith(f, cookie, "m55-subs", ["subscribers:get_all"]);
  expect((await get(f, "/_/admin/subscribers/7/events", subscribers)).status).toBe(200);
  expect((await get(f, "/_/admin/subscribers/7/enrollments", subscribers)).status).toBe(403);
  expect((await get(f, "/_/admin/subscribers/7/sends", subscribers)).status).toBe(403);
  const tabs = await (await get(f, "/_/admin/subscribers/7", subscribers)).text();
  expect(tabs).toContain('href="/_/admin/subscribers/7/events"');
  expect(tabs).not.toContain('href="/_/admin/subscribers/7/sends"');
  // The navigation offers nothing without the permission.
  expect(tabs).not.toContain("/_/admin/sequences");
});

test("raw SQL examples appear only for those who may save them", async () => {
  const manager = await userWith(f, cookie, "m55-manager", ["sequences:get", "sequences:manage"]);
  expect(await (await get(f, "/_/admin/sequences/7", manager)).text()).toContain(
    "subscribers:sql_query permission",
  );
  expect(await (await get(f, "/_/admin/sequences/7", cookie)).text()).toContain("Raw SQL");
});

test("a filter in the URL arrives escaped", async () => {
  const hostile = encodeURIComponent(`"><img src=x onerror=alert(1)>`);
  const html = await (
    await get(f, `/_/admin/sequences?status=${hostile}&page=${hostile}`, cookie)
  ).text();
  expect(html).not.toContain("<img src=x");
  expect((await get(f, "/_/admin/sequences/enrollments/x", cookie)).status).toBe(400);
});

test("the editor chooses the activity source and offers a history condition for an external one (D172)", async () => {
  const html = await (await get(f, "/_/admin/sequences/new", cookie)).text();
  expect(html).toContain('data-testid="sequence-source"');
  expect(html).toContain("Pushed events (/api/events)");
  expect(html).toContain("The project&#39;s source");
  // D188: with the instance's sources off (this fixture's default) the option is hidden and
  // disabled, and shows only on a sequence that already reads the source.
  const external = html.match(/<option[^>]*data-testid="sequence-source-external"[^>]*>/)?.[0];
  expect(external).toBeDefined();
  expect(external).toMatch(/ hidden[ >]/);
  expect(external).toMatch(/ disabled[ >]/);
  expect(external).toContain(`x-bind:hidden="form.source !== &#39;external&#39;"`);
  expect(external).toContain(`x-bind:disabled="form.source !== &#39;external&#39;"`);
  expect(html).toContain('data-testid="trigger-condition"');
  expect(html).toContain("counts include the trigger");
  // The enrollment filter offers an external sequence's endings.
  const list = await (await get(f, "/_/admin/sequences/enrollments", cookie)).text();
  expect(list).toContain('<option value="source_error">');
  expect(list).toContain('<option value="trigger_missing">');
});

test("the step editor offers aggregates beside the condition, for those who may save", async () => {
  const manager = await userWith(f, cookie, "b85-manager", ["sequences:get", "sequences:manage"]);
  for (const user of [cookie, manager]) {
    const html = await (await get(f, "/_/admin/sequences/new", user)).text();
    expect(html).toContain('data-testid="step-aggregates"');
    expect(html).toContain("Aggregates");
    expect(html).toContain("the template reads as aggregates.NAME");
  }
  // A reader sees the editor disabled, like the condition.
  const reader = await userWith(f, cookie, "b85-reader", ["sequences:get"]);
  const html = await (await get(f, "/_/admin/sequences/7", reader)).text();
  expect(html).toContain('data-testid="step-aggregates"');
});
