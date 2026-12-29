// Native screens with no upstream spec (docs/design/05-sequences.md#admin-ui). Test mode runs the
// compiled executable's real scheduler to the SMTP sink, so its one-minute wait is a real minute.
import { expect } from "@playwright/test";
import {
  api,
  confirm,
  createUser,
  login,
  logout,
  mailFor,
  PASSWORD,
  test,
  unique,
  signIn,
} from "../helpers.js";
import { productTimer } from "../watch.js";

const hostile = (kind) =>
  `<img src=x onerror="window.pwned='${kind}'"> "'\` {{ 7*7 }} x-on:click="window.pwned=1" ${unique(kind)}`;

// A confirmed save reloads the page. The load is awaited, not the network: an idle network says
// nothing about a reload that has not started yet, and a read then can hit the old document.
async function confirmAndReload(page) {
  const loaded = page.waitForEvent("load");
  await confirm(page);
  await loaded;
}

async function template(page, subject = "Welcome") {
  const made = await api(page, "/api/templates", "POST", {
    name: unique("tx"),
    type: "tx",
    subject,
    body: "<p>{{ subscriber.name }}</p>",
  });
  expect(made.status).toBe(200);
  return made.body.data;
}
async function sequence(page, definition) {
  const made = await api(page, "/api/sequences", "POST", {
    name: unique("seq"),
    status: "active",
    trigger: { event: unique("evt") },
    ...definition,
  });
  expect(made.status).toBe(200);
  return made.body.data;
}
async function subscriber(page, extra = {}) {
  const email = `${unique("seq")}@example.com`;
  const made = await api(page, "/api/subscribers", "POST", {
    email,
    name: "Sequence Reader",
    status: "enabled",
    lists: [],
    ...extra,
  });
  expect(made.status).toBe(200);
  return made.body.data;
}

