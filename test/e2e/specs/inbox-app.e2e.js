// The inbox app's settings, and its service worker with a push made up by the browser
// (docs/design/16-inbox.md, sections 8 and 10).
import {
  broken,
  composer,
  conversation,
  dropRequestLimits,
  expect,
  hold,
  oneFile,
  openInbox,
  PHONE,
  row,
  saved,
  startMessage,
  stopClock,
  test,
} from "../inbox-helpers.js";
import { part, productTimer } from "../watch.js";

test.use({ serviceWorkers: "allow" });

const ready = async (page, context) => {
  const found = context.serviceWorkers()[0] ?? context.waitForEvent("serviceworker");
  await openInbox(page);
  await page.evaluate(async () => void (await navigator.serviceWorker.ready));
  const worker = await found;
  // A headless browser never grants notifications, so this keeps what the worker shows, with the
  // browser's own rule that a repeated tag replaces.
  await worker.evaluate(() => {
    self.shown = [];
    ServiceWorkerRegistration.prototype.showNotification = async (title, options) => {
      const { body, tag, data } = options;
      self.shown = self.shown.filter((item) => !tag || item.tag !== tag);
      self.shown.push({ title, body, tag, data });
    };
    navigator.setAppBadge = async (count) => void (self.badge = count);
    navigator.clearAppBadge = async () => void (self.badge = 0);
  });
  return worker;
};
const push = (worker, data) =>
  worker.evaluate(async (text) => {
    const waits = [];
    const event = new self.PushEvent("push", text === null ? {} : { data: text });
    event.waitUntil = (promise) => waits.push(promise);
    self.dispatchEvent(event);
    await Promise.all(waits);
    return self.shown;
  }, data);

test("a mailbox is added, edited and deleted", async ({ page, server }) => {
  await openInbox(page, "/_/settings/mailboxes");
  await page.getByRole("button", { name: "Add mailbox" }).last().click();
  await page.getByRole("textbox", { name: "Address" }).fill("team@kite.example");
  await page.getByRole("textbox", { name: "Your name" }).fill("Kite Team");
  await page.getByRole("button", { name: "Add an address" }).click();
  await page.getByRole("textbox", { name: "Address 1" }).fill("hi@kite.example");
  await page.getByRole("textbox", { name: "Signature" }).click();
  await page.keyboard.type("Fly safe");
  await page.getByRole("button", { name: "Add mailbox" }).click();
  await expect(page.getByText("Mailbox added")).toBeVisible();
  await expect(page.getByText("also hi@kite.example")).toBeVisible();

  const boxes = (
    await (await page.request.get("/api/instance/inbox/projects/kite/mailboxes")).json()
  ).data;
  const team = boxes.find((box) => box.address === "team@kite.example");
  await page.goto(`/_/inbox/kite/inbox?mailbox=${encodeURIComponent(team.uuid)}`);
  await page.getByRole("button", { name: "Compose" }).click();
  await expect(composer(page).getByRole("textbox", { name: "Message" })).toContainText("Fly safe");

  await page.goto("/_/inbox/_/settings/mailboxes");
  await page.getByRole("button", { name: "Edit team@kite.example" }).click();
  await page.getByRole("button", { name: "Delete mailbox" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: /^Delete mailbox/ })
    .click();
  await expect(page.getByText("Mailbox deleted")).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit team@kite.example" })).toHaveCount(0);
  expect(server.origin).toBeTruthy();
});

test("an address another mailbox has is refused in words", async ({ page }) => {
  await openInbox(page, "/_/settings/mailboxes?edit=kite");
  await page.getByRole("textbox", { name: "Address" }).fill("nonsense");
  await page.getByRole("button", { name: "Add mailbox" }).click();
  await expect(page.getByRole("alert")).toContainText(`"nonsense" isn't a full email address`);
  await page.getByRole("textbox", { name: "Address" }).fill("hello@acme.example");
  await page.getByRole("button", { name: "Add mailbox" }).click();
  await expect(page.getByRole("alert")).toContainText(/hello@acme\.example|already|taken/i);
});

test("mail without a mailbox leads to adding its address", async ({ page }) => {
  await openInbox(page);
  await page.getByRole("link", { name: /Undelivered mail/ }).click();
  const item = page.getByRole("listitem").filter({ hasText: "Oak samples" });
  await item.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("It isn't delivered yet")).toBeVisible();
  await item.getByRole("link", { name: "Add this address" }).click();
  await expect(page.getByRole("textbox", { name: "Address" })).toHaveValue("sales@acme.example");
  await page.goBack();
  await item.getByRole("button", { name: "Delete" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(item).toHaveCount(0);
});

const report = {
  level: "verified",
  domain: "evil.example",
  spf: "pass",
  dkim: "pass",
  dmarc: "pass",
  claims: null,
  unclear_sender: false,
  reply_to: null,
};
for (const [what, sender, badge, title, text] of [
  [
    "a borrowed name",
    { level: "suspicious", claims: "PayPal" },
    "Name doesn't match",
    'The name shows "PayPal", but this comes from evil.example',
    "Unless you know evil.example, treat this as someone pretending to be PayPal",
  ],
  [
    "several senders",
    { level: "unverified", unclear_sender: true },
    "Not verified",
    "Its sender line can't be read as one address",
    "Be careful with links",
  ],
  [
    "an unproven address",
    { level: "unconfirmed", dmarc: "none" },
    "",
    "We can't confirm that this comes from evil.example",
    "(DMARC) gave no result",
  ],
  [
    "mail without checks",
    { level: "unchecked", spf: "none", dkim: "none", dmarc: "none" },
    "",
    "The sender wasn't checked",
    "without check results",
  ],
]) {
  test(`the sender of ${what} is described, and its links can be checked again`, async ({
    page,
    server,
  }) => {
    await server.mock("unrouted", [
      {
        id: 31,
        from: { name: "Someone", address: "a@evil.example" },
        sender: { ...report, ...sender },
        subject: "Your account",
        recipients: ["sales@acme.example"],
        received_at: new Date().toISOString(),
      },
    ]);
    let lookups = 0;
    let fails = true;
    await page.route("**/unrouted/31/links", (route) => {
      lookups++;
      return fails
        ? route.fulfill({ status: 503, json: { message: "Try again." } })
        : route.fulfill({
            json: {
              data: {
                hosts: [{ host: "evil.example", count: 1 }],
                disguised: [{ shown: "paypal.com", host: "evil.example" }],
              },
            },
          });
    });
    await page.route("**/unrouted/31/document*", (route) =>
      route.fulfill({ contentType: "text/html", body: "<p>Hello</p>" }),
    );
    await page.route("**/unrouted/31", (route) =>
      route.fulfill({
        json: {
          data: {
            sender: { ...report, ...sender },
            has_virus: false,
            has_remote_images: false,
            attachments: [],
          },
        },
      }),
    );
    await openInbox(page, "/_/settings/unrouted");
    const item = page.getByRole("listitem").filter({ hasText: "Your account" });
    await expect(item).toBeVisible();
    for (const known of ["Name doesn't match", "Not verified", "Probably fake"]) {
      await expect(item.getByText(known, { exact: true })).toHaveCount(known === badge ? 1 : 0);
    }
    await item.getByRole("button", { name: "Read message" }).click();
    await expect(item).toContainText(title);
    await expect(item).toContainText(text);
    const how = item.getByRole("button", { name: "How we know" });
    await expect(how).toBeVisible();
    if ((await how.getAttribute("aria-expanded")) === "false") {
      expect(lookups).toBe(0);
      await how.click();
    }
    await expect(item).toContainText("Its links couldn't be checked.");
    fails = false;
    await item.getByRole("button", { name: "Check again" }).click();
    await expect(item).toContainText("A link shows paypal.com, but leads to evil.example.");
    await expect(item).not.toContainText("None leads to");
  });
}

test("undelivered mail can be read before deciding about it", async ({ page }) => {
  await openInbox(page, "/_/settings/unrouted");
  const item = page.getByRole("listitem").filter({ hasText: "Oak samples" });
  await expect(item).toContainText("Not verified");
  await item.getByRole("button", { name: "Read message" }).click();
  await expect(item).toContainText("We couldn't verify that this came from halefurniture.example");
  await expect(item).toContainText("Its links lead to pay.elsewhere.example (2)");
  await expect(item).toContainText("Attachments: oak-samples.pdf");
  await item.getByRole("button", { name: "Show original" }).click();
  const original = page.getByRole("dialog", { name: "Original message" });
  await expect(original).toContainText("Subject: Oak samples, are you the right person?");
  await expect(original.getByRole("link", { name: "Download" })).toBeVisible();
  await original.getByRole("button", { name: "Close" }).click();
  await item.getByRole("button", { name: "Hide message" }).click();
  await expect(item.getByRole("button", { name: "Read message" })).toBeVisible();
  await expect(item).not.toContainText("oak-samples.pdf");
});

test("mail whose address moved shows why it waits, and trying again is what helps", async ({
  page,
  server,
}) => {
  const reason =
    "Address ownership may have changed since this message arrived. Check the recipients before retrying.";
  await server.mock("reason", { subject: "Oak samples, are you the right person?", reason });
  await server.mock("reason", {
    subject: "Your stand number for March",
    reason: "Mailbox repair failed in acme. The mailbox could not be read.",
  });
  await openInbox(page, "/_/settings/unrouted");
  const moved = page.getByRole("listitem").filter({ hasText: "Oak samples" });
  const adds = moved.getByRole("link", { name: "Add this address" });
  await expect(moved).toContainText(reason);
  await expect(moved).toContainText('It waits until you choose "Try again".');
  await expect(adds).toHaveCount(0);
  // Another reason doesn't change that no mailbox takes this one's address.
  const failed = page.getByRole("listitem").filter({ hasText: "Your stand number" });
  await expect(failed).toContainText("Mailbox repair failed in acme.");
  await expect(failed.getByRole("link", { name: "Add this address" })).toBeVisible();

  await moved.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("It isn't delivered yet")).toBeVisible();
  // No mailbox takes the address, so there is nobody the retry could approve.
  await expect(moved).toContainText(reason);
  await expect(adds).toHaveCount(0);

  // Adding the address delivers other mail for it by itself, and this one only on a retry.
  const add = (address) =>
    page.evaluate(async (value) => {
      const { value: token } = await cookieStore.get("instance_csrf");
      const answer = await fetch("/api/instance/inbox/projects/acme/mailboxes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
        body: JSON.stringify({ address: value }),
      });
      return answer.status;
    }, address);
  expect(await add("sales@acme.example")).toBe(200);
  await page.reload();
  await expect(moved).toContainText(reason);
  await moved.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Delivered to the mailbox")).toBeVisible();
  await expect(moved).toHaveCount(0);
  expect(await add("events@acme.example")).toBe(200);
  await page.reload();
  await expect(failed).toContainText("info@acme.example");
  await expect(failed).not.toContainText("events@acme.example");
  expect(await add("info@acme.example")).toBe(200);
  await page.reload();
  await expect(page.getByText("Nothing here.")).toBeVisible();
});

