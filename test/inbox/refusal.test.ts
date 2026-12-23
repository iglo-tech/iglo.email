// B192c: what a 1:1 message carries and what its thread says afterwards, against an endpoint that
// refuses, drops and bounces.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readdir, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import PostalMime from "postal-mime";
import { must } from "@/invariant";
import type { Draft, Mailbox, Quote } from "@/inbox/types";
import { projectDirectory } from "@/projects/layout";
import { hardBounce, sesEvent } from "@/test/deliverability/fixture";
import { mail, TEAM } from "@/test/inbox/mail";
import { SES_HOST, sesId, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import { asBody } from "@/test/read-body";
import { waitWall } from "@/test/wait";

setDefaultTimeout(60_000);
let f: Wired;
let team: Mailbox;
beforeEach(async () => {
  f = await wired();
  team = await f.mailbox("main", TEAM);
});
afterEach(async () => {
  const { failures } = f;
  await f.close();
  expect(failures).toEqual([]);
});
const last = () => must(f.sink.messages.at(-1), "message");
const ourId = () => must(/^Message-ID: (.*)$/im.exec(last().data)?.[1], "id");
const bounceOf = (id: string, to: string) =>
  sesEvent(f, "Bounce", {
    sesId: id,
    messageId: "",
    to,
    extra: hardBounce(to, f.clock.now().toISOString()),
  });
async function smtp(values: Record<string, unknown>) {
  const response = await f.call("GET", "/api/instance/settings");
  const { data } = asBody<{ data: { smtp: Array<Record<string, unknown>> } }>(
    await response.json(),
  );
  await f.settings({ smtp: [{ ...data.smtp[0], password: "", ...values }] });
}

const attempt = (host: string) =>
  new Promise<string>((resolve) => {
    const socket = createConnection({ host, port: 587 });
    socket.once("error", (error) => resolve(error.message));
    socket.once("connect", () => resolve("connected"));
  });

test("no connection of a test leaves this machine, with or without a fixture", async () => {
  expect(await attempt("smtp.example.com")).toContain("Tests never connect");
  await f.close();
  expect(await attempt(SES_HOST)).toContain("Tests never connect");
  f = await wired();
});

test("the draft alone names the recipients, whatever the mail server's own headers say", async () => {
  await smtp({
    email_headers: [
      {
        "X-SES-CONFIGURATION-SET": "events",
        Cc: "archive@example.org",
        BCC: "audit@example.org",
        "List-Unsubscribe": "<https://example.org/u>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        "List-Id": "News <news.example.org>",
        Precedence: "bulk",
      },
    ],
  });
  const { data } = await f.draft("main", team);
  expect((await f.send("main", data.uuid)).data.status).toBe("sent");
  expect(last().to).toEqual(["ana@example.net"]);
  const names = (await PostalMime.parse(last().data)).headers.map((header) => header.key);
  expect(names).toContain("x-ses-configuration-set");
  expect(names.filter((name) => /^(?:list-|cc$|bcc$|precedence$)/.test(name))).toEqual([]);
});

test("25 MB of attachments go out when nothing else does", async () => {
  const { data } = await f.draft("main", team);
  const bytes = crypto.getRandomValues(new Uint8Array(65_536));
  const file = Buffer.alloc(22 * 1024 * 1024, bytes);
  expect((await f.upload("main", data.uuid, "a.pdf", "application/pdf", file)).status).toBe(200);
  const rest = file.subarray(0, 3 * 1024 * 1024);
  expect((await f.upload("main", data.uuid, "b.bin", "", rest)).status).toBe(200);
  const answer = await f.send("main", data.uuid);
  expect([answer.status, answer.message]).toEqual([200, ""]);
  expect(answer.data.status).toBe("sent");
  const out = await PostalMime.parse(last().data);
  expect(out.attachments.map((part) => Bun.hash(asBody<ArrayBuffer>(part.content)))).toEqual([
    Bun.hash(file),
    Bun.hash(rest),
  ]);
});

for (const [verb, reply] of [
  ["CONN", "554 5.3.2 no service for you"],
  ["CONN", "421 4.3.2 try later"],
  ["EHLO", "550 5.7.1 go away"],
  ["AUTH", "535 5.7.8 bad credentials"],
  ["AUTH", "454 4.7.0 temporary authentication failure"],
  ["MAIL", "451 4.3.0 try later"],
  ["MAIL", "550 5.7.1 sender denied"],
  ["DATA", "451 4.3.0 not now"],
] as const) {
  test(`${reply} to ${verb} is a refusal, in the server's words`, async () => {
    if (verb === "AUTH") {
      await smtp({ auth_protocol: "cram", username: "user", password: "example" });
    }
    f.endpoint.answer = (asked) =>
      asked === verb || (verb === "EHLO" && asked === "HELO")
        ? reply
        : verb === "AUTH" && asked === "EHLO"
          ? "250-sink.test\r\n250 AUTH CRAM-MD5"
          : undefined;
    const { data } = await f.draft("main", team);
    const { data: message } = await f.send("main", data.uuid);
    expect(message.status).toBe("failed");
    expect(message.status_detail).toContain(reply);
    expect(f.sink.messages).toEqual([]);
  });
}

test("a refused copy stays named when the final reply is lost and SES confirms the send", async () => {
  f.endpoint.reject = (to) => to === "bad@example.net";
  f.endpoint.reply = () => null;
  const { data } = await f.draft("main", team, { cc: [{ name: "", address: "bad@example.net" }] });
  const refused = [{ address: "bad@example.net", reason: "550 no such user" }];
  const { data: lost } = await f.send("main", data.uuid);
  expect(lost).toMatchObject({ status: "unknown", refused });
  const sent = sesEvent(f, "Send", { sesId: sesId(3), messageId: ourId(), to: "ana@example.net" });
  expect((await f.notify(sent)).status).toBe(200);
  const thread = await f.thread("main", lost.thread_uuid);
  expect(thread.messages[0]).toMatchObject({ status: "sent", refused });
});

const COPY = "bad@example.net";
const copied = { cc: [{ name: "", address: COPY }] };
test("a refused copy stays named when the server never answers for the message", async () => {
  f.endpoint.reject = (to) => to === COPY;
  f.endpoint.hold = () => true;
  const { data } = await f.draft("main", team, copied);
  const pending = f.send("main", data.uuid);
  await waitWall(() => f.sink.heldOpen() === 1);
  f.clock.advance(61_000);
  expect((await pending).data).toMatchObject({
    status: "unknown",
    refused: [{ address: COPY, reason: "550 no such user" }],
  });
});

test("a refused copy stays named when the project stops before the server answers", async () => {
  f.endpoint.reject = (to) => to === COPY;
  f.endpoint.hold = () => true;
  const { data } = await f.draft("main", team, copied);
  const pending = f.send("main", data.uuid);
  await waitWall(() => f.sink.heldOpen() === 1);
  const stopped = Promise.allSettled(f.instance.stop());
  let done = false;
  void pending.then(() => (done = true));
  await waitWall(() => {
    f.clock.advance(1000);
    return done;
  });
  expect((await pending).data).toMatchObject({
    status: "unknown",
    refused: [{ address: COPY, reason: "550 no such user" }],
  });
  f.sink.release();
  await stopped;
});

test("when the server refuses everyone, each address keeps its own reply", async () => {
  const replies = new Map([
    ["ana@example.net", "550 recipient invalid"],
    [COPY, "452 mailbox full"],
  ]);
  f.endpoint.reject = (to) => replies.get(to) ?? false;
  const { data } = await f.draft("main", team, copied);
  const { data: message } = await f.send("main", data.uuid);
  expect(message.status).toBe("failed");
  expect(message.refused).toEqual(
    Array.from(replies, ([address, reason]) => ({ address, reason })),
  );
});

const inboxFiles = () => join(projectDirectory(f.dataDir, "main"), "inbox");
for (const [what, change] of [
  ["replaced", (path: string) => writeFile(path, "world")],
  ["missing", (path: string) => rm(path)],
  ["missing, and was empty,", (path: string) => rm(path)],
] as const) {
  test(`a draft whose stored file is ${what} is refused and stays a draft`, async () => {
    const { data } = await f.draft("main", team);
    const text = Buffer.from(what.includes("empty") ? "" : "hello");
    expect((await f.upload("main", data.uuid, "a.txt", "text/plain", text)).status).toBe(200);
    const [stored] = await readdir(inboxFiles());
    await change(join(inboxFiles(), must(stored, "file")));
    const answer = await f.send("main", data.uuid);
    expect([answer.status, answer.message]).toEqual([
      400,
      'The stored file "a.txt" is missing or damaged.',
    ]);
    expect((await f.app("main", "GET", `/drafts/${data.uuid}`)).status).toBe(200);
    expect(f.sink.messages).toEqual([]);
    expect((await f.send("main", (await f.draft("main", team)).data.uuid)).data.status).toBe(
      "sent",
    );
  });
}

test("a file removed while the message is being written refuses the send, not the draft", async () => {
  const html = "<p>word</p>".repeat(150_000);
  const { data } = await f.draft("main", team, { html });
  const file = await f.upload("main", data.uuid, "a.txt", "text/plain", Buffer.from("hello"));
  const sending = f.send("main", data.uuid);
  await Bun.sleep(20);
  const path = `/drafts/${data.uuid}/attachments/${file.data.uuid}`;
  expect((await f.app("main", "DELETE", path)).status).toBe(204);
  expect((await sending).status).toBe(409);
  expect((await f.app("main", "GET", `/drafts/${data.uuid}`)).status).toBe(200);
  expect(f.sink.messages).toEqual([]);
});

test("a copy of a message is refused when its stored file was replaced", async () => {
  f.endpoint.reply = () => "554 no";
  const { data } = await f.draft("main", team);
  await f.upload("main", data.uuid, "a.txt", "text/plain", Buffer.from("hello"));
  const [stored] = await readdir(inboxFiles());
  expect((await f.send("main", data.uuid)).data.status).toBe("failed");
  await writeFile(join(inboxFiles(), must(stored, "file")), "world");
  const again = await f.app("main", "POST", `/messages/${data.uuid}/resend`);
  expect([again.status, again.message]).toEqual([
    400,
    'The stored file "a.txt" is missing or damaged.',
  ]);
});

test("a send this server signs reserves what the signer holds, and one of 25 MB always fits", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await smtp({
    max_conns: 10,
    dkim: {
      domain_name: "example.com",
      key_selector: "a",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    },
  });
  f.endpoint.hold = () => true;
  const file = Buffer.alloc(25 * 1024 * 1024, "0123456789abcdef");
  const drafts: Array<string> = [];
  while (drafts.length < 3) {
    const { data } = await f.draft("main", team);
    expect((await f.upload("main", data.uuid, "a.bin", "", file)).status).toBe(200);
    drafts.push(data.uuid);
  }
  const [one = "", two = "", three = ""] = drafts;
  const first = f.send("main", one);
  await waitWall(() => f.sink.heldOpen() === 1, { wallMs: 20_000 });
  const second = f.send("main", two);
  await waitWall(() => f.sink.heldOpen() === 2, { wallMs: 20_000 });
  const third = f.send("main", three);
  let refused = false;
  void third.then(({ status }) => (refused = status === 429));
  // Slowly, so that a busy host does not bring the first two to their own limit.
  await waitWall(
    async () => {
      f.clock.advance(50);
      await Bun.sleep(50);
      return refused || f.sink.heldOpen() === 3;
    },
    { wallMs: 40_000 },
  );
  expect(f.sink.heldOpen()).toBe(2);
  f.endpoint.hold = () => false;
  f.sink.release();
  for (const answer of [first, second]) {
    expect((await answer).data.status).toBe("sent");
  }
  expect((await f.send("main", three)).data.status).toBe("sent");
  expect(last().data).toContain("DKIM-Signature:");
});