test("test mode advances on the timeline, to the sink, leaving the definition alone", async ({
  page,
}) => {
  await signIn(page);
  const tx = await template(page);
  const seq = await sequence(page, {
    steps: [
      { wait: "PT0S", kind: "transactional", template_id: tx.id },
      { wait: "P3D", kind: "transactional", template_id: tx.id },
    ],
  });
  const person = await subscriber(page);
  await page.goto(`/_/admin/sequences/${seq.id}`);
  await page.getByTestId("btn-test-mode").click();
  await expect(page.getByTestId("test-warning")).toContainText("sends real mail");
  await page.getByTestId("test-subscriber").fill(person.email);
  await page.getByTestId("btn-test-start").click();

  await page.waitForURL(/\/_\/admin\/sequences\/enrollments\/\d+$/);
  const id = page.url().split("/").pop();
  await expect(page.getByTestId("test-badge")).toBeVisible();
  const timeline = page.getByTestId("timeline");
  await expect(timeline).toContainText(/Step #\d+ \(Transactional\)/);
  await expect(timeline).toContainText("Waiting for step 2");
  const [first] = await mailFor(person.email);
  expect(first.subject).toBe("[Test] Welcome");

  // A wait of three days is at most a minute; the page follows without a reload.
  const ended = page.locator('[data-testid="timeline-entry"][data-type="ended"]');
  await productTimer("the test mode's minute and a tick", 75_000, () =>
    expect(ended).toContainText("Completed"),
  );
  const mails = await mailFor(person.email, 2);
  expect(mails.map((m) => m.subject)).toEqual(["[Test] Welcome", "[Test] Welcome"]);

  const after = await api(page, `/api/sequences/${seq.id}`);
  expect(after.body.data.steps.map((s) => s.wait)).toEqual(["PT0S", "P3D"]);
  expect(after.body.data.updated_at).toBe(seq.updated_at);

  // Marked in the explorer, left out of the counts.
  await page.goto(`/_/admin/sequences/enrollments?sequence_id=${seq.id}`);
  const row = page.locator(`[data-testid="enrollment-row"][data-id="${id}"]`);
  await expect(row.getByTestId("test-badge")).toBeVisible();
  await page.goto("/_/admin/sequences");
  const listed = page.locator(`[data-testid="sequence-row"][data-id="${seq.id}"]`);
  await expect(listed.getByTestId("enrollment-counts")).toContainText("Completed 0");
  await expect(listed.getByTestId("step-counts").locator("tbody tr").first()).toContainText("0");
});

test("a person without consent is refused in the dialog", async ({ page }) => {
  await signIn(page);
  const tx = await template(page);
  const list = await api(page, "/api/lists", "POST", {
    name: unique("consent"),
    type: "public",
    optin: "double",
  });
  const seq = await sequence(page, {
    list_id: list.body.data.id,
    steps: [{ wait: "PT0S", kind: "marketing", template_id: tx.id }],
  });
  const person = await subscriber(page);
  await page.goto(`/_/admin/sequences/${seq.id}`);
  await page.getByTestId("btn-test-mode").click();
  await page.getByTestId("test-subscriber").fill(String(person.id));
  await page.getByTestId("btn-test-start").click();
  await expect(page.getByTestId("test-error")).toContainText("not_subscribed");
  const enrolled = await api(page, `/api/enrollments?sequence_id=${seq.id}`);
  expect(enrolled.body.data.total).toBe(0);
});

test("moving a step without typing survives logout and waits for the original account", async ({
  page,
  context,
}) => {
  await signIn(page);
  const second = await createUser(page);
  const tx = await template(page);
  const seq = await sequence(page, {
    status: "draft",
    steps: ["PT1H", "PT2H"].map((wait) => ({ wait, kind: "transactional", template_id: tx.id })),
  });
  const other = await context.newPage();
  await other.goto("/_/admin");
  await page.goto(`/_/admin/sequences/${seq.id}`);
  const first = page.getByTestId("step-wait").first();
  await expect(first).toHaveValue("PT1H");
  await page.getByTestId("btn-step-down").first().click();
  await expect(first).toHaveValue("PT2H");
  await logout(other);
  const paused = page.getByRole("dialog", { name: "Sign in to resume editing" });
  await expect(paused).toBeVisible();
  await login(other, second.username, PASSWORD);
  await paused.getByRole("button", { name: "Resume editing" }).click();
  await expect(paused.getByRole("alert")).toBeVisible();
  await logout(other);
  await login(other);
  await paused.getByRole("button", { name: "Resume editing" }).click();
  await expect(paused).toHaveCount(0);
  await expect(first).toHaveValue("PT2H");
  const path = `/api/sequences/${seq.id}`;
  expect((await api(page, path)).body.data.steps[0].wait).toBe("PT1H");
  await Promise.all([page.waitForEvent("load"), page.getByTestId("btn-save").click()]);
  expect((await api(page, path)).body.data.steps[0].wait).toBe("PT2H");
});

test("the editor saves what it shows, keeps what it hides and shows a refusal", async ({
  page,
}) => {
  await signIn(page);
  const tx = await template(page);
  await page.goto("/_/admin/sequences/new");
  const name = unique("made");
  await page.getByTestId("sequence-name-input").fill(name);
  await page.getByTestId("trigger-event").fill(unique("evt"));
  await page.getByTestId("step-template").selectOption(String(tx.id));
  await page.getByTestId("step-wait").fill("nonsense");
  await page.getByTestId("btn-save").click();
  // The API's own words, in the page, and nothing was created.
  await expect(page.getByTestId("error")).toContainText("steps.0.wait");
  await page.getByTestId("step-wait").fill("P1D");
  await page.getByTestId("btn-save").click();
  await page.waitForURL(/\/_\/admin\/sequences\/\d+$/);
  const id = page.url().split("/").pop();

  // Fields the form does not show survive a save.
  const stored = await api(page, `/api/sequences/${id}`);
  const step = stored.body.data.steps[0];
  const changed = await api(page, `/api/sequences/${id}`, "PUT", {
    ...stored.body.data,
    steps: [{ ...step, subject: "Kept subject", cap_policy: "skip", max_late: "PT6H" }],
  });
  expect(changed.status).toBe(200);
  await page.reload();
  await page.getByTestId("step-example").selectOption({ label: "Attribute compare" });
  await page.getByTestId("btn-add-step").click();
  await page.getByTestId("step-template").nth(1).selectOption(String(tx.id));
  // Saving an existing sequence reloads the page (the save answers, then the page reloads). The card count
  // is already 2 in the unsaved form, so wait for the reloaded page before any read of the page's context.
  await Promise.all([page.waitForEvent("load"), page.getByTestId("btn-save").click()]);
  await expect(page.getByTestId("step-card")).toHaveCount(2);
  const saved = (await api(page, `/api/sequences/${id}`)).body.data;
  expect(saved.steps[0]).toMatchObject({
    id: step.id,
    subject: "Kept subject",
    cap_policy: "skip",
    max_late: "PT6H",
    condition: { attr: "plan", op: "eq", value: "subscription" },
  });
  expect(saved.status).toBe("draft");

  // A condition that is not JSON stops in the page; one the API refuses shows its message.
  const editor = page.locator(".step-card .cm-content").first();
  await editor.fill("{ not json");
  // The check of what was typed comes later, and its message moves the button.
  const check = page.getByTestId("condition-error").first();
  await expect(check).toContainText("not valid JSON");
  await page.getByTestId("btn-save").click();
  await expect(page.getByTestId("error")).toContainText("not valid JSON");
  await editor.fill('{"attr": "plan", "op": "nope", "value": 1}');
  await expect(check).toContainText("op");
  await page.getByTestId("btn-save").click();
  await expect(page.getByTestId("error")).toContainText("steps.0.condition");

  await page.reload();
  await page.getByTestId("btn-activate").click();
  await expect(page.getByTestId("sequence-status")).toContainText("Active");
});

test("live enrollments are named before a save, and a viewer without SQL is refused it", async ({
  page,
}) => {
  await signIn(page);
  const tx = await template(page);
  const seq = await sequence(page, {
    reentry: "always",
    steps: [{ wait: "P1D", kind: "transactional", template_id: tx.id }],
  });
  const person = await subscriber(page);
  const made = await api(page, "/api/enrollments", "POST", {
    sequence_id: seq.id,
    subscriber_id: person.id,
  });
  expect(made.status).toBe(200);
  await page.goto(`/_/admin/sequences/${seq.id}`);
  await expect(page.getByTestId("live-warning")).toContainText("Active enrollments: 1");
  await expect(page.getByTestId("live-warning")).toContainText("Times already scheduled stay");
  await page.getByTestId("step-wait").fill("P2D");
  await page.getByTestId("btn-save").click();
  await expect(page.locator("dialog[open]")).toContainText("Active enrollments: 1");
  await confirmAndReload(page);
  await expect(page.getByTestId("step-wait")).toHaveValue("P2D");
  const row = (await api(page, `/api/enrollments/${made.body.data.id}`)).body.data;
  expect(row.due_at).toBe(made.body.data.due_at);

  const user = await createUser(page, ["sequences:get", "sequences:manage", "templates:get"]);
  await logout(page);
  await login(page, user.username, "e2e-user-password", `/_/admin/sequences/${seq.id}`);
  await page.locator(".step-card .cm-content").first().fill('{"sql": "subscribers.id > 0"}');
  await expect(page.getByTestId("condition-error")).toContainText("permission denied");
  await page.getByTestId("btn-save").click();
  await confirm(page);
  await expect(page.getByTestId("error")).toContainText("condition");
});

test("the explorer filters, pages, enrolls and cancels", async ({ page }) => {
  await signIn(page);
  const tx = await template(page);
  const seq = await sequence(page, {
    reentry: "always",
    steps: [{ wait: "P1D", kind: "transactional", template_id: tx.id }],
  });
  const people = [];
  for (let i = 0; i < 21; i += 1) {
    const person = await subscriber(page);
    people.push(person);
    expect(
      (
        await api(page, "/api/enrollments", "POST", {
          sequence_id: seq.id,
          subscriber_id: person.id,
        })
      ).status,
    ).toBe(200);
  }
  await page.goto(`/_/admin/sequences/enrollments?sequence_id=${seq.id}`);
  await expect(page.getByTestId("enrollment-row")).toHaveCount(20);
  await page.locator("nav.pagination a", { hasText: "2" }).click();
  await expect(page.getByTestId("enrollment-row")).toHaveCount(1);

  await page.goto("/_/admin/sequences/enrollments");
  await page.getByTestId("filter-sequence").selectOption(String(seq.id));
  await page.getByTestId("filter-subscriber").fill(people[3].email);
  await page.getByTestId("btn-filter").click();
  await expect(page.getByTestId("enrollment-row")).toHaveCount(1);
  await page.getByTestId("enrollment-row").getByTestId("btn-cancel").click();
  await confirm(page);
  await page.waitForLoadState("networkidle");
  await expect(page.getByTestId("enrollment-row")).toContainText("Canceled");
  await page.getByTestId("filter-subscriber").fill("");
  await page.getByTestId("filter-status").selectOption("canceled");
  await page.getByTestId("filter-exit-reason").fill("manual");
  await page.getByTestId("btn-filter").click();
  await expect(page.getByTestId("enrollment-row")).toHaveCount(1);

  const person = await subscriber(page);
  await page.getByTestId("btn-enroll").click();
  await page.getByTestId("enroll-sequence").selectOption(String(seq.id));
  await page.getByTestId("enroll-subscriber").fill(person.email);
  await page.getByTestId("btn-enroll-submit").click();
  await page.waitForURL(/\/_\/admin\/sequences\/enrollments\/\d+$/);
  await expect(page.getByTestId("timeline")).toContainText("Waiting for step 1");
});

test("the subscriber page shows that person's events, enrollments and sends", async ({ page }) => {
  await signIn(page);
  const tx = await template(page);
  const eventName = unique("evt");
  await sequence(page, {
    trigger: { event: eventName },
    steps: [{ wait: "PT0S", kind: "transactional", template_id: tx.id }],
  });
  const email = `${unique("tabs")}@example.com`;
  const sent = await api(page, "/api/subscriber-events", "POST", {
    subscriber: { email, name: "Tabs" },
    name: eventName,
    data: { plan: "pro" },
  });
  expect(sent.status).toBe(200);
  await mailFor(email);
  const id = sent.body.data.subscriber_id;
  await page.goto(`/_/admin/subscribers/${id}/events`);
  await expect(page.getByTestId("event-row")).toContainText(eventName);
  await expect(page.getByTestId("event-row")).toContainText('"plan": "pro"');
  await page.getByRole("tab", { name: "Enrollments" }).click();
  await expect(page.getByTestId("enrollment-row")).toHaveCount(1);
  await page.getByRole("tab", { name: "Sends" }).click();
  await expect(page.getByTestId("send-row")).toContainText(email);
});

test("hostile names, event data and attributes render as text", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page);
  const tx = await template(page);
  const name = hostile("sequence");
  const eventName = unique("evt");
  const seq = await sequence(page, {
    name,
    trigger: { event: eventName },
    exit_on: ["stop"],
    steps: [{ wait: "P1D", kind: "transactional", template_id: tx.id }],
  });
  const payload = hostile("payload");
  const attribute = hostile("attribute");
  const email = `${unique("hostile")}@example.com`;
  const made = await api(page, "/api/subscriber-events", "POST", {
    subscriber: { email, name: hostile("subscriber"), attribs: { note: attribute } },
    name: eventName,
    data: { [hostile("key")]: payload },
  });
  expect(made.status).toBe(200);
  const enrollment = made.body.data.enrollments.started[0].id;
  const subscriberID = made.body.data.subscriber_id;
  await api(page, "/api/subscriber-events", "POST", {
    subscriber: { email },
    name: "stop",
  });

  const clean = async () => {
    expect(await page.evaluate(() => window.pwned)).toBeUndefined();
    expect(await page.locator("section img, section b").count()).toBe(0);
    expect(errors).toEqual([]);
  };
  await page.goto("/_/admin/sequences");
  await expect(page.locator(`[data-testid="sequence-row"][data-id="${seq.id}"]`)).toContainText(
    name,
  );
  await clean();
  await page.goto(`/_/admin/sequences/${seq.id}`);
  await expect(page.getByTestId("sequence-name")).toHaveText(name);
  await clean();
  await page.goto(`/_/admin/sequences/enrollments?sequence_id=${seq.id}`);
  await expect(page.getByTestId("enrollment-row")).toContainText(name);
  await clean();
  await page.goto(`/_/admin/sequences/enrollments/${enrollment}`);
  await expect(page.getByTestId("timeline-data")).toContainText("onerror");
  await expect(page.getByTestId("timeline-sequence")).toHaveText(name);
  await clean();
  await page.goto(`/_/admin/subscribers/${subscriberID}/events`);
  await expect(page.getByTestId("event-row").first()).toBeVisible();
  await clean();
  await page.goto(`/_/admin/subscribers/${subscriberID}/enrollments`);
  await expect(page.getByTestId("enrollment-row")).toContainText(name);
  await clean();
  await page.goto(`/_/admin/subscribers/${subscriberID}/edit`);
  await expect(page.locator('textarea[name="attribs"]')).toHaveValue(/onerror/);
  await clean();
});