test("a message that is gone meanwhile says so", async ({ page, server }) => {
  await openInbox(page, "/_/settings/unrouted");
  const moved = page.getByRole("listitem").filter({ hasText: "Oak samples" });
  await expect(moved).toBeVisible();
  await server.mock("routed", { subject: "Oak samples, are you the right person?" });
  await moved.getByRole("button", { name: "Delete" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("no longer waiting")).toBeVisible();
  await expect(moved).toHaveCount(0);
});

test("late mail with an ownership change can be approved in place", async ({ page, server }) => {
  await server.mock("waiting", [
    {
      id: 21,
      ses_id: "changed",
      recipients: ["office@example.org"],
      reason:
        "Address ownership may have changed since this message arrived. Check the recipients before retrying. Retrying",
      received_at: new Date(0).toISOString(),
      delete_from_s3: false,
      dismiss_label: "Dismiss",
    },
  ]);
  await page.route("**/unrouted/21", async (route) => {
    expect(route.request().method()).toBe("POST");
    await server.mock("waiting", []);
    return route.fulfill({ json: { data: { delivered: true } } });
  });
  await openInbox(page, "/_/settings/unrouted");
  const row = page.getByRole("listitem").filter({ hasText: "office@example.org" });
  await expect(row).toContainText("Address ownership may have changed");
  await expect(row).toContainText("Check S3 access");
  await row.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Delivered to the mailbox")).toBeVisible();
  await expect(row).toHaveCount(0);
});

test("late mail is listed with its reason and can be dismissed", async ({ page, server }) => {
  const late = {
    received_at: new Date(0).toISOString(),
    delete_from_s3: false,
    dismiss_label: "Dismiss",
  };
  await server.mock("waiting", [
    {
      ...late,
      id: 7,
      ses_id: "late-one",
      reason: "The project is on hold",
      recipients: ["office@example.org"],
    },
    { ...late, id: 8, ses_id: "late-three", reason: "Retrying" },
    {
      ...late,
      id: 9,
      ses_id: "late-two",
      reason: "No mail headers",
      delete_from_s3: true,
      dismiss_label: "Delete original from S3",
    },
  ]);
  await openInbox(page, "/_/settings/unrouted");
  const first = page.getByRole("listitem").filter({ hasText: "late-one" });
  await expect(first).toContainText("The project is on hold");
  await expect(first).toContainText("Still waiting for delivery to office@example.org");
  await expect(page.getByText("tried again by itself")).toHaveCount(0);
  await first.getByRole("button", { name: "Dismiss" }).click();
  const question = page.getByRole("alertdialog");
  await expect(question).toContainText("This deletes nothing in Amazon S3");
  await question.getByRole("button", { name: "Dismiss" }).click();
  await expect(first).toHaveCount(0);

  await expect(page.getByRole("listitem").filter({ hasText: "late-three" })).toContainText(
    "It couldn't be delivered yet. The server keeps trying. If this stays, check S3 access and whether the project is on hold. If it then shows up below, it needs your decision there.",
  );

  // Delivered meanwhile, so there is nothing to dismiss.
  await page.route("**/waiting/9", async (route) => {
    await server.mock("waiting", []);
    return route.fallback();
  });
  const second = page.getByRole("listitem").filter({ hasText: "late-two" });
  await second.getByRole("button", { name: "Delete original from S3" }).click();
  await expect(question).toContainText("deleted from Amazon S3 too");
  await question.getByRole("button", { name: "Delete original from S3" }).click();
  await expect(page.getByText("no longer waiting")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Late mail" })).toHaveCount(0);
});

const lateMail = (id, reason) => ({
  id,
  ses_id: `late-${id}`,
  reason,
  received_at: new Date().toISOString(),
  dismiss_label: "Dismiss",
  delete_from_s3: false,
});

for (const delivered of [true, false]) {
  test(`late mail confirms a repair check when delivered is ${delivered}`, async ({
    page,
    server,
  }) => {
    await server.mock("waiting", [
      {
        ...lateMail(22, "Mailbox repair failed. Release the project restore hold."),
        recipients: ["service@example.org"],
        retry_repair: true,
      },
    ]);
    await page.route("**/unrouted/22", async (route) => {
      expect(route.request().method()).toBe("POST");
      await server.mock("waiting", []);
      return route.fulfill({ json: { data: { delivered } } });
    });
    await openInbox(page, "/_/settings/unrouted");
    const row = page.getByRole("listitem").filter({ hasText: "service@example.org" });
    await expect(row).toContainText("Repair pending for service@example.org");
    await row.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("The server checked the message.")).toBeVisible();
    await expect(row).toHaveCount(0);
  });
}

test("late mail that needs a decision shows up on the open page", async ({ page, server }) => {
  // By the clock: coming back to the window reads every list again anyway.
  await page.clock.install();
  await dropRequestLimits(page);
  const look = () => page.clock.runFor(21_000);
  await server.mock("unrouted", []);
  await server.mock("waiting", [lateMail(1, "Retrying")]);
  await openInbox(page, "/_/settings/unrouted");
  await expect(page.getByText("If it then shows up below, it needs your decision")).toBeVisible();
  await expect(page.getByText("Nothing here.")).toBeVisible();

  await server.mock("waiting", []);
  await server.mock("unrouted", [
    {
      id: 1,
      from: { name: "", address: "ida@fjord.example" },
      sender: { level: "verified", domain: "fjord.example" },
      subject: "Moved while you looked",
      recipients: ["sales@acme.example"],
      received_at: new Date().toISOString(),
      reason:
        "Address ownership may have changed since this message arrived. Check the recipients before retrying.",
    },
  ]);
  await look();
  const moved = page.getByRole("listitem").filter({ hasText: "Moved while you looked" });
  await expect(moved.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Late mail" })).toHaveCount(0);

  // The number can stay the same when the mail doesn't.
  await server.mock("waiting", [lateMail(2, "Object missing")]);
  await look();
  await expect(page.getByText("ID late-2")).toBeVisible();
  await server.mock("waiting", [lateMail(3, "Object missing")]);
  await look();
  await expect(page.getByText("ID late-3")).toBeVisible();
  await expect(page.getByText("ID late-2")).toHaveCount(0);
});

test("late mail says what became of it and where to act", async ({ page, server }) => {
  const missing =
    "The original is missing from S3 and a mailbox copy could not be verified. Restore the original under the same key, then choose Repair mail from S3.";
  const encrypted =
    "Leave Message encryption off in the SES receipt rule. Use the S3 bucket’s server-side encryption.";
  await server.mock(
    "waiting",
    [
      ["gone", "Object missing"],
      ["encrypted", encrypted],
      ["repair", missing],
    ].map(([ses_id, reason], index) => ({
      id: index + 1,
      ses_id,
      reason,
      received_at: new Date().toISOString(),
      dismiss_label: "Dismiss",
      delete_from_s3: false,
    })),
  );
  await openInbox(page, "/_/settings/unrouted");
  const late = (id) => page.getByRole("listitem").filter({ hasText: `ID ${id}` });
  await expect(late("gone")).toContainText("the original is no longer in Amazon S3");
  await expect(late("gone")).not.toContainText("Object missing");
  await expect(late("encrypted")).toContainText("the original is encrypted");
  await expect(late("encrypted")).toContainText(encrypted);
  await expect(late("repair")).toContainText(missing);
  await expect(late("repair")).toContainText("in the instance's settings, under Inbox");
});

/** The mock's import takes 8 s (`advance` in test/inbox/mock-server.ts), and the app looks every 2 s. */
const importEnd = (work) => productTimer("the end of the import", 10_000, work);

test("an import shows a wrong password, then its progress, and can be cancelled", async ({
  page,
  server,
}) => {
  await openInbox(page, "/_/settings/import");
  await page.getByRole("textbox", { name: "Email address there" }).fill("robin@gmail.example");
  const password = page.getByLabel("App password");
  await part("a refused sign-in", async () => {
    await password.fill("wrong");
    await page.getByRole("button", { name: "Start import" }).click();
    await expect(
      page.getByRole("listitem").getByText("The mail server refused the sign-in"),
    ).toBeVisible();
    await expect(page.getByText("You can close this page")).toHaveCount(0);
    await expect(password).toHaveValue("");
  });
  await part("an import on its way", async () => {
    // Otherwise a slow answer lets it finish before the cancel gets there.
    await server.mock("holdImport");
    await password.fill("abcd efgh");
    const request = page.waitForRequest(/import\/imap$/);
    await page.getByRole("button", { name: "Start import" }).click();
    expect((await request).postDataJSON()).toMatchObject({
      host: "imap.gmail.com",
      username: "robin@gmail.example",
      include: [],
    });
    await expect(page.getByRole("listitem").getByText("You can close this page")).toBeVisible();
    await expect(password).toHaveValue("");
    await expect(page.getByRole("meter")).toBeVisible();
  });
  await part("a start beside it", async () => {
    // A refused start leaves no password behind either.
    await password.fill("second");
    await page.getByRole("button", { name: "Start import" }).click();
    await expect(page.getByRole("alert")).toContainText("cancel it below");
    await expect(password).toHaveValue("");
    // The folders that are left out don't count.
    await expect(page.getByText(/ of (420|180|1,310)$/)).toBeVisible();
  });
  await part("its cancel", async () => {
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(page.getByText("You can close this page")).toHaveCount(0);
    await expect(page.getByText("Not imported: Spam (37 messages).")).toContainText(
      "Move messages you want to keep to another folder and run the import again.",
    );
    await expect(page.getByText("Not imported: Drafts (37 messages).")).toContainText(
      'choose "Drafts" above',
    );
  });
  await part("an import that finishes", async () => {
    await page.getByRole("combobox", { name: "Import from" }).click();
    await page.getByRole("option", { name: "Another provider" }).click();
    await page.getByRole("textbox", { name: "IMAP server" }).fill("https://mail.example.com");
    await password.fill("abcd");
    await page.getByRole("button", { name: "Start import" }).click();
    await expect(page.getByRole("alert")).toContainText("without https:// or a path");
    await page.getByRole("textbox", { name: "IMAP server" }).fill("mail.example.com");
    const port = page.getByRole("textbox", { name: "Port" });
    await expect(port).toHaveValue("993");
    await port.fill("99999");
    await page.getByRole("button", { name: "Start import" }).click();
    await expect(page.getByRole("alert")).toContainText("a number from 1 to 65535");
    await port.fill("1993");
    await page.getByRole("checkbox", { name: "Drafts" }).click();
    const other = page.waitForRequest(/import\/imap$/);
    await page.getByRole("button", { name: "Start import" }).click();
    expect((await other).postDataJSON()).toMatchObject({
      host: "mail.example.com",
      port: 1993,
      include: ["drafts"],
    });
    await importEnd(async () => {
      await expect(page.getByText("3 messages left out")).toBeVisible();
      await expect(page.getByText("Finished", { exact: true })).toBeVisible();
    });
  });
  await part("a port in the server's name", async () => {
    // A port written with the server's name is the one that counts.
    await page.getByRole("textbox", { name: "IMAP server" }).fill("mail.example.com:70000");
    await password.fill("abcd");
    await page.getByRole("button", { name: "Start import" }).click();
    await expect(page.getByRole("alert")).toContainText("a number from 1 to 65535");
    await page.getByRole("textbox", { name: "IMAP server" }).fill("mail.example.com:143");
    const withPort = page.waitForRequest(/import\/imap$/);
    await page.getByRole("button", { name: "Start import" }).click();
    expect((await withPort).postDataJSON()).toMatchObject({ host: "mail.example.com", port: 143 });
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: PHONE });

  test("a reader who scrolls away during the sign-in stays there", async ({ page }) => {
    await openInbox(page, "/_/settings/import");
    await page.getByRole("textbox", { name: "Email address there" }).fill("robin@gmail.example");
    await page.getByLabel("App password").fill("abcd");
    const list = await hold(page, "**/import/jobs");
    await page.getByRole("button", { name: "Start import" }).click();
    const card = page.getByRole("listitem").filter({ hasText: "robin@gmail.example" });
    await expect(card).toContainText("Signing in");
    await expect(card).toBeInViewport({ ratio: 1 });
    const top = async () => (await card.boundingBox()).y;
    const before = await top();
    await page.getByRole("textbox", { name: "Email address there" }).hover();
    await page.mouse.wheel(0, -2000);
    await expect.poll(top).toBeGreaterThan(before + 20);
    const chosen = await top();
    list.release();
    await expect(card).toContainText("You can close this page.");
    expect(await top()).toBe(chosen);
  });

  test("the result of starting an import comes into view and is announced", async ({ page }) => {
    await openInbox(page, "/_/settings/import");
    await page.getByRole("textbox", { name: "Email address there" }).fill("robin@gmail.example");
    const run = async (password) => {
      await page.getByLabel("App password").fill(password);
      await page.getByRole("button", { name: "Start import" }).click();
    };
    const announced = page.getByRole("status");
    await run("wrong");
    const card = page.getByRole("listitem").filter({ hasText: "robin@gmail.example" }).first();
    await expect(card).toBeInViewport({ ratio: 1 });
    await expect(announced.filter({ hasText: "Signing in there." })).toHaveCount(1);
    await expect(card).toContainText("The mail server refused the sign-in");
    await expect(card).toBeInViewport({ ratio: 1 });
    await expect(
      announced.filter({ hasText: "Import stopped. The mail server refused the sign-in" }),
    ).toHaveCount(1);

    await run("abcd");
    await expect(card).toContainText("You can close this page.");
    await expect(card).toBeInViewport({ ratio: 1 });
    await expect(announced.filter({ hasText: "Importing. You can close" })).toHaveCount(1);

    // Someone reading elsewhere stays there when it ends.
    await page.getByRole("textbox", { name: "Email address there" }).scrollIntoViewIfNeeded();
    await importEnd(() => expect(announced.filter({ hasText: "Import finished." })).toHaveCount(1));
    await expect(page.getByRole("textbox", { name: "Email address there" })).toBeInViewport();
  });
});

const folderState = (name, total, processed, error) => ({ name, total, processed, error });

const isStart = (route) => route.request().method() === "POST";

test.describe("without the service worker", () => {
  test.use({ serviceWorkers: "block" });

  test("an import that started is shown even if the list doesn't load", async ({ page }) => {
    await openInbox(page, "/_/settings/import");
    const jobs = "**/import/jobs";
    await expect(page.getByRole("button", { name: "Start import" })).toBeVisible();
    await page.route(jobs, (route) => route.abort("connectionreset"));
    await page.getByRole("textbox", { name: "Email address there" }).fill("robin@gmail.example");
    await page.getByLabel("App password").fill("abcd");
    await page.getByRole("button", { name: "Start import" }).click();
    const card = page.getByRole("listitem").filter({ hasText: "robin@gmail.example" });
    await expect(card).toHaveCount(1);
    await expect(card).toContainText("It may still be running.");
    await page.unroute(jobs);
    await importEnd(() => expect(card).toContainText("Finished"));
    await expect(card).toHaveCount(1);
  });

  test("an import that started although the answer was lost isn't called failed", async ({
    page,
  }) => {
    await openInbox(page, "/_/settings/import");
    await expect(page.getByRole("button", { name: "Start import" })).toBeVisible();
    const problem = page.getByText("No connection to the server.");
    const card = page.getByRole("listitem").filter({ hasText: "robin@gmail.example" });
    const start = async () => {
      await page.getByRole("textbox", { name: "Email address there" }).fill("robin@gmail.example");
      await page.getByLabel("App password").fill("abcd");
      await page.getByRole("button", { name: "Start import" }).click();
    };
    await page.route("**/import/*", (route) =>
      isStart(route) ? route.abort("connectionreset") : route.fallback(),
    );
    await start();
    await expect(problem).toBeVisible();
    await expect(card).toHaveCount(0);
    await page.unroute("**/import/*");

    await page.route("**/import/*", async (route) => {
      if (!isStart(route)) {
        return route.fallback();
      }
      await route.fetch();
      return route.abort("connectionreset");
    });
    await start();
    await expect(card).toContainText("Running");
    await expect(problem).toHaveCount(0);
    await expect(
      page.getByRole("status").filter({ hasText: /Signing in there|Importing/ }),
    ).toHaveCount(1);
    await importEnd(() => expect(card).toContainText("Finished"));
    await expect(problem).toHaveCount(0);
  });

  test("signing out during an upload asks first, and only once", async ({ page }) => {
    const panel = await startMessage(page, "Plans");
    const upload = await hold(page, "**/attachments/*", (request) => request.method() === "PUT");
    await panel.locator('input[type="file"]').setInputFiles(oneFile);
    await upload.isAsked;
    const logouts = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/logout")) {
        logouts.push(request.url());
      }
    });
    const asked = [];
    page.on("dialog", (dialog) => {
      asked.push(dialog.type());
      void dialog.accept();
    });
    const leave = page
      .getByRole("complementary", { name: "Menu" })
      .getByRole("button", { name: "Sign out" });
    const question = page.getByRole("alertdialog");
    await leave.click();
    await expect(question).toContainText("A file is still being attached");
    await question.getByRole("button", { name: "Cancel" }).click();
    await expect(question).toHaveCount(0);
    expect(logouts).toEqual([]);
    await leave.click();
    await question.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/instance\/login/);
    expect(logouts).toHaveLength(1);
    expect(asked).toEqual([]);
    upload.release();
  });

  test("nothing can be written while signing out, and all of it again if that fails", async ({
    page,
  }) => {
    const panel = await startMessage(page, "Plans");
    await saved(panel);
    const subject = panel.getByRole("textbox", { name: "Subject" });
    const leave = page
      .getByRole("complementary", { name: "Menu" })
      .getByRole("button", { name: /^Sign/ });
    let logout = await hold(page, "**/logout", undefined, broken);
    await subject.focus();
    await leave.click();
    await logout.isAsked;
    const app = page.locator(".app-viewport");
    await expect(app).toHaveAttribute("inert", "");
    // Neither a click, nor a key, nor the focus gets into the message.
    await subject.click({ force: true });
    await subject.evaluate((input) => input.focus());
    await page.keyboard.type("c lost words");
    await expect(subject).toHaveValue("Plans");
    logout.release();
    await expect(page.getByText("You're still signed in")).toBeVisible();
    await expect(app).not.toHaveAttribute("inert");
    await expect(leave).toBeFocused();
    await subject.fill("Plans again");
    await saved(panel);

    // With a question first, it can't be called off once it is on its way.
    await page.unroute("**/logout");
    logout = await hold(page, "**/logout", undefined, broken);
    const upload = await hold(page, "**/attachments/*", (request) => request.method() === "PUT");
    await panel.locator('input[type="file"]').setInputFiles(oneFile);
    await upload.isAsked;
    await leave.click();
    const question = page.getByRole("alertdialog");
    await question.getByRole("button", { name: "Sign out" }).click();
    await logout.isAsked;
    await expect(question.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(question).toBeVisible();
    logout.release();
    await expect(question).toHaveCount(0);
    await expect(app).not.toHaveAttribute("inert");
    await subject.fill("Plans once more");
    await expect(subject).toHaveValue("Plans once more");
    upload.release();
    await expect(panel.getByRole("button", { name: "Remove plan.txt" })).toBeVisible();
  });

  test("an import goes on past a folder that failed", async ({ page }) => {
    await page.route("**/acme/import/jobs", (route) =>
      route.fulfill({
        json: {
          data: [
            {
              uuid: crypto.randomUUID(),
              mailbox_uuid: "gone",
              status: "running",
              host: "imap.example.com",
              username: "robin@old.example",
              folders: [
                folderState("Shared", null, 0, "Unable to read folder"),
                folderState("Archive", 1000, 123),
                folderState("Later", null, 0),
              ],
              skipped_folders: [],
              skipped: 0,
              imported: 123,
              duplicates: 0,
              failed: 0,
              failures: [],
              error: "",
              created_at: new Date().toISOString(),
              finished_at: null,
            },
          ],
        },
      }),
    );
    await openInbox(page, "/_/settings/import");
    const card = page.getByRole("listitem").filter({ hasText: "robin@old.example" });
    await expect(card.getByRole("meter", { name: "Archive" })).toBeVisible();
    await expect(card).toContainText("123 of 1,000");
    await expect(card).toContainText("Shared: It couldn't be read.");
  });

  test("an inbox that was turned off is not a raw 404", async ({ page }) => {
    await openInbox(page, "/_/settings/import");
    await page.route("**/import/imap", (route) =>
      route.fulfill({ status: 404, json: { message: "404 unknown endpoint" } }),
    );
    await page.getByRole("textbox", { name: "Email address there" }).fill("robin@gmail.example");
    await page.getByLabel("App password").fill("abcd");
    await page.getByRole("button", { name: "Start import" }).click();
    await expect(page.getByRole("alert")).toContainText("may have been turned off");
    await expect(page.getByRole("alert")).not.toContainText("unknown endpoint");
  });

  test("an import that can't be followed is not called running", async ({ page }) => {
    await openInbox(page, "/_/settings/import");
    await page.getByRole("textbox", { name: "Email address there" }).fill("robin@gmail.example");
    await page.getByLabel("App password").fill("abcd");
    await page.getByRole("button", { name: "Start import" }).click();
    await expect(page.getByText("You can close this page.").last()).toBeVisible();
    const jobs = "**/import/jobs";
    await page.route(jobs, (route) => route.fulfill({ status: 404, json: { message: "off" } }));
    const card = page.getByRole("listitem").filter({ hasText: "robin@gmail.example" });
    await expect(card).toContainText("We couldn't check this import.");
    await expect(card).not.toContainText("Running");
    await expect(card).not.toContainText("You can close this page.");
    await expect(card.getByRole("button", { name: "Cancel" })).toHaveCount(0);
    // Once the server answers again, the card says how it really is.
    await page.unroute(jobs);
    await importEnd(() => expect(card).toContainText("Finished"));
  });
});