test("every bounced recipient is named once, however often SES repeats a notice", async () => {
  const people = ["ana@example.net", "jan@example.net"];
  const { data } = await f.draft("main", team, {
    to: people.map((address) => ({ name: "", address })),
  });
  const { data: sent } = await f.send("main", data.uuid);
  const notices = [...people, ...people].map((to, index) => [to, `n${index}`] as const);
  for (const [to, id] of notices) {
    expect((await f.notify(bounceOf(sesId(1), to), id)).status).toBe(200);
  }
  const [message] = (await f.thread("main", sent.thread_uuid)).messages;
  expect(message?.status).toBe("bounced");
  for (const to of people) {
    expect(message?.status_detail.split(to)).toHaveLength(2);
  }
  expect(f.pushes()).toHaveLength(1);
});

test("a soft bounce and a complaint are shown, and the message stays sent", async () => {
  const { data } = await f.draft("main", team);
  const { data: sent } = await f.send("main", data.uuid);
  const to = "ana@example.net";
  const at = f.clock.now().toISOString();
  const soft = sesEvent(f, "Bounce", {
    sesId: sesId(1),
    messageId: "",
    to,
    extra: {
      bounce: {
        bounceType: "Transient",
        bounceSubType: "MailboxFull",
        bouncedRecipients: [{ emailAddress: to, diagnosticCode: "smtp; 452 4.2.2 mailbox full" }],
        timestamp: at,
      },
    },
  });
  const complaint = sesEvent(f, "Complaint", {
    sesId: sesId(1),
    messageId: "",
    to,
    extra: { complaint: { complainedRecipients: [{ emailAddress: to }], timestamp: at } },
  });
  for (const [notice, id] of [
    [soft, "a"],
    [soft, "b"],
    [complaint, "c"],
    [complaint, "d"],
  ] as const) {
    expect((await f.notify(notice, id)).status).toBe(200);
  }
  const [message] = (await f.thread("main", sent.thread_uuid)).messages;
  expect(message?.status).toBe("sent");
  expect(message?.status_detail).toContain("452 4.2.2 mailbox full");
  expect(message?.status_detail).toContain("spam");
  expect(message?.status_detail.split("\n")).toHaveLength(2);
  expect(f.pushes()).toEqual([]);
});