test("an enrollment hides its person from a viewer who can't read them", async ({ page }) => {
  await signIn(page);
  const seq = await sequence(page, {
    steps: [{ wait: "P1D", kind: "transactional", template_id: (await template(page)).id }],
  });
  const email = `${unique("private")}@example.com`;
  const street = unique("street");
  const made = await api(page, "/api/subscriber-events", "POST", {
    subscriber: { email },
    name: seq.trigger.event,
    data: { address: street },
  });
  expect(made.status).toBe(200);
  const enrollment = made.body.data.enrollments.started[0].id;
  await page.goto(`/_/admin/sequences/enrollments/${enrollment}`);
  await expect(page.getByTestId("timeline-data")).toContainText(street);
  await expect(
    page.locator(`a[href="/_/admin/subscribers/${made.body.data.subscriber_id}"]`),
  ).toHaveText(email);
  await expect(page.getByTestId("timeline-note")).toContainText("Only sends are recorded");
  await expect(page.getByTestId("timeline-hidden")).toHaveCount(0);

  const viewer = await createUser(page, ["sequences:get"]);
  await logout(page);
  await login(page, viewer.username, PASSWORD, `/_/admin/sequences/enrollments/${enrollment}`);
  await expect(page.getByTestId("timeline")).toContainText("Waiting for step 1");
  await expect(page.getByTestId("timeline-hidden")).toContainText("can't read this subscriber");
  await expect(page.getByTestId("timeline-data")).toHaveCount(0);
  await expect(page.locator("section.enrollments")).not.toContainText(email);
  await expect(page.locator("section.enrollments")).not.toContainText(street);
  await page.goto(`/_/admin/sequences/enrollments?sequence_id=${seq.id}`);
  await expect(page.getByTestId("enrollment-row")).toContainText(
    `#${made.body.data.subscriber_id}`,
  );
  await expect(page.getByTestId("enrollment-row")).not.toContainText(email);
});