test("a finished import says what was left out, what failed and why", async ({ page, server }) => {
  const job = {
    uuid: crypto.randomUUID(),
    mailbox_uuid: "",
    status: "failed",
    host: "mail.example.com",
    username: "one@old.example",
    folders: [
      { name: "Inbox", total: 900, processed: 900 },
      { name: "Projects", total: null, processed: 0, error: "Unable to read folder" },
      { name: "Clients", total: 9, processed: 4, error: "Incomplete listing: 5 messages." },
      {
        name: "Junk",
        total: null,
        processed: 0,
        skip_reason: "Move messages you want to keep to another folder and run the import again.",
      },
    ],
    skipped_folders: ["Junk"],
    skipped: 0,
    imported: 770,
    duplicates: 30,
    failed: 104,
    failures: [
      { folder: "Inbox", uid: 1, reason: "Message exceeds 40 MiB" },
      { folder: "Inbox", uid: 2, reason: "Source download failed" },
      { folder: "Inbox", uid: 3, reason: "Source download failed" },
      { folder: "Clients", uid: 3, reason: "A reason this app doesn't know" },
    ],
    notice: "25 of the duplicates were left out because you deleted them here for good.",
    error: "Some folders could not be imported",
    created_at: new Date(3).toISOString(),
    finished_at: new Date(3).toISOString(),
  };
  const ended = (username, error, folders = []) => ({
    ...job,
    uuid: crypto.randomUUID(),
    username,
    error,
    folders,
    skipped_folders: [],
    failed: 0,
    failures: [],
    notice: undefined,
    created_at: new Date(1).toISOString(),
  });
  await server.mock("imports", {
    slug: "acme",
    jobs: [
      job,
      ended("two@old.example", "IMAP login temporarily unavailable. Try again later."),
      ended("three@old.example", "IMAP connection failed"),
      ended("four@old.example", "IMAP connection failed", job.folders.slice(0, 1)),
      ended("five@old.example", "Something new"),
    ],
  });
  await openInbox(page, "/_/settings/import");
  const card = (name) => page.getByRole("listitem").filter({ hasText: `${name}@old.example` });
  const first = card("one");
  await expect(first).toContainText("770 messages imported, 30 already processed");
  await expect(first).toContainText(job.notice);
  await expect(first).toContainText("Some folders couldn't be read.");
  await expect(first).toContainText("Projects: It couldn't be read.");
  await expect(first).toContainText("Clients: Incomplete listing: 5 messages.");
  await expect(first).toContainText("Not imported: Junk. Move messages you want to keep");
  await expect(first).toContainText("104 messages couldn't be imported. They're still");
  await expect(first.getByRole("listitem")).toHaveText([
    "Inbox: larger than 40 MB",
    "Inbox: the download failed (2 messages)",
    "Clients: A reason this app doesn't know",
    "100 more",
  ]);
  await expect(card("two")).toContainText("The mail server reported a temporary problem.");
  await expect(card("three")).toContainText("We couldn't connect to the mail server.");
  await expect(card("four")).toContainText("The connection to the mail server was lost.");
  await expect(card("five")).toContainText("Something new");
});

