import { afterEach, beforeEach, expect, test } from "bun:test";
import { fixture, prefix, team, unknown, unrouted } from "@/test/intake/fixture";
import { placeRestoreHold } from "@/settings/hold";
import { request } from "@/test/projects/fixture";
import { PRIMARY } from "@/test/projects/lifecycle-fixture";
import { readJson } from "@/test/read-body";
import type { MessageLinks, UnroutedPreview } from "@/inbox/types";

// What hangs or spins is ended by the fixture's watch.

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture(false);
});
afterEach(() => f?.close());

const html = [
  "From: Sender <sender@evil.example>",
  "Reply-To: <collect@other.example>",
  `To: <${unknown}>`,
  "Subject: Payment failed",
  "Message-ID: <read1@example.net>",
  "Content-Type: multipart/mixed; boundary=x",
  "",
  "--x",
  "Content-Type: text/html",
  "",
  '<html><body><p>Payment failed</p><a href="https://script.phish.example/x?a=1&amp;b=2">Pay now</a> <a href="https://script.phish.example/y"><b>www.evil.example/account</b></a><a href="mailto:a@b.example">Write</a><script>alert(1)</script><img src="https://tracker.example/pixel.gif"></body></html>',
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
  const [listed] = await f.list();
  expect(listed!.sender.level).toBe("forged");
  const id = listed!.id;
  const route = `${unrouted}/${id}`;

  const preview = (await readJson<{ data: UnroutedPreview }>(await f.call("GET", route))).data;
  expect(preview).toMatchObject({
    sender: {
      level: "forged",
      domain: "evil.example",
      spf: "fail",
      dkim: "fail",
      dmarc: "fail",
      reply_to: "collect@other.example",
    },
    has_virus: false,
    has_remote_images: true,
    attachments: [
      { filename: "invoice.txt", content_type: "text/plain" },
      { filename: "statement.pdf", content_type: "application/pdf" },
    ],
  });
  expect(preview.attachments[0]!.size).toBeGreaterThan(0);
  expect(await readJson<{ data: MessageLinks }>(await f.call("GET", `${route}/links`))).toEqual({
    data: {
      hosts: [{ host: "script.phish.example", count: 2 }],
      disguised: [{ shown: "evil.example", host: "script.phish.example" }],
    },
  });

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
  expect(preview).toMatchObject({
    sender: { level: "unconfirmed" },
    has_virus: true,
  });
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
  expect(preview.sender).toMatchObject({ level: "unverified", spf: "pass", dmarc: "fail" });

  f.s3.errors.set("DELETE inbound/known", "AccessDenied");
  f.s3.put("known");
  expect(await f.notify("known", [team])).toBe(200);
  await f.wait(() => f.s3.calls.includes("DELETE inbound/known"));
  const db = f.instanceDb();
  const row = db
    .query<{ id: bigint }, []>("SELECT id FROM inbox_intake WHERE ses_id='known'")
    .get();
  db.close();
  for (const part of ["", "/document", "/links", "/raw"]) {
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
  for (const part of ["", "/document", "/links", "/raw"]) {
    expect((await f.call("GET", route + part)).status).toBe(503);
  }
  expect(f.s3.calls.length).toBe(before);
});

test("previews that wait for S3 keep no delivered mail from opening", async () => {
  await f.set("enabled", true);
  f.s3.put("known");
  expect(await f.notify("known", [team])).toBe(200);
  await f.wait(() => !f.s3.has("known"));
  f.s3.put("read1", html);
  f.s3.put("read2", plain);
  expect(await f.notify("read1", [unknown])).toBe(200);
  expect(await f.notify("read2", [unknown])).toBe(200);
  await f.wait(async () => (await f.list()).length === 2);
  const main = f.project();
  const uuid = main.thread(main.unread(1).threads[0]!.uuid)!.messages[0]!.uuid;
  main.db.close();

  const ids = (await f.list()).map((item) => item.id);
  const asked = f.s3.calls.length;
  for (const id of ["read1", "read2"]) {
    f.s3.errors.set(`GET inbound/${id}`, "stall");
  }
  const previews = ids.map((id) => f.call("GET", `${unrouted}/${id}`));
  await f.wait(() => f.s3.calls.length === asked + 2);
  const opened = await f.call("GET", `/api/instance/inbox/projects/main/messages/${uuid}/document`);
  expect(opened.status).toBe(200);
  expect(await opened.text()).not.toContain("Too many messages");
  for (const id of ["read1", "read2"]) {
    f.s3.release(`GET inbound/${id}`);
  }
  for (const answer of await Promise.all(previews)) {
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("no-store");
  }
});

const letter = (to: string) =>
  [
    "From: Fjord Bank <a@evil.example>",
    `To: <${to}>`,
    "Subject: Your account",
    `Message-ID: <${to}>`,
    "Content-Type: text/html",
    "",
    '<a href="https://evil.example/login">fjord.com</a>',
    "",
  ].join("\r\n");

test("the brands in the settings judge waiting and delivered mail, whose links can be read", async () => {
  await f.set("enabled", true);
  await f.set("filter.brands", [{ name: "Fjord Bank", domains: ["fjord.example"] }]);
  const passed = { dmarcVerdict: { status: "PASS" } };
  f.s3.put("brand1", letter(unknown));
  f.s3.put("brand2", letter(team));
  expect(await f.notify("brand1", [unknown], passed)).toBe(200);
  expect(await f.notify("brand2", [team], passed)).toBe(200);
  await f.wait(async () => (await f.list()).length === 1 && !f.s3.has("brand2"));
  const expected = { level: "suspicious", claims: "Fjord Bank", domain: "evil.example" };
  const [listed] = await f.list();
  expect(listed!.sender).toMatchObject(expected);
  const preview = await f.call("GET", `${unrouted}/${listed!.id}`);
  expect(await readJson(preview)).toMatchObject({ data: { sender: expected } });

  const main = f.project();
  const thread = main.unread(1).threads[0]!.uuid;
  const uuid = main.thread(thread)!.messages[0]!.uuid;
  main.db.close();
  const inbox = "/api/instance/inbox/projects/main";
  expect(await readJson(await f.call("GET", `${inbox}/threads/${thread}`))).toMatchObject({
    data: { messages: [{ sender: expected }] },
  });
  expect(await readJson(await f.call("GET", `${inbox}/messages/${uuid}/links`))).toMatchObject({
    data: {
      hosts: [{ host: "evil.example", count: 1 }],
      disguised: [{ shown: "fjord.com", host: "evil.example" }],
    },
  });
});