test("template previews stay in the sandboxed frame", async ({ page }) => {
  await signIn(page);
  const made = await api(page, "/api/templates", "POST", {
    name: unique("hostile-tx"),
    type: "tx",
    subject: "s",
    body: `<img src=x onerror="parent.pwned=1"><script>parent.pwned=1</script>`,
  });
  const seq = await sequence(page, {
    status: "draft",
    steps: [{ wait: "PT0S", kind: "transactional", template_id: made.body.data.id }],
  });
  await page.goto(`/_/admin/sequences/${seq.id}`);
  await page.getByTestId("btn-step-preview").click();
  const frame = page.locator(".preview-modal iframe");
  await expect(frame).toHaveAttribute("sandbox", "");
  await expect(frame).toHaveAttribute("src", /\/api\/templates\/\d+\/preview/);
  expect(await page.evaluate(() => window.pwned)).toBeUndefined();
});

// B155f item 2 (D181): a gone or unreadable source record has no data, so the timeline shows no
// data block for it. The timeline's answer is the shape the API gives such a record
// (src/sequences/timeline.ts): a test stack has no source to delete a record from.
test("a trigger record the source no longer has shows no data block", async ({ page }) => {
  await signIn(page);
  const seq = await sequence(page, {
    steps: [{ wait: "P1D", kind: "transactional", template_id: (await template(page)).id }],
  });
  const made = await api(page, "/api/subscriber-events", "POST", {
    subscriber: { email: `${unique("gone")}@example.com` },
    name: seq.trigger.event,
    data: { plan: "pro" },
  });
  expect(made.status).toBe(200);
  const enrollment = made.body.data.enrollments.started[0].id;
  for (const unavailable of ["missing", "source_error"]) {
    await page.route(`**/api/enrollments/${enrollment}/timeline`, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.data.entries = body.data.entries.map((entry) =>
        entry.type === "trigger"
          ? { ...entry, name: null, data: null, external_id: "rec123456789abc", unavailable }
          : entry,
      );
      await route.fulfill({ response, json: body });
    });
    await page.goto(`/_/admin/sequences/enrollments/${enrollment}`);
    await expect(page.locator('[data-testid="timeline-entry"][data-type="trigger"]')).toContainText(
      "rec123456789abc",
    );
    await expect(page.getByTestId("timeline-data")).toHaveCount(0);
    await expect(page.getByTestId("timeline")).not.toContainText("null");
    await page.unroute(`**/api/enrollments/${enrollment}/timeline`);
  }
  // The same enrollment's real trigger keeps its data.
  await page.goto(`/_/admin/sequences/enrollments/${enrollment}`);
  await expect(page.getByTestId("timeline-data")).toContainText("pro");
});

