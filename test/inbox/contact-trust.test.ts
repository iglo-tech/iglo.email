import { afterAll, beforeAll, expect, test } from "bun:test";
import { mail, TEAM } from "@/test/inbox/mail";
import { wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import type { Address, Message, SenderTrust } from "@/inbox/types";
import type { Mailbox } from "@/inbox/types";

// Sender trust tiers (#400): a contact is only `seen` until history or the user's own
// always-allow mark makes it `trusted`, per mailbox. Sending (settled), answering and
// starring earn derived trust; the manual mark toggles only itself.

let f: Wired;
let team: Mailbox;
let shop: Mailbox;
beforeAll(async () => {
  f = await wired({ alone: true });
  team = await f.mailbox("main", TEAM);
  shop = await f.mailbox("main", "shop@example.com");
});
afterAll(async () => {
  const { failures } = f;
  await f.close();
  expect(failures).toEqual([]);
});

let seq = 0;
async function deliver(mailbox: Mailbox, from: string, subject: string, headers?: Array<string>) {
  seq += 1;
  return f.deliver(
    "main",
    mailbox.uuid,
    mail({
      id: `trust-${seq}@example.net`,
      from: `Writer <${from}>`,
      subject,
      ...(headers !== undefined ? { headers } : {}),
    }),
  );
}

const tier = (mailbox: string, address: string) =>
  f.app<SenderTrust>("main", "GET", `/contacts/trust?mailbox=${mailbox}&address=${address}`);
const mark = (mailbox: string, address: string, trusted: boolean, name?: string) =>
  f.app<SenderTrust>("main", "POST", "/contacts/trust", {
    mailbox,
    address,
    trusted,
    ...(name !== undefined ? { name } : {}),
  });
const contacts = (mailbox: string, q: string) =>
  f.app<Array<Address>>("main", "GET", `/contacts?q=${q}&mailbox=${mailbox}&limit=100`);

async function sendTo(
  mailbox: Mailbox,
  to: Array<string>,
  extra: Record<string, unknown> = {},
): Promise<Message> {
  const draft = await f.app<Message>("main", "POST", "/drafts", {
    mailbox: mailbox.uuid,
    from: mailbox.address,
    to: to.map((address) => ({ name: "", address })),
    cc: [],
    bcc: [],
    subject: "Hello",
    html: "<p>Hello</p>",
    ...extra,
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await f.send("main", draft.data.uuid);
  expect(sent.status, sent.text).toBe(200);
  return sent.data;
}

test("unknown becomes seen after inbound mail, and the manual mark toggles trusted and back", async () => {
  const before = await tier(team.uuid, "writer@away.test");
  expect(before.status, before.text).toBe(200);
  expect(before.data).toEqual({
    address: "writer@away.test",
    tier: "unknown",
    manual: false,
    derived: false,
  });

  await deliver(team, "writer@away.test", "First");
  expect((await tier(team.uuid, "writer@away.test")).data).toEqual({
    address: "writer@away.test",
    tier: "seen",
    manual: false,
    derived: false,
  });
  // The same address in the other mailbox is still unknown: trust never crosses mailboxes.
  expect((await tier(shop.uuid, "writer@away.test")).data.tier).toBe("unknown");

  const marked = await mark(team.uuid, "Writer@Away.Test", true, "Writer");
  expect(marked.status, marked.text).toBe(200);
  expect(marked.data).toEqual({
    address: "writer@away.test",
    tier: "trusted",
    manual: true,
    derived: false,
  });
  expect((await tier(shop.uuid, "writer@away.test")).data.tier).toBe("unknown");

  // Autocomplete still suggests the sender, seen or trusted alike.
  for (let round = 0; round < 2; round++) {
    const list = await contacts(team.uuid, "writer");
    expect(list.status, list.text).toBe(200);
    expect(list.data.map((one) => one.address)).toContain("writer@away.test");
    expect((await mark(team.uuid, "writer@away.test", round === 0 ? false : true)).status).toBe(
      200,
    );
  }
  expect((await tier(team.uuid, "writer@away.test")).data).toMatchObject({
    tier: "trusted",
    manual: true,
  });
  expect((await mark(team.uuid, "writer@away.test", false)).data).toEqual({
    address: "writer@away.test",
    tier: "seen",
    manual: false,
    derived: false,
  });
});

test("sending and answering earn derived trust, which clearing the manual mark keeps", async () => {
  const sent = await sendTo(team, ["penpal@away.test"]);
  expect(sent.status).toBe("sent");
  expect((await tier(team.uuid, "penpal@away.test")).data).toEqual({
    address: "penpal@away.test",
    tier: "trusted",
    manual: false,
    derived: true,
  });
  // The newcomer we wrote to is suggested in compose, as before.
  const list = await contacts(team.uuid, "penpal");
  expect(list.data.map((one) => one.address)).toContain("penpal@away.test");

  const theirs = await deliver(team, "replier@away.test", "Question");
  expect((await tier(team.uuid, "replier@away.test")).data.tier).toBe("seen");
  const answer = await sendTo(team, ["replier@away.test"], { reply_to_message: theirs.message });
  expect(answer.status).toBe("sent");
  expect((await tier(team.uuid, "replier@away.test")).data).toEqual({
    address: "replier@away.test",
    tier: "trusted",
    manual: false,
    derived: true,
  });

  expect((await mark(team.uuid, "replier@away.test", true)).data.manual).toBe(true);
  // Clearing the manual mark leaves the history-derived trust standing.
  expect((await mark(team.uuid, "replier@away.test", false)).data).toEqual({
    address: "replier@away.test",
    tier: "trusted",
    manual: false,
    derived: true,
  });
});

test("starring trusts the conversation's senders, and un-starring revokes nothing", async () => {
  const first = await deliver(team, "friend@away.test", "Starred thread");
  const reply = await deliver(team, "starry@away.test", "Re: Starred thread", [
    `In-Reply-To: <trust-${seq}@example.net>`,
    `References: <trust-${seq}@example.net>`,
  ]);
  expect(reply.thread).toBe(first.thread);
  const threadUuid = reply.thread;
  for (const address of ["friend@away.test", "starry@away.test"]) {
    expect((await tier(team.uuid, address)).data.tier).toBe("seen");
  }

  const starred = await f.app("main", "PATCH", "/threads", {
    uuids: [threadUuid],
    starred: true,
  });
  expect(starred.status, starred.text).toBe(200);
  for (const address of ["friend@away.test", "starry@away.test"]) {
    expect((await tier(team.uuid, address)).data).toMatchObject({
      tier: "trusted",
      manual: false,
      derived: true,
    });
  }

  const unstarred = await f.app("main", "PATCH", "/threads", {
    uuids: [threadUuid],
    starred: false,
  });
  expect(unstarred.status, unstarred.text).toBe(200);
  for (const address of ["friend@away.test", "starry@away.test"]) {
    expect((await tier(team.uuid, address)).data.tier).toBe("trusted");
  }
});

test("a refused recipient stays seen while the accepted one is trusted", async () => {
  f.endpoint.reject = (to) => to === "refused@away.test";
  try {
    const sent = await sendTo(team, ["accepted@away.test", "refused@away.test"]);
    expect(sent.status).toBe("sent");
    expect(sent.refused.map((one) => one.address)).toEqual(["refused@away.test"]);
  } finally {
    delete f.endpoint.reject;
  }
  expect((await tier(team.uuid, "accepted@away.test")).data).toMatchObject({
    tier: "trusted",
    derived: true,
  });
  // Claiming the send made them seen; the refusal earns no trust.
  expect((await tier(team.uuid, "refused@away.test")).data).toEqual({
    address: "refused@away.test",
    tier: "seen",
    manual: false,
    derived: false,
  });
});

test("a send the server does not take earns no trust", async () => {
  f.endpoint.reply = () => "451 Try again later";
  try {
    const sent = await sendTo(team, ["unreached@away.test"]);
    expect(sent.status).toBe("failed");
  } finally {
    delete f.endpoint.reply;
  }
  expect((await tier(team.uuid, "unreached@away.test")).data).toMatchObject({
    tier: "seen",
    derived: false,
  });
});

test("inbox:send is required for the manual mark, on both mounts", async () => {
  const reader = await f.apiUser("main", ["inbox:get"]);
  const refused = await f.project(
    "main",
    "POST",
    "/api/inbox/contacts/trust",
    { mailbox: team.uuid, address: "guarded@away.test", trusted: true },
    reader,
  );
  expect(refused.status).toBe(403);
  const read = await f.project<SenderTrust>(
    "main",
    "GET",
    `/api/inbox/contacts/trust?mailbox=${team.uuid}&address=guarded@away.test`,
    undefined,
    reader,
  );
  expect(read.status, read.text).toBe(200);
  expect(read.data.tier).toBe("unknown");

  const sender = await f.apiUser("main", ["inbox:send"]);
  const allowed = await f.project<SenderTrust>(
    "main",
    "POST",
    "/api/inbox/contacts/trust",
    { mailbox: team.uuid, address: "guarded@away.test", trusted: true },
    sender,
  );
  expect(allowed.status, allowed.text).toBe(200);
  expect(allowed.data).toMatchObject({ tier: "trusted", manual: true });
});

test("a malformed trust request is refused", async () => {
  const sent = await deliver(team, "strict@away.test", "Strict");
  expect(sent.message).toBeTruthy();
  for (const body of [
    { mailbox: team.uuid, address: "strict@away.test" },
    { mailbox: team.uuid, address: "strict@away.test", trusted: "yes" },
    { mailbox: "nope", address: "strict@away.test", trusted: true },
    { mailbox: team.uuid, address: "not-an-address", trusted: true },
    { mailbox: team.uuid, trusted: true },
  ]) {
    const refused = await f.app("main", "POST", "/contacts/trust", body);
    expect({ body, status: refused.status }).toEqual({ body, status: 400 });
  }
  const missing = await f.app("main", "GET", `/contacts/trust?mailbox=${team.uuid}`);
  expect(missing.status).toBe(400);
  // Nothing was marked along the way.
  expect((await tier(team.uuid, "strict@away.test")).data.tier).toBe("seen");
});
