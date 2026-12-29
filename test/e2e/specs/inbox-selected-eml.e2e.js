import { createHash } from "node:crypto";
import { expect, openInbox, PHONE, test } from "../inbox-helpers.js";

const root = "/api/instance/inbox";
const originals = ["incoming", "sent", "archived"].map((id, index) => {
  const buffer = Buffer.from(
    `From: local@fixture.test\r\nMessage-ID: <${id}@fixture.test>\r\n\r\n${id}`,
  );
  return {
    file: { name: "renamed-" + index + ".eml", mimeType: "message/rfc822", buffer },
    record: {
      sha256: createHash("sha256").update(buffer).digest("hex"),
      size: buffer.length,
      direction: index === 1 ? "outbound" : "inbound",
      folder: index ? "archive" : "inbox",
      read: index !== 0,
      starred: index === 2,
      received_at: "2024-01-11T12:00:00Z",
    },
  };
});
const manifest = (records) => ({
  name: "metadata.json",
  mimeType: "application/json",
  buffer: Buffer.from(JSON.stringify(records)),
});
for (const width of [1344, PHONE.width]) {
  test("selected EML and adjacent IMAP controls at " + width, async ({ page, server }) => {
    await page.setViewportSize({ width, height: PHONE.height });
    const read = async (path) =>
      (await (await page.request.get(server.origin + root + path)).json()).data;
    const summary = await read("/summary");
    const boxes = await read("/projects/acme/mailboxes");
    const uploads = [];
    const stored = new Set();
    let interrupt = true;
    await page.route("**/api/instance/inbox/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const reply = (data) =>
        route.fulfill({ json: { data }, headers: { "X-Inbox-Revision": "owner" } });
      switch (url.pathname.slice(root.length)) {
        case "/summary":
          return reply({
            ...summary,
            revision: "owner",
            version: "one",
            projects: [],
            threads: [],
          });
        case "/mailboxes":
          return reply(boxes);
        case "/import/jobs":
          return reply([]);
        case "/import/eml": {
          const digest = createHash("sha256").update(request.postDataBuffer()).digest("hex");
          const checkpoint = createHash("sha256")
            .update("checkpoint-" + digest)
            .digest("hex");
          const params = Object.fromEntries(url.searchParams);
          uploads.push({ params, digest, headers: request.headers() });
          const duplicate = stored.has(digest);
          if (params.dry_run === "true") {
            return reply({ checkpoint, owner_only: 1, replays: Number(duplicate), deleted: 0 });
          }
          if (interrupt && stored.size === 1) {
            interrupt = false;
            return route.fulfill({ status: 409, json: { message: "Import source changed" } });
          }
          stored.add(digest);
          return reply({ duplicate });
        }
        default:
          return route.continue();
      }
    });
    await openInbox(page, "/_/settings/import");
    const imap = page.getByRole("button", { name: "Start import" });
    await expect(imap).toBeVisible();
    await page.getByText("Import selected EML files", { exact: true }).click();
    const files = page.getByLabel("EML files", { exact: true });
    const json = page.getByLabel("Metadata JSON (optional)");
    const preflight = page.getByRole("button", { name: "Preflight files" });
    const submit = page.getByRole("button", { name: "Import 3 messages" });
    await expect(preflight).toBeDisabled();
    await files.setInputFiles(originals.map((item) => item.file));
    const records = originals.map((item) => item.record).reverse();
    for (const wrong of [
      { project: "acme" },
      { direction: "sent" },
      { read: 1 },
      { received_at: "2024-02-31T12:00:00Z" },
      { size: 1 },
      { sha256: records[1].sha256 },
    ]) {
      await json.setInputFiles(manifest([{ ...records[0], ...wrong }, ...records.slice(1)]));
      await preflight.click();
      await expect(page.getByRole("alert")).toBeVisible();
      await expect(submit).toHaveCount(0);
    }
    await json.setInputFiles(manifest(records));
    expect(uploads).toHaveLength(0);
    await preflight.click();
    await expect(submit).toBeEnabled();
    expect(uploads).toHaveLength(3);
    expect(stored.size).toBe(0);
    await expect(page.getByText(/3 owner-only/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    if (process.env.E2E_SHOTS) {
      await page.screenshot({ path: process.env.E2E_SHOTS + "/eml-after-" + width + ".png" });
    }
    await submit.click();
    await expect(page.getByText("Import source changed")).toBeVisible();
    expect(stored.size).toBe(1);
    await preflight.click();
    await submit.click();
    await expect(page.getByText(/Finished. 2 added .*1 already present/)).toBeVisible();
    expect(stored.size).toBe(3);
    for (const { params, digest, headers } of uploads) {
      const {
        sha256: _digest,
        size: _size,
        ...fields
      } = originals.find((item) => item.record.sha256 === digest).record;
      expect(params).toEqual({
        ...fields,
        read: String(fields.read),
        starred: String(fields.starred),
        mailbox: boxes[0].uuid,
        revision: "owner",
        dry_run: headers["x-inbox-import-checkpoint"] ? "false" : "true",
      });
      expect(headers["content-type"]).toBe("message/rfc822");
      expect(headers["x-csrf-token"]).toBeTruthy();
      if (params.dry_run === "false") {
        expect(headers["x-inbox-import-checkpoint"]).toBe(
          createHash("sha256")
            .update("checkpoint-" + digest)
            .digest("hex"),
        );
      }
    }
    await imap.scrollIntoViewIfNeeded();
    await expect(imap).toBeEnabled();
    await expect(page.getByLabel("Email address there")).toBeVisible();
    await expect(page.getByLabel("App password", { exact: true })).toBeVisible();
  });
}