// B155f item 3 (D181): an external sequence refuses a condition in the filter, so its hint says so.
test("the trigger filter's hint follows the sequence's source", async ({ page }) => {
  await signIn(page);
  await page.goto("/_/admin/sequences/new");
  const events = page.getByTestId("trigger-where-help");
  const external = page.getByTestId("trigger-where-help-external");
  await expect(events).toBeVisible();
  await expect(events).toContainText("or a condition");
  await expect(external).toBeHidden();
  await page.getByTestId("sequence-source").selectOption("external");
  await expect(external).toBeVisible();
  await expect(external).toContainText("History condition");
  await expect(external).not.toContainText("or a condition");
  await expect(events).toBeHidden();
});

test("a changed wait is applied to waiting enrollments on request", async ({ page }) => {
  await signIn(page);
  const tx = await template(page);
  const seq = await sequence(page, {
    reentry: "always",
    steps: [
      { wait: "P1D", kind: "transactional", template_id: tx.id },
      { wait: "P3D", kind: "transactional", template_id: tx.id },
    ],
  });
  const person = await subscriber(page);
  const made = await api(page, "/api/enrollments", "POST", {
    sequence_id: seq.id,
    subscriber_id: person.id,
  });
  expect(made.status).toBe(200);
  await page.goto(`/_/admin/sequences/${seq.id}`);
  // B155f item 6 (D181): each step's button names its step, visibly and by accessible name.
  const button = page.getByRole("button", { name: "Apply step 1's wait to waiting enrollments" });
  await expect(button).toHaveText("Apply step 1's wait to waiting enrollments");
  await expect(
    page.getByRole("button", { name: "Apply step 2's wait to waiting enrollments" }),
  ).toHaveText("Apply step 2's wait to waiting enrollments");
  await expect(page.getByTestId("btn-step-reschedule")).toHaveCount(2);
  await expect(button).toBeEnabled();
  await page.getByTestId("step-wait").first().fill("P2D");
  await expect(button).toBeDisabled();
  await page.getByTestId("btn-save").click();
  await confirmAndReload(page);
  // The reloaded page shows the saved wait before any read or click: the button was enabled before the reload too.
  await expect(page.getByTestId("step-wait").first()).toHaveValue("P2D");
  const kept = (await api(page, `/api/enrollments/${made.body.data.id}`)).body.data;
  expect(kept.due_at).toBe(made.body.data.due_at);
  await expect(button).toBeEnabled();
  await button.click();
  await confirm(page);
  // Only the reschedule's own toast counts: the save's "updated" toast may still be on the page.
  await expect(
    page
      .locator("ot-toast, .toast, [role=status]")
      .filter({ hasText: "1 enrollments rescheduled" }),
  ).toHaveCount(1);
  const moved = (await api(page, `/api/enrollments/${made.body.data.id}`)).body.data;
  expect(Date.parse(moved.due_at) - Date.parse(made.body.data.due_at)).toBe(86_400_000);
});