test("a conversation or mailbox cannot be deleted forever while a message of it is going out", async () => {
  f.endpoint.hold = () => true;
  const { data } = await f.draft("main", team);
  const pending = f.send("main", data.uuid);
  await waitWall(() => f.sink.heldOpen() === 1);
  const uuids = [data.thread_uuid];
  await f.app("main", "PATCH", "/threads", { uuids, folder: "trash" });
  const remove = () => f.app("main", "DELETE", "/threads", { uuids });
  const removeBox = () => f.app("main", "DELETE", `/mailboxes/${team.uuid}?delete_mail=true`);
  for (const answer of [await remove(), await removeBox()]) {
    expect(answer.status).toBe(409);
    expect(answer.message).toContain("still being sent");
  }
  // SES can answer before the server does; the message is on its way all the same.
  const notice = sesEvent(f, "Send", { sesId: sesId(9), messageId: "", to: "ana@example.net" });
  expect((await f.notify(notice)).status).toBe(200);
  expect((await remove()).status).toBe(409);
  f.sink.release();
  expect((await pending).data).toMatchObject({ uuid: data.uuid, status: "sent" });
  expect((await remove()).data).toEqual({ changed: 1 });
  expect((await remove()).data).toEqual({ changed: 0 });
  expect((await removeBox()).status).toBe(204);
});

