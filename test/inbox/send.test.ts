import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import PostalMime from "postal-mime";
import { hardBounce, sesEvent } from "@/test/deliverability/fixture";
import { mail, TEAM } from "@/test/inbox/mail";
import { seenOf, sesId, SHOP, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import { must } from "@/invariant";
import type { Draft, DraftCreate, Mailbox } from "@/inbox/types";
import { asBody } from "@/test/read-body";
import { waitWall } from "@/test/wait";

setDefaultTimeout(60_000);
let f: Wired;
let team: Mailbox;
beforeEach(async () => {
  f = await wired();
  team = await f.mailbox("main", TEAM, {
    display_name: "Zespół Łódź",
    aliases: [{ address: "sales@example.com", display_name: "Sales" }],
  });
});
afterEach(async () => {
  const { failures } = f;
  await f.close();
  expect(failures).toEqual([]);
});
const parsed = (index = -1) => PostalMime.parse(must(f.sink.messages.at(index), "message").data);
const sendProblem = async (thread: string) => (await f.thread("main", thread)).send_problem;

test("a conversation: mail arrives, is answered, and the answer to SES's id joins it", async () => {
  const first = await f.deliver(
    "main",
    team.uuid,
    mail({
      id: "CAF+AbC=XyZ@mail.example.net",
      headers: ["References: <Older-One@mail.example.net>"],
      to: "sales+spring@example.com",
    }),
    { deliveredTo: "sales+spring@example.com" },
  );
  const [received] = (await f.thread("main", first.thread)).messages;
  expect(received?.delivered_to).toBe("sales@example.com");

  const draft = await f.draft("main", team, {
    from: "sales@example.com",
    subject: "Re: Question – zażółć",
    html: "<p>Sure, <b>żółw</b></p><blockquote>Hi there</blockquote>",
    reply_to_message: first.message,
  });
  expect(draft.data).toMatchObject({ thread_uuid: first.thread, reply_to_message: first.message });
  const answer = await f.send("main", draft.data.uuid);
  expect(answer.status).toBe(200);
  expect(answer.data).toMatchObject({
    uuid: draft.data.uuid,
    status: "sent",
    thread_uuid: first.thread,
    from: { name: "Sales", address: "sales@example.com" },
    refused: [],
  });

  const out = await parsed();
  expect(out.from).toMatchObject({ name: "Sales", address: "sales@example.com" });
  expect(out.subject).toBe("Re: Question – zażółć");
  // Other clients compare ids letter by letter, so theirs go back exactly as they came.
  expect(out.inReplyTo).toBe("<CAF+AbC=XyZ@mail.example.net>");
  expect(out.references).toBe("<Older-One@mail.example.net> <CAF+AbC=XyZ@mail.example.net>");
  expect(out.date).toBe(
    f.clock
      .now()
      .toISOString()
      .replace(/\.\d+Z/, ".000Z"),
  );
  expect(out.html).toContain("<b>żółw</b>");
  expect(out.text).toContain("Sure, żółw");
  const names = out.headers.map((header) => header.key);
  expect(names).toContain("x-ses-configuration-set");
  expect(names.filter((name) => name.startsWith("list-"))).toEqual([]);

  // The recipient's client only ever saw the id SES gave the message.
  const next = await f.deliver(
    "main",
    team.uuid,
    mail({
      id: "second@mail.example.net",
      subject: "Something else",
      headers: [`In-Reply-To: <${sesId(1)}@eu-west-1.amazonses.com>`],
    }),
  );
  expect(next.thread).toBe(first.thread);
  const thread = await f.thread("main", first.thread);
  expect(thread.messages.map((message) => message.direction)).toEqual([
    "inbound",
    "outbound",
    "inbound",
  ]);
  // Our next answer names the ids the other side knows.
  const again = await f.draft("main", team, { reply_to_message: next.message });
  await f.send("main", again.data.uuid);
  expect((await parsed()).references).toContain("<second@mail.example.net>");
  const own = await f.app("main", "GET", `/messages/${draft.data.uuid}/raw`);
  expect(own.status).toBe(200);
  expect(own.text.trim()).toBe(must(f.sink.messages[0], "first message").data.trim());
});

test("names with commas, copies, hidden copies, files and an alternative text", async () => {
  const draft = await f.draft("main", team, {
    to: [{ name: "Kowalski, Jan", address: "Jan@example.net" }],
    cc: [{ name: 'Nowak, "Ania" Żak', address: "ania@example.net" }],
    bcc: [
      { name: "Quiet, One", address: "quiet@example.net" },
      { name: "", address: "ania@example.net" },
    ],
    subject: "",
  });
  const bytes = new Uint8Array([0, 1, 2, 255]);
  const added = await f.upload("main", draft.data.uuid, "zażółć, plan;1.bin", "text/x-odd", bytes);
  expect(added.data).toMatchObject({ filename: "zażółć, plan;1.bin", size: 4 });
  const answer = await f.send("main", draft.data.uuid);
  expect(answer.data.status).toBe("sent");
  expect(answer.data.bcc).toHaveLength(2);
  const message = must(f.sink.messages.at(-1), "message");
  expect(message.to).toEqual(["Jan@example.net", "ania@example.net", "quiet@example.net"]);
  expect(message.data).not.toContain("quiet@example.net");
  const out = await parsed();
  expect(out.from).toMatchObject({ name: "Zespół Łódź", address: TEAM });
  expect(out.to).toMatchObject([{ name: "Kowalski, Jan", address: "Jan@example.net" }]);
  expect(out.cc).toMatchObject([{ name: 'Nowak, "Ania" Żak', address: "ania@example.net" }]);
  expect(out.attachments[0]).toMatchObject({
    filename: "zażółć, plan;1.bin",
    disposition: "attachment",
  });
  expect(asBody<ArrayBuffer>(out.attachments[0]?.content)).toEqual(bytes.buffer);
  const file = await f.app("main", "GET", `/attachments/${answer.data.attachments[0]?.uuid}`);
  expect(file.headers.get("content-type")).toBe("application/octet-stream");
  expect(file.headers.get("content-security-policy")).toBe("sandbox");
  expect(file.headers.get("x-content-type-options")).toBe("nosniff");
  expect(file.headers.get("content-disposition")).toContain("filename*=UTF-8''za%C5%BC%C3%B3");
});

test("a long reference chain goes out as its first and latest ids", async () => {
  const chain = Array.from({ length: 60 }, (_, n) => `<r${n}@example.net>`);
  const { message } = await f.deliver(
    "main",
    team.uuid,
    mail({ id: "last@example.net", headers: [`References: ${chain.join("\r\n ")}`] }),
  );
  const draft = await f.draft("main", team, { reply_to_message: message });
  await f.send("main", draft.data.uuid);
  const ids = must((await parsed()).references, "references").split(/\s+/);
  expect(ids).toHaveLength(21);
  expect(ids[0]).toBe("<r0@example.net>");
  expect(ids.slice(-2)).toEqual(["<r59@example.net>", "<last@example.net>"]);
});

test("every recipient passes the address policy, and a refusal names address and reason", async () => {
  const refuse = async (more: Partial<DraftCreate>) => {
    const draft = await f.draft("main", team, more);
    const answer = await f.send("main", draft.data.uuid);
    // It is still a draft: nothing was sent, and it can be corrected.
    expect((await f.app("main", "GET", `/drafts/${draft.data.uuid}`)).status).toBe(200);
    return answer;
  };
  expect((await refuse({ to: [] })).message).toContain("recipient");
  expect((await refuse({ cc: [{ name: "", address: "half@" }] })).message).toContain("half@:");
  for (const field of ["to", "cc", "bcc"]) {
    const address = `${field}-blocked@example.net`;
    await f.project("main", "POST", "/api/address-rules", {
      value: address,
      kind: "address",
      action: "block",
    });
    const answer = await refuse({ [field]: [{ name: "", address }] });
    expect(answer.status).toBe(400);
    expect(answer.message).toContain(`${address}: an address rule`);
  }
  const many = Array.from({ length: 51 }, (_, n) => ({ name: "", address: `p${n}@example.net` }));
  expect((await refuse({ to: many })).message).toContain("50");
  expect(f.sink.messages).toEqual([]);
});

test("someone who left the newsletter can still be answered; an earlier bounce names its way out", async () => {
  await f.project("main", "POST", "/api/subscribers", {
    email: "ana@example.net",
    name: "Ana",
    status: "blocklisted",
    lists: [],
  });
  const draft = await f.draft("main", team, { cc: [{ name: "", address: "ana@example.net" }] });
  expect((await f.send("main", draft.data.uuid)).data.status).toBe("sent");

  await f.project("other", "POST", "/api/subscribers", {
    email: "gone@example.net",
    name: "Gone",
    status: "enabled",
    lists: [],
  });
  const other = await f.superUser("other");
  const bounce = await f.project(
    "other",
    "POST",
    "/webhooks/bounce",
    { email: "gone@example.net", source: "api", type: "hard" },
    other,
  );
  expect(bounce.status).toBe(200);
  await f.settings({ "validation.disposable_lists": [], "validation.enabled": true });
  const next = await f.draft("main", team, { to: [{ name: "", address: "gone@example.net" }] });
  const refused = await f.send("main", next.data.uuid);
  expect(refused.status).toBe(400);
  expect(refused.message).toContain("gone@example.net: mail to it bounced earlier");
  expect(refused.message).toContain('"allow" rule for gone@example.net');
  await f.project("main", "POST", "/api/address-rules", {
    value: "gone@example.net",
    kind: "address",
    action: "allow",
  });
  expect((await f.send("main", next.data.uuid)).data.status).toBe("sent");
});

test("two requests for one draft send it once, and a later one gets its state", async () => {
  let held = true;
  f.endpoint.hold = () => held;
  const { data } = await f.draft("main", team);
  const both = [f.send("main", data.uuid), f.send("main", data.uuid)];
  await waitWall(() => f.sink.heldOpen() === 1);
  expect((await f.thread("main", data.thread_uuid)).messages[0]).toMatchObject({
    status: "sending",
    sent_revision: data.revision,
  });
  // The other tab: the draft can no longer change.
  const update = { ...data, revision: data.revision };
  expect((await f.app("main", "PUT", `/drafts/${data.uuid}`, update)).status).toBe(404);
  expect((await f.app("main", "DELETE", `/drafts/${data.uuid}`, seenOf(data))).status).toBe(404);
  held = false;
  f.endpoint.reply = () => `250 Ok ${sesId(1)}`;
  f.sink.release();
  const answers = await Promise.all(both);
  expect(answers.map((answer) => answer.data.status)).toEqual(["sent", "sent"]);
  expect((await f.send("main", data.uuid)).data.status).toBe("sent");
  expect(f.sink.messages).toHaveLength(1);
});

test("a draft another tab saved keeps that version", async () => {
  const { data } = await f.draft("main", team);
  const save = (subject: string) =>
    f.app<Draft>("main", "PUT", `/drafts/${data.uuid}`, { ...data, subject });
  const answers = await Promise.all([save("One"), save("Two")]);
  expect(answers.map((answer) => answer.status).sort((a, b) => a - b)).toEqual([200, 409]);
  const kept = (await f.app<Draft>("main", "GET", `/drafts/${data.uuid}`)).data;
  expect(kept.subject).toBe(
    must(
      answers.find((item) => item.status === 200),
      "winner",
    ).data.subject,
  );
  // A create repeated after a lost answer changes nothing either.
  const uuid = crypto.randomUUID();
  const created = await f.draft("main", team, { uuid, subject: "Mine" });
  const repeated = await f.draft("main", team, { uuid, subject: "Repeated" });
  expect([created.data.uuid, repeated.data.subject]).toEqual([uuid, "Mine"]);
});

test("only what the user saw is sent", async () => {
  const { data } = await f.draft("main", team);
  const file = await f.upload("main", data.uuid, "a.txt", "text/plain", Buffer.from("A"));
  const attachments = [file.data.uuid];
  for (const seen of [
    { revision: 0, attachments: [] },
    { revision: data.revision, attachments: [] },
    { revision: data.revision + 1, attachments },
    { revision: data.revision, attachments: [...attachments, crypto.randomUUID()] },
  ]) {
    expect((await f.send("main", data.uuid, seen)).status).toBe(409);
  }
  expect((await f.app("main", "POST", `/drafts/${data.uuid}/send`)).status).toBe(400);
  expect(f.sink.messages).toEqual([]);
  const sent = await f.send("main", data.uuid, { revision: data.revision, attachments });
  expect(sent.data.status).toBe("sent");
  // Once it is out, the body no longer matters.
  const again = await f.send("main", data.uuid, { revision: 0, attachments: [] });
  const submitted = { uuid: data.uuid, status: "sent", sent_revision: data.revision };
  expect(sent.data).toMatchObject(submitted);
  expect(again.data).toMatchObject(submitted);
  expect(f.sink.messages).toHaveLength(1);
});

test("no draft has revision 0, so asking with it sends nothing", async () => {
  const { data } = await f.draft("main", team);
  expect(data.revision).toBeGreaterThan(0);
  expect((await f.send("main", data.uuid, { revision: 0, attachments: [] })).status).toBe(409);
  expect(f.sink.messages).toEqual([]);
  expect((await f.app("main", "GET", `/drafts/${data.uuid}`)).data).toEqual(data);
});

test("a refused, a dropped and a partly refused message", async () => {
  f.endpoint.reply = () => "554 Message rejected: address is not verified.";
  const refused = await f.draft("main", team);
  const failed = await f.send("main", refused.data.uuid);
  expect(failed.data).toMatchObject({
    status: "failed",
    sent_revision: refused.data.revision,
  });
  expect(failed.data.status_detail).toContain("554 Message rejected");
  expect(await sendProblem(failed.data.thread_uuid)).toBe("failed");

  f.endpoint.reject = () => true;
  const nobody = await f.draft("main", team);
  const none = await f.send("main", nobody.data.uuid);
  expect(none.data.status).toBe("failed");
  expect(none.data.status_detail).toContain("550 no such user");

  f.endpoint.reject = (to) => to === "bad@example.net";
  f.endpoint.reply = () => `250 Ok ${sesId(7)}`;
  const mixed = await f.draft("main", team, { cc: [{ name: "", address: "bad@example.net" }] });
  const partly = await f.send("main", mixed.data.uuid);
  expect(partly.data).toMatchObject({
    status: "sent",
    refused: [{ address: "bad@example.net", reason: "550 no such user" }],
  });
  expect((await f.app("main", "POST", `/messages/${mixed.data.uuid}/resend`)).status).toBe(409);

  f.endpoint.reply = () => null;
  const lost = await f.draft("main", team);
  const unknown = await f.send("main", lost.data.uuid);
  expect(unknown.data).toMatchObject({ status: "unknown", sent_revision: lost.data.revision });
  const before = f.sink.messages.length;
  f.clock.advance(3_600_000);
  expect((await f.send("main", lost.data.uuid)).data.status).toBe("unknown");
  expect(f.sink.messages).toHaveLength(before);
});

test("send again makes one new draft, however often it is asked", async () => {
  f.endpoint.reply = () => null;
  const original = await f.draft("main", team, { subject: "Plan" });
  await f.upload("main", original.data.uuid, "a.txt", "text/plain", Buffer.from("A"));
  await f.send("main", original.data.uuid);
  const again = () => f.app<Draft>("main", "POST", `/messages/${original.data.uuid}/resend`);
  const [one, two] = await Promise.all([again(), again()]);
  expect(one.status).toBe(200);
  expect(two.data.uuid).toBe(one.data.uuid);
  expect(one.data.uuid).not.toBe(original.data.uuid);
  expect(one.data.attachments).toMatchObject([{ filename: "a.txt", size: 1 }]);
  delete f.endpoint.reply;
  expect((await f.send("main", one.data.uuid)).data.status).toBe("sent");
  expect((await again()).status).toBe(409);
  const ids = f.sink.messages.map((item) => /^Message-ID: (.*)$/im.exec(item.data)?.[1]);
  expect(new Set(ids).size).toBe(2);
});

test("SES's notices settle a message whose reply was lost", async () => {
  f.endpoint.reply = () => null;
  const settle = async (type: string, id: string) => {
    const draft = await f.draft("main", team);
    const { data } = await f.send("main", draft.data.uuid);
    expect(data.status).toBe("unknown");
    const messageId = must(
      /^Message-ID: (.*)$/im.exec(must(f.sink.messages.at(-1), "message").data)?.[1],
      "id",
    );
    const notice = sesEvent(f, type, { sesId: id, messageId, to: "ana@example.net" });
    expect((await f.notify(notice)).status).toBe(200);
    const thread = await f.thread("main", data.thread_uuid);
    expect(thread.messages[0]?.status).toBe("sent");
    expect(thread.send_problem).toBeNull();
    const reply = await f.deliver(
      "main",
      team.uuid,
      mail({
        id: `${id}-r@example.net`,
        headers: [`In-Reply-To: <${id}@eu-west-1.amazonses.com>`],
      }),
    );
    expect(reply.thread).toBe(thread.uuid);
  };
  await settle("Send", sesId(3));
  await settle("Delivery", sesId(4));
});

test("a bounce of a 1:1 message is the inbox's alone, also when a subscriber has the address", async () => {
  const subscriber = await f.project<{ id: number }>("main", "POST", "/api/subscribers", {
    email: "ana@example.net",
    name: "Ana",
    status: "enabled",
    lists: [],
  });
  const state = async () =>
    (
      await f.project<Record<string, unknown>>(
        "main",
        "GET",
        `/api/subscribers/${subscriber.data.id}`,
      )
    ).data;
  const before = await state();
  const draft = await f.draft("main", team);
  const { data } = await f.send("main", draft.data.uuid);
  const notice = (id: string, messageId: string) =>
    sesEvent(f, "Bounce", {
      sesId: id,
      messageId,
      to: "ana@example.net",
      extra: hardBounce("ana@example.net", f.clock.now().toISOString()),
    });
  // Long threads truncate the headers, so only SES's own id is there.
  for (const id of ["one", "one", "two"]) {
    expect((await f.notify(notice(sesId(1), ""), id)).status).toBe(200);
  }
  const thread = await f.thread("main", data.thread_uuid);
  expect(thread).toMatchObject({ folder: "inbox", unread_count: 1, send_problem: "bounced" });
  expect(thread.messages[0]?.status_detail).toContain("550 5.1.1");
  const complaint = sesEvent(f, "Complaint", {
    sesId: sesId(1),
    messageId: "",
    to: "ana@example.net",
    extra: { complaint: { complainedRecipients: [{ emailAddress: "ana@example.net" }] } },
  });
  expect((await f.notify(complaint)).status).toBe(200);

  // A notice nobody can claim names neither message nor send: an attention line, not a subscriber.
  expect((await f.notify(notice("0100-unknown", "<x@example.com>"))).status).toBe(200);
  expect(await f.logs()).toContain("An SES notice matched no project");
  expect(await state()).toEqual(before);
  expect((await f.project("main", "GET", "/api/bounces")).data.total).toBe(0);
  expect(f.pushes()).toMatchObject([
    {
      title: "Not delivered: Offer",
      url: `/inbox/main/t/${data.thread_uuid}`,
      tag: data.uuid,
      badge: 1,
    },
  ]);
});

test("a crash while sending leaves the message, unknown, and sends it no second time", async () => {
  f.endpoint.hold = () => true;
  const { data } = await f.draft("main", team);
  const pending = f.send("main", data.uuid);
  await waitWall(() => f.sink.heldOpen() === 1);
  const copy = join(await mkdtemp(join(tmpdir(), "iglo-email-b192c-")), "data");
  await cp(f.dataDir, copy, { recursive: true });
  f.sink.release();
  expect((await pending).data.status).toBe("sent");
  await f.close();
  f = await wired({ dataDir: copy });
  const thread = await f.thread("main", data.thread_uuid);
  const left = { uuid: data.uuid, status: "unknown", sent_revision: data.revision };
  expect(thread.messages).toMatchObject([left]);
  expect((await f.send("main", data.uuid)).data).toMatchObject(left);
  expect(f.sink.messages).toEqual([]);
  await rm(copy, { recursive: true, force: true });
});

test("the restore hold refuses a send, and files over the limit are refused", async () => {
  const { data } = await f.draft("main", team);
  const big = await f.upload("main", data.uuid, "big", "", new Uint8Array(26 * 1024 * 1024));
  expect(big.status).toBe(413);
  f.hold("main");
  const held = await f.send("main", data.uuid);
  expect([held.status, held.code]).toEqual([503, "held"]);
  expect((await f.app("main", "GET", `/drafts/${data.uuid}`)).status).toBe(200);
  expect(f.sink.messages).toEqual([]);
});

test("an address the mailbox lost cannot send, and another project's draft cannot be sent", async () => {
  const shop = await f.mailbox("other", SHOP);
  const { data } = await f.draft("main", team, { from: "sales@example.com" });
  await f.app("main", "PUT", `/mailboxes/${team.uuid}`, { aliases: [] });
  expect((await f.send("main", data.uuid)).message).toContain("sales@example.com");
  const theirs = await f.draft("other", shop);
  expect((await f.send("main", theirs.data.uuid)).status).toBe(404);
  const inbound = await f.deliver("main", team.uuid, mail({ id: "x@example.net" }));
  expect((await f.send("main", inbound.message)).status).toBe(404);
});