test("a step condition is checked as it is typed", async ({ page }) => {
  await signIn(page);
  const tx = await template(page);
  const seq = await sequence(page, {
    steps: [{ wait: "P1D", kind: "transactional", template_id: tx.id }],
  });
  await page.goto(`/_/admin/sequences/${seq.id}`);
  const editor = page.locator(".step-card .cm-content").first();
  await editor.fill('{"attr": "status", "op": "nope", "value": "x"}');
  await expect(page.getByTestId("condition-error")).toContainText("op");
  await editor.fill('{"attr": "status", "op": "eq", "value": "enabled"}');
  await expect(page.getByTestId("condition-error")).toBeHidden();
});

test("step aggregates are checked on save, kept as parsed JSON and refused with the API's words", async ({
  page,
}) => {
  await signIn(page);
  const tx = await template(page);
  const seq = await sequence(page, {
    steps: [{ wait: "P1D", kind: "transactional", template_id: tx.id }],
  });
  const editor = () => page.getByTestId("step-aggregates").locator(".cm-content");
  // Typed the way a person types: a fill with several lines reaches the editor by another path.
  const typed = async (text) => {
    await editor().click();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type(text);
  };
  const storedAggregates = async () =>
    (await api(page, `/api/sequences/${seq.id}`)).body.data.steps[0].aggregates;
  // The editor's own text, parsed: the shown value is compared as JSON, not as typed.
  const shown = async () => JSON.parse(await editor().textContent());

  const valid = {
    items: { event: unique("item"), fn: "count" },
    total: { event: unique("item"), fn: "sum", field: "data.units", since: "P30D" },
  };
  await page.goto(`/_/admin/sequences/${seq.id}`);
  await typed(JSON.stringify(valid));
  const loaded = page.waitForEvent("load");
  await page.getByTestId("btn-save").click();
  await loaded;
  expect(await storedAggregates()).toEqual(valid);
  await page.reload();
  await expect(async () => expect(await shown()).toEqual(valid)).toPass();

  // Malformed JSON is refused in the page, before anything is sent.
  await typed('{"items": {"event": ');
  await page.getByTestId("btn-save").click();
  await expect(page.getByTestId("error")).toContainText("is not valid JSON");
  await page.reload();
  expect(await storedAggregates()).toEqual(valid);

  // The API's own refusal: an unknown function, then a count that names a field.
  await typed(JSON.stringify({ items: { event: "item", fn: "max" } }));
  await page.getByTestId("btn-save").click();
  await expect(page.getByTestId("error")).toContainText("steps.0.aggregates.items.fn");
  await page.reload();
  expect(await storedAggregates()).toEqual(valid);

  await typed(JSON.stringify({ items: { event: "item", fn: "count", field: "data.units" } }));
  await page.getByTestId("btn-save").click();
  await expect(page.getByTestId("error")).toContainText("steps.0.aggregates.items.field");
  await page.reload();
  expect(await storedAggregates()).toEqual(valid);
});