test("devices can be tested and removed", async ({ page }) => {
  await openInbox(page, "/_/settings/notifications");
  const device = page.getByRole("listitem").filter({ hasText: "Safari on iPhone" });
  await device.getByRole("button", { name: "Send a test" }).click();
  await expect(page.getByText("It should show up on Safari on iPhone")).toBeVisible();
  await device.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Stop" }).click();
  await expect(device).toHaveCount(0);
});

/** A browser that allows notifications, which a headless one never does. */
const allowPush = (context) =>
  context.addInitScript(() => {
    const KEY = "test-subscription";
    // Names the one push call that never answers.
    const HANGING = "test-hanging";
    window.unanswered = 0;
    const answer = (call, value) => {
      if (localStorage.getItem(HANGING) !== call) {
        return value();
      }
      window.unanswered += 1;
      return new Promise(() => {});
    };
    const container = navigator.serviceWorker;
    const registration = container.getRegistration.bind(container);
    container.getRegistration = async (scope) =>
      answer("getRegistration", () => registration(scope));
    const wrap = (endpoint) => ({
      endpoint,
      // Zeros stand for a key the server has replaced since.
      options: {
        applicationServerKey: localStorage.getItem("test-old-key") ? new Uint8Array(65) : null,
      },
      toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }),
      unsubscribe: async () =>
        answer("unsubscribe", () => {
          localStorage.removeItem(KEY);
          localStorage.removeItem("test-old-key");
          return true;
        }),
    });
    const current = () => {
      const endpoint = localStorage.getItem(KEY);
      return endpoint ? wrap(endpoint) : null;
    };
    Object.defineProperty(Notification, "permission", { get: () => "granted" });
    Notification.requestPermission = async () => "granted";
    PushManager.prototype.getSubscription = async () => answer("getSubscription", current);
    PushManager.prototype.subscribe = async () =>
      answer("subscribe", () => {
        if (!current()) {
          localStorage.setItem(KEY, `https://push.example/${crypto.randomUUID()}`);
        }
        return current();
      });
  });
