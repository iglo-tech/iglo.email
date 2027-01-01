import { afterEach, beforeEach, expect, test } from "bun:test";
import { fixture, prefix, team, unknown, unrouted } from "@/test/intake/fixture";
import { placeRestoreHold } from "@/settings/hold";
import { request } from "@/test/projects/fixture";
import { PRIMARY } from "@/test/projects/lifecycle-fixture";
import { readJson } from "@/test/read-body";
import type { UnroutedPreview } from "@/inbox/types";

// What hangs or spins is ended by the fixture's watch.

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture(false);
});
afterEach(() => f?.close());

const html = [
  "From: Sender <sender@evil.example>",
  `To: <${unknown}>`,
  "Subject: Payment failed",
  "Message-ID: <read1@example.net>",
  "Content-Type: multipart/mixed; boundary=x",
  "",
  "--x",
  "Content-Type: text/html",
  "",
  '<html><body><p>Payment failed</p><script>alert(1)</script><img src="https://tracker.example/pixel.gif"></body></html>',
  "--x",
  'Content-Type: text/plain; name="invoice.txt"',
  'Content-Disposition: attachment; filename="invoice.txt"',
  "",
  "attached words",
  "--x",
  'Content-Type: application/pdf; name="statement.pdf"',
  'Content-Disposition: inline; filename="statement.pdf"',
  "",
  "inline words",
  "--x--",
  "",
].join("\r\n");

const plain = [
  "From: Sender <sender@example.net>",
  `To: <${unknown}>`,
  "Subject: Plain words",
  "Message-ID: <read2@example.net>",
  "",
  "Plain body",
  "",
].join("\r\n");

test("undelivered mail can be read, shown as a document and downloaded, without a mailbox", async () => {
  await f.set("enabled", true);
  f.s3.put("read1", html);
  expect(
    await f.notify("read1", [unknown], {
      spfVerdict: { status: "FAIL" },
      dkimVerdict: { status: "FAIL" },
      dmarcVerdict: { status: "FAIL" },
    }),
  ).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  const id = (await f.list())[0]!.id;
  const route = `${unrouted}/${id}`;

  const preview = (await readJson<{ data: UnroutedPreview }>(await f.call("GET", route))).data;
  expect(preview).toMatchObject({
    sender_check: "unverified",
    has_virus: false,
    has_remote_images: true,
    attachments: [
      { filename: "invoice.txt", content_type: "text/plain" },
      { filename: "statement.pdf", content_type: "application/pdf" },
    ],
  });
  expect(preview.attachments[0]!.size).toBeGreaterThan(0);

  const document = await f.call("GET", `${route}/document`);
  expect(document.status).toBe(200);
  expect(document.headers.get("content-type")).toContain("text/html");
  expect(document.headers.get("content-security-policy")).toContain("img-src data:");
  expect(document.headers.get("content-security-policy")).not.toContain("https:");
  const shown = await document.text();
  expect(shown).toContain("Payment failed");
  expect(shown).not.toContain("alert(1)");

  const withImages = await f.call("GET", `${route}/document?images=1`);
  expect(withImages.headers.get("content-security-policy")).toContain("https:");

  const raw = await f.call("GET", `${route}/raw`);
  expect(raw.status).toBe(200);
  expect(raw.headers.get("content-disposition")).toContain('filename="message.eml"');
  expect(await raw.text()).toBe(html);

  expect((await request(f.live.port, PRIMARY, route)).status).toBe(401);
  expect((await f.call("GET", `${unrouted}/999999`)).status).toBe(404);

  expect((await f.call("DELETE", route)).status).toBe(204);
  expect((await f.call("GET", route)).status).toBe(404);
});

test("a virus verdict blocks the original, and a missing original says so", async () => {
  await f.set("enabled", true);
  f.s3.put("read2", plain);
  expect(await f.notify("read2", [unknown], { virusVerdict: { status: "FAIL" } })).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  const id = (await f.list())[0]!.id;
  const route = `${unrouted}/${id}`;

  const preview = (await readJson<{ data: UnroutedPreview }>(await f.call("GET", route))).data;
  expect(preview).toMatchObject({ sender_check: "verified", has_virus: true });
  expect((await f.call("GET", `${route}/raw`)).status).toBe(403);
  const document = await f.call("GET", `${route}/document`);
  expect(document.status).toBe(200);
  expect(await document.text()).toContain("Plain body");

  f.s3.objects.delete(prefix + "read2");
  const missing = await f.call("GET", route);
  expect(missing.status).toBe(409);
  expect(await missing.text()).toContain("no longer in Amazon S3");
});

test("a failed DMARC warns although SPF passed, and mail that left the list cannot be read", async () => {
  await f.set("enabled", true);
  f.s3.put("read2", plain);
  expect(await f.notify("read2", [unknown], { dmarcVerdict: { status: "FAIL" } })).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  const route = `${unrouted}/${(await f.list())[0]!.id}`;
  const preview = (await readJson<{ data: UnroutedPreview }>(await f.call("GET", route))).data;
  expect(preview.sender_check).toBe("unverified");

  f.s3.errors.set("DELETE inbound/known", "AccessDenied");
  f.s3.put("known");
  expect(await f.notify("known", [team])).toBe(200);
  await f.wait(() => f.s3.calls.includes("DELETE inbound/known"));
  const db = f.instanceDb();
  const row = db
    .query<{ id: bigint }, []>("SELECT id FROM inbox_intake WHERE ses_id='known'")
    .get();
  db.close();
  for (const part of ["", "/document", "/raw"]) {
    expect((await f.call("GET", `${unrouted}/${row!.id}${part}`)).status).toBe(404);
  }
});

test("a virus that only the headers of a swept original tell of blocks it too", async () => {
  f.s3.put(
    "read2",
    [
      "Return-Path: <sender@example.net>",
      "Received: from mail.example.net (mail.example.net [192.0.2.1])",
      ` by inbound-smtp.us-east-1.amazonaws.com with SMTP id read2 for ${unknown};`,
      " Thu, 01 Jan 2026 00:00:00 +0000 (UTC)",
      "X-SES-Spam-Verdict: PASS",
      "X-SES-Virus-Verdict: FAIL",
      plain,
    ].join("\r\n"),
    80,
  );
  await f.set("enabled", true);
  await f.wait(async () => (await f.list()).length === 1);
  const route = `${unrouted}/${(await f.list())[0]!.id}`;
  const preview = (await readJson<{ data: UnroutedPreview }>(await f.call("GET", route))).data;
  expect(preview.has_virus).toBe(true);
  expect((await f.call("GET", `${route}/raw`)).status).toBe(403);
});

test("a held restore reads nothing from S3", async () => {
  await f.set("enabled", true);
  f.s3.put("read2", plain);
  expect(await f.notify("read2", [unknown])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  const route = `${unrouted}/${(await f.list())[0]!.id}`;
  await f.restart(() => {
    const db = f.instanceDb();
    placeRestoreHold(db, f.clock.now().toISOString());
    db.close();
  });
  const before = f.s3.calls.length;
  for (const part of ["", "/document", "/raw"]) {
    expect((await f.call("GET", route + part)).status).toBe(503);
  }
  expect(f.s3.calls.length).toBe(before);
});