test("the activity tab shows views and clicks from a real campaign and clears them", async ({
  page,
}) => {
  await signIn(page);
  // Per-subscriber activity is recorded only with individual tracking; put the setting back after.
  const settings = await api(page, "/api/settings");
  const tracking = settings.body.data["privacy.individual_tracking"];
  expect((await api(page, "/api/settings/privacy.individual_tracking", "PUT", true)).status).toBe(
    200,
  );
  try {
    await activityTab(page);
  } finally {
    await api(page, "/api/settings/privacy.individual_tracking", "PUT", tracking);
  }
});

// What the real-API test above cannot make: a click whose URL is not HTTP and rows that belong to
// no campaign (a view of a send, a click on a deleted campaign). The API answers are fixed here.
test("the activity tab gives a non-HTTP click URL no link and shows rows without a campaign", async ({
  page,
}) => {
  await signIn(page);
  const person = await subscriber(page);
  await page.route(`**/api/subscribers/${person.id}/activity**`, (route) =>
    route.fulfill({
      json: {
        data: {
          campaign_views: [
            {
              id: 7,
              name: "Spring <b>sale</b>",
              subject: "Hello",
              view_count: 3,
              last_viewed_at: "2026-01-02T03:04:05Z",
            },
            {
              id: null,
              name: null,
              subject: null,
              view_count: 2,
              last_viewed_at: "2026-01-01T03:04:05Z",
            },
          ],
          link_clicks: [
            {
              url: "https://example.com/a",
              campaign_id: 7,
              campaign_name: "Spring <b>sale</b>",
              campaign_subject: "Hello",
              click_count: 4,
              last_clicked_at: "2026-01-02T03:04:05Z",
            },
            {
              url: "javascript:alert(1)",
              campaign_id: null,
              campaign_name: null,
              campaign_subject: null,
              click_count: 1,
              last_clicked_at: "2026-01-01T03:04:05Z",
            },
          ],
        },
      },
    }),
  );
  await page.goto(`/_/admin/subscribers/${person.id}`);
  await expect(page.getByTestId("view-row")).toHaveCount(2);
  await expect(page.getByTestId("view-row").first()).toContainText("Spring <b>sale</b>");
  // The row without a campaign still counts its views but links to nothing.
  const orphanView = page.getByTestId("view-row").nth(1);
  await expect(orphanView).toContainText("2");
  await expect(orphanView.locator("a")).toHaveCount(0);
  await expect(page.getByTestId("click-row")).toHaveCount(2);
  const javascript = page.getByTestId("click-row").nth(1);
  await expect(javascript.locator(".link-click-url")).toContainText("javascript:alert(1)");
  await expect(javascript.locator("a")).toHaveCount(0);
  await expect(page.locator("[data-testid=click-row] a[href^='javascript']")).toHaveCount(0);
  await expect(
    page.getByTestId("click-row").first().locator("a[href^='https://example.com']"),
  ).toHaveCount(1);
});