const subscription = (page) => page.evaluate(() => localStorage.getItem("test-subscription"));
/** The devices the server knows, but for the mock's own iPhone. */
const devicesHere = (page) =>
  page.evaluate(async () => {
    const { data } = await (await fetch("/api/instance/push/subscriptions")).json();
    return data.filter(({ label }) => !label.includes("iPhone")).length;
  });
const synced = (page) =>
  page.waitForResponse(
    (response) =>
      response.url().endsWith("/push/subscriptions") && response.request().method() === "POST",
  );

test("a push subscription keeps its registration when the launch address changes", async ({
  page,
  context,
  server,
}) => {
  await allowPush(context);
  await openInbox(page, "/_/settings/notifications");
  await page.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "this device" })).toBeVisible();
  const endpoint = await subscription(page);
  await page.evaluate(async () => {
    await (await navigator.serviceWorker.ready).unregister();
    await navigator.serviceWorker.register("/_/inbox/sw.js", { scope: "/_/inbox/" });
  });
  const renewed = synced(page);
  await openInbox(page);
  expect((await renewed).status()).toBeLessThan(300);
  expect(await subscription(page)).toBe(endpoint);
  expect(await devicesHere(page)).toBe(1);
  const scopes = () =>
    page.evaluate(async () =>
      (await navigator.serviceWorker.getRegistrations()).map(({ scope }) => scope).sort(),
    );
  await expect.poll(scopes).toEqual([server.origin + "/_/inbox", server.origin + "/_/inbox/"]);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/_/admin/instance/login?next=%2F_%2Finbox");
  expect(await subscription(page)).toBeNull();
  await server.mock("signIn");
  await openInbox(page);
  await expect.poll(scopes).toEqual([server.origin + "/_/inbox"]);
});

test("a removed device stays off until someone turns it on there", async ({ page, context }) => {
  await allowPush(context);
  await openInbox(page, "/_/settings/notifications");
  const enable = page.getByRole("button", { name: "Turn on notifications" });
  await enable.click();
  const here = page.getByRole("listitem").filter({ hasText: "this device" });
  await expect(here).toBeVisible();

  // The browser replaced the subscription and nobody told the server: the same device carries on.
  await page.evaluate(() => localStorage.setItem("test-subscription", "https://push.example/new"));
  const renewed = synced(page);
  await page.reload();
  expect((await renewed).status()).toBeLessThan(300);
  await expect(here).toHaveCount(1);
  await expect(page.getByRole("listitem").filter({ hasText: "Last notification" })).toHaveCount(1);

  // Removed from another device.
  await page.evaluate(async () => {
    const url = "/api/instance/push/subscriptions";
    const { data } = await (await fetch(url)).json();
    const own = data.find((item) => !item.label.includes("iPhone"));
    const { value } = await cookieStore.get("instance_csrf");
    await fetch(`${url}/${own.uuid}`, { method: "DELETE", headers: { "X-CSRF-Token": value } });
  });
  const refused = synced(page);
  await page.reload();
  expect((await refused).status()).toBe(404);
  await expect(enable).toBeVisible();
  await expect(here).toHaveCount(0);
  await expect.poll(() => subscription(page)).toBeNull();
  await page.goto("/_/inbox/");
  const notice = page
    .getByRole("status")
    .filter({ hasText: "Notifications are off on this device" });
  await expect(notice.getByRole("button", { name: "Turn on" })).toBeVisible();
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  await expect(notice).toHaveCount(0);
  await page.goto("/_/inbox/_/settings/notifications");
  await expect(enable).toBeVisible();
  await expect(here).toHaveCount(0);

  await enable.click();
  await expect(here).toBeVisible();
  await here.getByRole("button", { name: "Turn off" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Turn off" }).click();
  await expect(enable).toBeVisible();
  await expect.poll(() => subscription(page)).toBeNull();
});

test("after the server's key changed, notifications show as off", async ({ page, context }) => {
  await allowPush(context);
  await openInbox(page, "/_/settings/notifications");
  const enable = page.getByRole("button", { name: "Turn on notifications" });
  await enable.click();
  const here = page.getByRole("listitem").filter({ hasText: "this device" });
  await expect(here).toBeVisible();
  // The server drops every device with its old key.
  await page.evaluate(() => localStorage.setItem("test-old-key", "1"));
  await page.route("**/push/subscriptions", (route) =>
    route.request().postDataJSON()?.refresh
      ? route.fulfill({ status: 404, json: { message: "Subscription not found", code: "" } })
      : route.fallback(),
  );
  const refused = synced(page);
  await page.reload();
  expect((await refused).status()).toBe(404);
  await expect(enable).toBeVisible();
  await expect.poll(() => subscription(page)).toBeNull();
  await enable.click();
  await expect(here).toBeVisible();
});

test("signing out ends notifications here first", async ({ page, context, server }) => {
  await allowPush(context);
  await openInbox(page, "/_/settings/notifications");
  const enable = page.getByRole("button", { name: "Turn on notifications" });
  const here = page.getByRole("listitem").filter({ hasText: "this device" });
  await enable.click();
  await expect(here).toBeVisible();
  const asked = [];
  page.on("request", (request) => {
    if (/DELETE|logout/.test(`${request.method()} ${request.url()}`)) {
      asked.push(request.method());
    }
  });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Sign in")).toBeVisible();
  await expect(page).toHaveURL("/_/admin/instance/login?next=%2F_%2Finbox");
  expect(asked).toEqual(["DELETE", "POST"]);
  expect(await subscription(page)).toBeNull();

  // The server can't be told: that is said, and the browser stops by itself.
  await server.mock("signIn");
  await page.goto("/_/inbox/");
  await expect(page.getByText("Notifications are off on this device")).toBeVisible();
  await page.goto("/_/inbox/_/settings/notifications");
  await enable.click();
  await expect(here).toBeVisible();
  await page.route("**/push/subscriptions/*", (route) => route.abort());
  await page.getByRole("button", { name: "Sign out" }).click();
  const question = page.getByRole("alertdialog");
  await expect(question).toContainText(
    "couldn't confirm that notifications are off on this device",
  );
  expect(await subscription(page)).not.toBeNull();
  await question.getByRole("button", { name: "Sign out anyway" }).click();
  await expect(page).toHaveURL(/instance\/login/);
  expect(await subscription(page)).toBeNull();
  await server.mock("signIn");
  expect(await devicesHere(page)).toBe(0);
});

const pushIsOn = async (page) => {
  await openInbox(page, "/_/settings/notifications");
  await page.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "this device" })).toBeVisible();
};
const hangs = (page, call) =>
  page.evaluate((name) => localStorage.setItem("test-hanging", name), call);