test("no line of a message is longer than SMTP allows, whatever the user typed", async () => {
  const long = "Verylongword".repeat(135).slice(0, 1600);
  const reference = `${"r".repeat(970)}@example.net`;
  const received = await f.deliver(
    "main",
    team.uuid,
    mail({ id: "p@example.net", headers: [`References: <${reference}> <a@example.net>`] }),
  );
  const { data } = await f.draft("main", team, {
    reply_to_message: received.message,
    subject: long,
    cc: [{ name: "N".repeat(512), address: "jan@example.net" }],
    html: `<p>${long.repeat(3)}</p>`,
  });
  const file = `${"f".repeat(500)}.txt`;
  const text = Buffer.from(long.repeat(2));
  await f.upload("main", data.uuid, file, "text/plain", text);
  await f.upload("main", data.uuid, "original.eml", "message/rfc822", text);
  await f.upload("main", data.uuid, "x.bin", `application/${"t".repeat(1500)}`, text);
  const answer = await f.send("main", data.uuid);
  expect([answer.status, answer.message]).toEqual([200, ""]);
  const lines = last().data.split("\r\n");
  expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(998);
  const out = await PostalMime.parse(last().data);
  expect(out.subject).toBe(long);
  expect(out.cc?.[0]?.name).toBe("N".repeat(512));
  expect(out.attachments[0]?.filename).toBe(file);
  expect(out.attachments.map((part) => Buffer.from(asBody<ArrayBuffer>(part.content)))).toEqual([
    text,
    text,
    text,
  ]);
  expect(out.references).toContain("<p@example.net>");

  // What nothing can fold is refused while it is still a draft.
  const odd = await f.draft("main", team, {
    to: [{ name: "\\".repeat(500), address: "ana@example.net" }],
  });
  const refused = await f.send("main", odd.data.uuid);
  expect([refused.status, refused.message]).toEqual([
    400,
    "A name or another field of this message is too long to send.",
  ]);
  expect((await f.app("main", "GET", `/drafts/${odd.data.uuid}`)).status).toBe(200);
  expect(f.sink.messages).toHaveLength(1);
});