async function activityTab(page) {
  const list = await api(page, "/api/lists", "POST", {
    name: unique("activity"),
    type: "private",
    optin: "single",
  });
  expect(list.status).toBe(200);
  const person = await subscriber(page, {
    lists: [list.body.data.id],
    preconfirm_subscriptions: true,
  });
  const name = `Spring <b>sale</b> ${unique("activity")}`;
  const made = await api(page, "/api/campaigns", "POST", {
    name,
    subject: "Hello",
    lists: [list.body.data.id],
    content_type: "html",
    type: "regular",
    messenger: "email",
    body: '<p><a href="{{ "https://example.com/a" | track_link }}">go</a></p>',
  });
  expect(made.status).toBe(200);
  const campaign = made.body.data;
  expect(
    (await api(page, `/api/campaigns/${campaign.id}/status`, "PUT", { status: "running" })).status,
  ).toBe(200);

  // The tracked address is the one the delivered mail carries.
  const [mail] = await mailFor(person.email);
  const body = mail.body.replaceAll(/=\r?\n/g, "").replaceAll("=3D", "=");
  const link = /\/link\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}/.exec(body)?.[0];
  expect(link).toBeTruthy();
  for (let i = 0; i < 2; i++) {
    const followed = await page.request.get(link, { maxRedirects: 0 });
    expect([followed.status(), followed.headers().location]).toEqual([
      307,
      "https://example.com/a",
    ]);
  }
  const pixel = await page.request.get(`/campaign/${campaign.uuid}/${person.uuid}/px.png`);
  expect(pixel.status()).toBe(200);

  // Views and clicks are written behind the response; the API says when they have landed.
  await expect
    .poll(async () => {
      const seen = await api(page, `/api/subscribers/${person.id}/activity`);
      return [
        seen.body.data.campaign_views.reduce((n, v) => n + v.view_count, 0),
        seen.body.data.link_clicks.reduce((n, c) => n + c.click_count, 0),
      ];
    })
    .toEqual([1, 2]);
  await page.goto(`/_/admin/subscribers/${person.id}`);
  await expect(page.getByTestId("stat-views")).toHaveText("1");
  // Campaigns counts campaigns: a view that belongs to a send has no campaign and adds none.
  await expect(page.getByTestId("stat-campaigns")).toHaveText("1");
  await expect(page.getByTestId("stat-clicks")).toHaveText("2");
  await expect(page.getByTestId("view-row")).toHaveCount(1);
  await expect(page.getByTestId("view-row").first()).toContainText(name);
  await expect(
    page.getByTestId("click-row").first().locator("a[href^='https://example.com']"),
  ).toHaveCount(1);
  await page.getByTestId("btn-views-actions").click();
  await page.getByTestId("btn-clear-campaign_views").click();
  const cleared = page.waitForResponse(
    (r) => r.url().endsWith("/activity/campaign_views") && r.request().method() === "DELETE",
  );
  await confirm(page);
  expect((await cleared).status()).toBe(200);
  await expect(page.getByTestId("stat-views")).toHaveText("0");
  await expect(page.getByTestId("view-row")).toHaveCount(0);
  await expect(page.getByTestId("stat-clicks")).toHaveText("2");
  const after = await api(page, `/api/subscribers/${person.id}/activity`);
  expect(after.body.data.campaign_views).toEqual([]);
  expect(after.body.data.link_clicks).toHaveLength(1);
}