const unanswered = (page) => page.evaluate(() => window.unanswered);
/** On a stopped clock: once `act` has led to the call that never answers, as long as the app waits. */
async function giveUpAfter(page, act) {
  const before = await unanswered(page);
  await act();
  await expect.poll(() => unanswered(page)).toBeGreaterThan(before);
  await page.clock.runFor(11_000);
}
for (const call of ["getRegistration", "getSubscription", "unsubscribe"]) {
  test(`signing out goes on when ${call} never answers`, async ({ page, context, server }) => {
    await allowPush(context);
    await page.clock.install();
    await dropRequestLimits(page);
    await pushIsOn(page);
    expect(await devicesHere(page)).toBe(1);
    await hangs(page, call);
    const leave = page.getByRole("button", { name: /Sign out|Signing out/ });
    const question = page.getByRole("alertdialog");
    await stopClock(page);
    await giveUpAfter(page, async () => {
      await leave.click();
      await expect(leave).toHaveText("Signing out…");
    });
    await expect(question).toContainText(
      "couldn't confirm that notifications are off on this device",
    );
    await page.clock.resume();
    await question.getByRole("button", { name: "Cancel" }).click();
    await expect(question).toHaveCount(0);
    await expect(leave).toBeFocused();
    await expect(leave).toHaveText("Sign out");
    // The server has removed the device only when the browser answered up to its last step.
    const isOff = call === "unsubscribe";
    const enable = page.getByRole("button", { name: "Turn on notifications" });
    await expect(enable).toHaveCount(isOff ? 1 : 0);
    await expect(page.getByRole("listitem").filter({ hasText: "this device" })).toHaveCount(
      isOff ? 0 : 1,
    );
    expect(await devicesHere(page)).toBe(isOff ? 0 : 1);

    await giveUpAfter(page, () => leave.click());
    await giveUpAfter(page, () =>
      question.getByRole("button", { name: "Sign out anyway" }).click(),
    );
    await expect(page).toHaveURL(/instance\/login/);
    await server.mock("signIn");
    expect(await devicesHere(page)).toBe(0);
    // The browser still has its subscription, and the next start ends it.
    expect(await subscription(page)).not.toBeNull();
    await hangs(page, "");
    await page.goto("/_/inbox/");
    await expect(page.getByText("Notifications are off on this device")).toBeVisible();
    await expect.poll(() => subscription(page)).toBeNull();
    expect(await devicesHere(page)).toBe(0);
  });
}

test("Settings shows notifications as off after a sign-out that ended only them", async ({
  page,
  context,
}) => {
  await allowPush(context);
  await pushIsOn(page);
  await page.route("**/push/subscriptions/*", (route) => route.abort());
  await page.route("**/api/instance/logout", (route) => route.abort());
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Sign out anyway" }).click();
  await expect(page.getByText("You're still signed in")).toBeVisible();
  await expect(page.getByRole("button", { name: "Turn on notifications" })).toBeVisible();
  expect(await subscription(page)).toBeNull();
});

for (const path of ["at the removal", "since a refresh"]) {
  test(`signing out removes the device when receiving went off ${path}`, async ({
    page,
    context,
    server,
  }) => {
    await allowPush(context);
    await page.clock.install();
    await dropRequestLimits(page);
    await pushIsOn(page);
    // What every push route answers while receiving is off.
    await page.route("**/api/instance/push/subscriptions**", (route) =>
      route.request().method() === "GET"
        ? route.fallback()
        : route.fulfill({ status: 404, json: { message: "404 unknown endpoint" } }),
    );
    await hangs(page, "unsubscribe");
    if (path === "since a refresh") {
      const refused = synced(page);
      await page.reload();
      expect((await refused).status()).toBe(404);
      // The app and the settings each end the subscription that the server doesn't know.
      await expect.poll(() => unanswered(page)).toBe(2);
    }
    await stopClock(page);
    await giveUpAfter(page, () => page.getByRole("button", { name: "Sign out" }).click());
    await giveUpAfter(page, () =>
      page.getByRole("alertdialog").getByRole("button", { name: "Sign out anyway" }).click(),
    );
    await expect(page).toHaveURL(/instance\/login/);
    expect(await subscription(page)).not.toBeNull();
    await server.mock("signIn");
    expect(await devicesHere(page)).toBe(0);
  });
}

test("signing out makes no subscription where the browser dropped it", async ({
  page,
  context,
  server,
}) => {
  await allowPush(context);
  await pushIsOn(page);
  await page.evaluate(() => localStorage.removeItem("test-subscription"));
  await hangs(page, "subscribe");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/instance\/login/);
  expect(await subscription(page)).toBeNull();
  await server.mock("signIn");
  expect(await devicesHere(page)).toBe(0);
});

test("a session that ended by itself ends notifications in this browser", async ({
  page,
  context,
  server,
}) => {
  await allowPush(context);
  await openInbox(page, "/_/settings/notifications");
  await page.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "this device" })).toBeVisible();
  await server.mock("signOut");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page).toHaveURL(
    "/_/admin/instance/login?next=%2F_%2Finbox%2F_%2Fsettings%2Fnotifications",
  );
  await expect(page.locator("#root")).toHaveCount(0);
  await expect.poll(() => subscription(page)).toBeNull();
  await server.mock("signIn");
  await page.goto("/_/inbox/");
  await expect(page.getByText("Notifications are off on this device")).toBeVisible();
});

test("a part that a release took away offers a reload and keeps the text", async ({
  page,
  server,
}) => {
  await page.route("**/Settings-*.js", (route) => route.fulfill({ status: 404 }));
  await page.route("**/drafts", (route) => route.abort());
  await openInbox(page, "/acme/inbox");
  await page.getByRole("button", { name: "Compose" }).click();
  await composer(page).getByRole("textbox", { name: "Subject" }).fill("Before the release");
  await page.getByRole("link", { name: "Settings" }).click();
  const offer = page.getByRole("alert").filter({ hasText: "A new version is ready" });
  await expect(offer).toBeVisible();
  // The rest of the app still works.
  await page.getByRole("link", { name: "Acme Studio" }).click();
  await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  await page.getByRole("link", { name: "Settings" }).click();
  await page.unrouteAll();
  await offer.getByRole("button", { name: "Reload" }).click();
  await expect(page.getByRole("button", { name: "Add mailbox" }).first()).toBeVisible();
  await expect
    .poll(async () =>
      (await server.mock("messages", { slug: "acme", status: "draft" })).map(
        (item) => item.subject,
      ),
    )
    .toContain("Before the release");
});