test("the message shows the name it went out under", async () => {
  const { data } = await f.draft("main", team);
  await f.app("main", "PUT", `/mailboxes/${team.uuid}`, { display_name: "New name" });
  const { data: sent } = await f.send("main", data.uuid);
  expect(last().data).toContain("From: New name <");
  expect(sent.from).toEqual({ name: "New name", address: TEAM });
});

test("with one project, a bounce of a 1:1 message never touches a subscriber", async () => {
  await f.close();
  f = await wired({ alone: true });
  team = await f.mailbox("main", TEAM);
  const { data: subscriber } = await f.project<{ id: number }>("main", "POST", "/api/subscribers", {
    email: "ana@example.net",
    name: "Ana",
    status: "enabled",
    lists: [],
  });
  const state = async () =>
    (await f.project<{ status: string }>("main", "GET", `/api/subscribers/${subscriber.id}`)).data;
  const before = await state();
  f.endpoint.reply = () => null;
  const { data } = await f.draft("main", team);
  const { data: lost } = await f.send("main", data.uuid);
  expect(lost.status).toBe("unknown");
  // The reply that would have told SES's id is lost, so nobody can claim the first notice.
  expect((await f.notify(bounceOf(sesId(5), "ana@example.net"), "a")).status).toBe(200);
  const known = sesEvent(f, "Bounce", {
    sesId: sesId(6),
    messageId: ourId(),
    to: "ana@example.net",
    extra: hardBounce("ana@example.net", f.clock.now().toISOString()),
  });
  expect((await f.notify(known, "b")).status).toBe(200);
  expect((await f.thread("main", lost.thread_uuid)).messages[0]?.status).toBe("bounced");
  expect(await state()).toEqual(before);
  expect((await f.project("main", "GET", "/api/bounces")).data.total).toBe(0);
});

const table = (rows: ReadonlyArray<string>) => `<table><tbody>${rows.join("")}</tbody></table>`;
test("a quoted original travels in its marked block, and its table reads as rows in plain text", async () => {
  const received = await f.deliver(
    "main",
    team.uuid,
    mail({
      html: `<div data-quote=""><div data-signature="">Ana</div>${table([
        '<tr><td colspan="2">Design</td><td>1</td><td>200</td></tr>',
        "<tr><td><p>Code</p></td><td><p>2</p></td><td><p>300</p></td></tr>",
      ])}</div>`,
    }),
  );
  const { data: quote } = await f.app<Quote>("main", "GET", `/messages/${received.message}/quote`);
  expect(quote.html).not.toContain("data-");
  expect(quote.html).toContain('<td colspan="2">Design</td>');
  const html = `<p>Yes</p><div data-quote=""><p>Ana wrote:</p><blockquote>${quote.html.trim()}</blockquote></div>`;
  const { data } = await f.draft("main", team, { html });
  expect(data.html).toBe(html);
  f.endpoint.reply = () => null;
  await f.send("main", data.uuid);
  const again = await f.app<Draft>("main", "POST", `/messages/${data.uuid}/resend`);
  expect(again.data.html).toBe(html);
  const out = await PostalMime.parse(last().data);
  expect(out.html).toContain('<div data-quote=""><p>Ana wrote:</p>');
  expect(out.text?.split("\n").map((line) => line.trim())).toEqual(
    expect.arrayContaining(["Yes", "Design | 1 | 200", "Code | 2 | 300"]),
  );
  // Quoting the sent answer starts over with no mark.
  const chain = await f.app<Quote>("main", "GET", `/messages/${data.uuid}/quote`);
  expect(chain.data.html).not.toContain("data-quote");
});