test("a part that breaks says so, and not that there is a new version", async ({ page }) => {
  await page.route("**/Settings-*.js", async (route) => {
    const response = await route.fetch();
    // The part loads, and then fails to draw.
    const body = await response.text();
    const name = /(\w+) as Settings\b/.exec(body)?.[1];
    expect(name).toBeTruthy();
    await route.fulfill({
      response,
      body:
        body.replace(`${name} as Settings`, "broken as Settings") +
        "\nfunction broken() { throw new Error('broken on purpose'); }",
    });
  });
  await openInbox(page, "/_/settings/mailboxes");
  const notice = page.getByRole("alert").filter({ hasText: "Something went wrong" });
  await expect(notice.getByRole("button", { name: "Reload" })).toBeVisible();
  await expect(page.getByText("A new version is ready")).toHaveCount(0);
});

test("coming back after a release offers a reload and never does it by itself", async ({
  page,
}) => {
  await openInbox(page, "/acme/inbox");
  await page.getByRole("button", { name: "Compose" }).click();
  const subject = composer(page).getByRole("textbox", { name: "Subject" });
  await subject.fill("In the middle");
  await page.evaluate(() => void (window.isSamePage = true));
  const comeBack = () =>
    page.evaluate(() => void document.dispatchEvent(new Event("visibilitychange")));
  const reload = page.getByRole("button", { name: "Reload" });
  const looked = page.waitForResponse("**/_/inbox");
  await comeBack();
  await looked;
  await expect(reload).toHaveCount(0);
  await page.route("**/_/inbox", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/main-\w+\.js/, "main-newer.js");
    await route.fulfill({ response, body });
  });
  await comeBack();
  await expect(page.getByText("A new version is ready.")).toBeVisible();
  await expect(subject).toHaveValue("In the middle");
  expect(await page.evaluate(() => window.isSamePage)).toBe(true);
  await reload.click();
  await expect.poll(() => page.evaluate(() => window.isSamePage)).toBeUndefined();
  await expect(subject).toHaveValue("In the middle");
});

const installPopup = (page) => page.getByRole("dialog", { name: "Install iglo.email" });
const installButton = (page) => page.getByRole("button", { name: "Install app" });
/**
 * Makes the browser's offer to install, which Playwright's windows never get, once the page has
 * loaded, or when the spec calls `window.offerInstall` if it `isLater`. `asked` counts the calls of its `prompt`, each answered with `outcome`.
 */
const offerInstall = (page, outcome, isLater = false) =>
  page.addInitScript(
    ([answer, waits]) => {
      window.asked = 0;
      window.offerInstall = () => {
        const offer = new Event("beforeinstallprompt", { cancelable: true });
        offer.prompt = async () => {
          window.asked += navigator.userActivation.isActive ? 1 : 100;
          return { outcome: answer };
        };
        window.dispatchEvent(offer);
        window.isBannerHeld = offer.defaultPrevented;
      };
      if (!waits) {
        window.addEventListener("load", window.offerInstall);
      }
    },
    [outcome, isLater],
  );
/** Lets the popup's wait pass several times over, and shows that it stayed away. */
const staysClosed = async (page) => {
  await page.clock.runFor(10_000);
  await expect(installPopup(page)).toHaveCount(0);
};
const showStandalone = (page) =>
  page.addInitScript(() => {
    const ask = window.matchMedia.bind(window);
    window.matchMedia = (query) => ask(query === "(display-mode: standalone)" ? "all" : query);
  });

test.describe("in Safari on an iPhone", () => {
  test.use({
    contextOptions: {
      viewport: PHONE,
      hasTouch: true,
      isMobile: true,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    },
  });
  test("notifications explain the Home Screen first", async ({ page }) => {
    await openInbox(page, "/_/settings/notifications");
    await expect(page.getByText("Add this app to your Home Screen")).toBeVisible();
    await expect(page.getByText("Open iglo.email from there")).toBeVisible();
    await expect(page.getByRole("button", { name: "Turn on notifications" })).toHaveCount(0);
  });

  test("the install popup shows the steps, and Settings shows them again", async ({ page }) => {
    await openInbox(page);
    const popup = installPopup(page);
    await expect(popup.getByText("Add to Home Screen")).toBeVisible();
    await expect(popup.getByRole("button", { name: "Install" })).toHaveCount(0);
    await popup.getByRole("button", { name: "Not now" }).click();
    await page.clock.install();
    await page.reload();
    await expect(page.getByRole("main")).toBeVisible();
    await staysClosed(page);
    await openInbox(page, "/_/settings/mailboxes");
    await installButton(page).click();
    await expect(popup.getByText("Open iglo.email from there.")).toBeVisible();
  });

  test("the app on the Home Screen offers nothing", async ({ page }) => {
    await page.addInitScript(() => Object.assign(navigator, { standalone: true }));
    await page.clock.install();
    await openInbox(page);
    await staysClosed(page);
  });
});

test.describe("installing on a phone", () => {
  test.use({ contextOptions: { viewport: PHONE, hasTouch: true, isMobile: true } });

  test("Install opens the browser's dialog, and nothing is offered once installed", async ({
    page,
  }) => {
    await offerInstall(page, "accepted");
    await openInbox(page);
    await installPopup(page).getByRole("button", { name: "Install" }).click();
    await expect(installPopup(page)).toHaveCount(0);
    expect(await page.evaluate(() => [window.asked, window.isBannerHeld])).toEqual([1, true]);
    await page.evaluate(() => {
      window.dispatchEvent(new Event("appinstalled"));
      window.dispatchEvent(Object.assign(new Event("beforeinstallprompt"), { prompt: () => {} }));
    });
    await page.getByRole("link", { name: "Settings" }).click();
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    await expect(installButton(page)).toHaveCount(0);
  });

  for (const [how, refuse] of [
    ["Not now", (popup) => popup.getByRole("button", { name: "Not now" }).click()],
    [
      "refusing the browser's dialog",
      (popup) => popup.getByText("Install", { exact: true }).click(),
    ],
  ]) {
    test(`${how} is remembered, and Settings still installs`, async ({ page }) => {
      await offerInstall(page, "dismissed");
      await openInbox(page);
      await refuse(installPopup(page));
      await expect(installPopup(page)).toHaveCount(0);
      await page.clock.install();
      await page.reload();
      await expect(page.getByRole("main")).toBeVisible();
      await staysClosed(page);
      await page.getByRole("link", { name: "Settings" }).click();
      await installButton(page).click();
      expect(await page.evaluate(() => window.asked)).toBe(1);
    });
  }

  test("the popup waits until nobody is writing or searching", async ({ page }) => {
    await offerInstall(page, "accepted", true);
    await page.clock.install();
    await openInbox(page);
    await page.getByRole("button", { name: "Compose" }).click();
    await expect(composer(page)).toBeVisible();
    await page.evaluate(() => window.offerInstall());
    await staysClosed(page);
    await page.goBack();
    await expect(composer(page)).toHaveCount(0);
    await page.getByRole("textbox", { name: "Search all mail" }).focus();
    await staysClosed(page);
    await page.getByRole("textbox", { name: "Search all mail" }).blur();
    await page.clock.runFor(2000);
    await expect(installPopup(page)).toBeVisible();
  });

  test("a stray tap leaves the popup open, and leaving the list closes it for now", async ({
    page,
  }) => {
    await offerInstall(page, "accepted", true);
    await page.clock.install();
    await openInbox(page);
    await row(page, "New website for Fjord Hotel").first().click();
    await expect(conversation(page)).toBeVisible();
    await page.goBack();
    await expect(conversation(page)).toHaveCount(0);
    await page.evaluate(() => window.offerInstall());
    await page.clock.runFor(2000);
    await expect(installPopup(page)).toBeVisible();
    await page.touchscreen.tap(PHONE.width / 2, PHONE.height - 20);
    await page.clock.runFor(1000);
    await expect(installPopup(page)).toBeVisible();
    await page.goForward();
    await expect(conversation(page)).toBeVisible();
    await expect(installPopup(page)).toHaveCount(0);
    await page.goBack();
    await page.clock.runFor(2000);
    await expect(installPopup(page)).toBeVisible();
  });

  test("the popup waits for the notice about notifications and for ticked mail", async ({
    page,
  }) => {
    await page.addInitScript(() => localStorage.setItem("iglo-inbox-push-ended", "1"));
    await offerInstall(page, "accepted");
    await page.clock.install();
    await openInbox(page);
    await staysClosed(page);
    await page.getByRole("checkbox").first().click();
    await page.getByRole("button", { name: "Dismiss" }).click();
    await staysClosed(page);
    await page.getByRole("checkbox").first().click();
    await page.clock.runFor(2000);
    await expect(installPopup(page)).toBeVisible();
  });

  test("the installed app offers nothing", async ({ page }) => {
    await offerInstall(page, "accepted");
    await showStandalone(page);
    await page.clock.install();
    await openInbox(page);
    await staysClosed(page);
    await page.getByRole("link", { name: "Settings" }).click();
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    await expect(installButton(page)).toHaveCount(0);
  });

  test("a browser that can't install offers nothing", async ({ page }) => {
    await page.clock.install();
    await openInbox(page);
    await staysClosed(page);
    await openInbox(page, "/_/settings/mailboxes");
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    await expect(installButton(page)).toHaveCount(0);
  });
});

test("on a computer only Settings offers to install", async ({ page }) => {
  await offerInstall(page, "accepted");
  await page.clock.install();
  await openInbox(page);
  await staysClosed(page);
  await openInbox(page, "/_/settings/mailboxes");
  await installButton(page).click();
  await expect(installButton(page)).toHaveCount(0);
  expect(await page.evaluate(() => window.asked)).toBe(1);
});

test.describe("the service worker", () => {
  const message = {
    id: "1",
    title: "Nora Lindqvist",
    body: "New website for Fjord Hotel",
    url: "/_/inbox/acme/t/acme-redesign",
    tag: "message-1",
    badge: 3,
  };

  test("shows every push, once per message, and never leads outside the app", async ({
    page,
    context,
  }) => {
    const worker = await ready(page, context);
    const shown = { title: message.title, body: message.body, tag: "message-1" };
    const data = { url: "/_/inbox/acme/t/acme-redesign" };
    expect(await push(worker, JSON.stringify(message))).toEqual([{ ...shown, data }]);
    expect(await push(worker, JSON.stringify(message))).toEqual([{ ...shown, data }]);
    expect(await worker.evaluate(() => self.badge)).toBe(3);
    for (const [url, destination] of [
      ["/_/inbox/", "/_/inbox"],
      ["/_/inbox/?view=starred", "/_/inbox?view=starred"],
      ["/_/inbox/acme/t/acme-redesign/?q=x%2Fy", "/_/inbox/acme/t/acme-redesign?q=x%2Fy"],
      ["/_/inbox-other/private", "/_/inbox"],
    ]) {
      expect(await push(worker, JSON.stringify({ ...message, url }))).toEqual([
        { ...shown, data: { url: destination } },
      ]);
    }
    const outside = { ...message, tag: "message-2", url: "https://evil.example/_/inbox/" };
    expect(await push(worker, JSON.stringify(outside))).toContainEqual({
      ...shown,
      tag: "message-2",
      data: { url: "/_/inbox" },
    });
    // iOS ends a subscription whose push shows nothing, so a broken one is shown too.
    expect(await push(worker, "not json")).toContainEqual({
      title: "New email",
      body: "Open your inbox to read it.",
      tag: "",
      data: { url: "/_/inbox" },
    });
  });

  test("a push refreshes an open app, and a click opens its conversation there", async ({
    page,
    context,
    server,
  }) => {
    const worker = await ready(page, context);
    await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
    await server.mock("deliver", {
      slug: "acme",
      from: { name: "Ida Berg", address: "ida@fjord.example" },
      subject: "Keys for the workshop",
      text: "They are at the desk.",
    });
    await push(worker, JSON.stringify(message));
    await expect(row(page, "Keys for the workshop")).toBeVisible();
    await worker.evaluate(() => {
      const notification = { data: self.shown[0].data, close: () => undefined };
      const event = new self.ExtendableEvent("notificationclick");
      // Only a real click may focus a window; the worker asks for that last.
      event.waitUntil = (promise) => void promise.catch(() => undefined);
      self.dispatchEvent(Object.assign(event, { notification }));
    });
    await expect(conversation(page).getByRole("heading", { level: 2 })).toHaveText(
      "New website for Fjord Hotel",
    );
    await worker.evaluate(() => {
      const notification = { data: { url: "/_/inbox/?view=starred" }, close: () => undefined };
      const event = new self.ExtendableEvent("notificationclick");
      event.waitUntil = (promise) => void promise.catch(() => undefined);
      self.dispatchEvent(Object.assign(event, { notification }));
    });
    await expect(page).toHaveURL("/_/inbox?view=starred");
    expect(context.pages()).toHaveLength(1);
  });

  test("a replaced subscription only refreshes a device the server knows", async ({
    page,
    context,
  }) => {
    const worker = await ready(page, context);
    const sent = await worker.evaluate(async () => {
      const waits = [];
      const calls = [];
      const real = self.fetch;
      self.fetch = async (url, options) => {
        calls.push({ url, body: JSON.parse(options.body) });
        return new Response(null, { status: 404 });
      };
      let isEnded = false;
      const event = new self.ExtendableEvent("pushsubscriptionchange");
      event.waitUntil = (promise) => waits.push(promise);
      self.dispatchEvent(
        Object.assign(event, {
          oldSubscription: { endpoint: "https://push.example/old" },
          newSubscription: {
            toJSON: () => ({
              endpoint: "https://push.example/new",
              keys: { p256dh: "p", auth: "a" },
            }),
            unsubscribe: async () => {
              isEnded = true;
            },
          },
        }),
      );
      await Promise.all(waits);
      self.fetch = real;
      return { calls, isEnded };
    });
    expect(sent).toMatchObject({
      calls: [
        {
          url: "/api/instance/push/subscriptions",
          body: {
            endpoint: "https://push.example/new",
            old_endpoint: "https://push.example/old",
            refresh: true,
          },
        },
      ],
      isEnded: true,
    });
  });

  test("offline, the app says so instead of the browser", async ({ page, context }) => {
    await ready(page, context);
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole("heading", { name: "You're offline" })).toBeVisible();
    expect(await page.evaluate(() => caches.keys())).toEqual([]);
    await context.setOffline(false);
    await page.getByRole("link", { name: "Try again" }).click();
    await expect(row(page, "New website for Fjord Hotel")).toBeVisible();
  });

  test("a click opens its conversation also over the offline page", async ({ page, context }) => {
    const worker = await ready(page, context);
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole("heading", { name: "You're offline" })).toBeVisible();
    await context.setOffline(false);
    await worker.evaluate((url) => {
      const event = new self.ExtendableEvent("notificationclick");
      event.waitUntil = (promise) => void promise.catch(() => undefined);
      const notification = { data: { url }, close: () => undefined };
      self.dispatchEvent(Object.assign(event, { notification }));
    }, message.url);
    await expect(conversation(page).getByRole("heading", { level: 2 })).toHaveText(
      "New website for Fjord Hotel",
    );
  });
});

test("a signature is saved again when the server was busy", async ({ page, server }) => {
  await openInbox(page, "/_/settings/mailboxes");
  await page.getByRole("button", { name: "Edit fly@kite.example" }).click();
  await page.getByRole("textbox", { name: "Signature" }).click();
  await page.keyboard.type("Fly safe");
  const save = page.getByRole("button", { name: "Save" });
  await server.mock("fail", { path: "/mailboxes/", method: "PUT", status: 422, times: 1 });
  await save.click();
  await expect(page.getByText("The server had a problem")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Signature" })).toContainText("Fly safe");
  await server.mock("fail", { path: "/mailboxes/", method: "PUT", status: 429, times: 2 });
  await save.click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
});

test("Compose works from Settings and leads back there", async ({ page }) => {
  const requests = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  await openInbox(page, "/_/settings/mailboxes");
  const start = page.getByRole("button", { name: "Compose" });
  await start.click();
  const panel = page.getByRole("region", { name: "New message" });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("combobox", { name: "To", exact: true })).toBeFocused();
  await page.reload();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Close and keep the draft" }).click();
  await expect(page).toHaveURL(/\/_\/settings\/mailboxes$/);
  await page.keyboard.press("c");
  await expect(panel).toBeVisible();
  await expect(page.getByText("Add a mailbox first")).toHaveCount(0);
  expect(requests.filter((path) => path.includes("/projects/_/"))).toEqual([]);
});
