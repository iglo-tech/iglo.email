import { afterAll, beforeAll, expect, test } from "bun:test";
import { mail, TEAM } from "@/test/inbox/mail";
import { wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import type { ReportSpamFromSenderPreview, ReportSpamFromSenderResult } from "@/inbox/types";
import type { Mailbox } from "@/inbox/types";

// "Report spam from this sender" (#404): one action moves every visible inbox/archive
// conversation whose inbound header From matches the address (or the exact domain) to spam,
// through the thread patch paths — in batches over the 200 limit, scoped to the mount and to
// the mailbox filter when the view has one.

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
async function deliver(
  mailbox: Mailbox,
  from: string,
  subject: string,
  headers?: Array<string>,
  tag?: string,
) {
  seq += 1;
  const fields: Parameters<typeof mail>[0] = {
    id: `${tag ?? `spam-${seq}`}@example.net`,
    from: `S <${from}>`,
    subject,
  };
  if (headers !== undefined) {
    fields.headers = headers;
  }
  return f.deliver("main", mailbox.uuid, mail(fields));
}

async function move(thread: string, folder: string) {
  const answer = await f.app("main", "PATCH", "/threads", { uuids: [thread], folder });
  expect(answer.status, answer.text).toBe(200);
}

function folderOf(thread: string) {
  return f.threads("main", "?view=spam&limit=100").then(async (spam) => {
    if (spam.some((one) => one.uuid === thread)) {
      return "spam";
    }
    for (const view of ["inbox", "archive", "trash"]) {
      const found = (await f.threads("main", `?view=${view}&limit=100`)).some(
        (one) => one.uuid === thread,
      );
      if (found) {
        return view;
      }
    }
    return null;
  });
}

const preview = (body: Record<string, unknown>) =>
  f.app<ReportSpamFromSenderPreview>("main", "POST", "/threads/report-spam-sender", {
    ...body,
    preview: true,
  });
const act = (body: Record<string, unknown>) =>
  f.app<ReportSpamFromSenderResult>("main", "POST", "/threads/report-spam-sender", body);

test("by address: inbox and archive move, a mixed conversation whole, one comes back alone", async () => {
  const archived = await deliver(team, "sender@example.net", "Archived one");
  await move(archived.thread, "archive");
  const inbox = await deliver(team, "sender@example.net", "Inbox one");
  const mixedFirst = await deliver(team, "friend@example.org", "Mixed", undefined, "mixed-first");
  const mixedReply = await deliver(team, "sender@example.net", "Re: Mixed", [
    "In-Reply-To: <mixed-first@example.net>",
    "References: <mixed-first@example.net>",
  ]);
  expect(mixedReply.thread).toBe(mixedFirst.thread);
  const friend = await deliver(team, "friend@example.org", "Friend only");
  const alreadySpam = await deliver(team, "sender@example.net", "Already spam");
  await move(alreadySpam.thread, "spam");
  const alreadyTrash = await deliver(team, "sender@example.net", "Already trash");
  await move(alreadyTrash.thread, "trash");

  const counted = await preview({ kind: "address", value: "Sender@Example.Net" });
  expect(counted.status, counted.text).toBe(200);
  expect(counted.data).toEqual({ threads: 3 });

  const acted = await act({ kind: "address", value: "sender@example.net" });
  expect(acted.status, acted.text).toBe(200);
  expect(acted.data).toEqual({ moved: 3, skipped: 0 });

  expect(await folderOf(archived.thread)).toBe("spam");
  expect(await folderOf(inbox.thread)).toBe("spam");
  expect(await folderOf(mixedFirst.thread)).toBe("spam");
  expect(await folderOf(friend.thread)).toBe("inbox");
  // Already in spam or trash: untouched by the action.
  expect(await folderOf(alreadySpam.thread)).toBe("spam");
  expect(await folderOf(alreadyTrash.thread)).toBe("trash");

  // "Not spam" on one conversation brings back only that one.
  await move(mixedFirst.thread, "inbox");
  expect(await folderOf(mixedFirst.thread)).toBe("inbox");
  expect(await folderOf(inbox.thread)).toBe("spam");
});

test("by domain: the exact domain moves, a subdomain stays", async () => {
  const exact = await deliver(team, "one@zoned.example", "Exact domain");
  const other = await deliver(team, "two@zoned.example", "Other exact");
  const sub = await deliver(team, "three@sub.zoned.example", "Subdomain");

  const counted = await preview({ kind: "domain", value: "ZONED.EXAMPLE" });
  expect(counted.data).toEqual({ threads: 2 });
  const acted = await act({ kind: "domain", value: "zoned.example" });
  expect(acted.data).toEqual({ moved: 2, skipped: 0 });
  expect(await folderOf(exact.thread)).toBe("spam");
  expect(await folderOf(other.thread)).toBe("spam");
  expect(await folderOf(sub.thread)).toBe("inbox");
});

test("the mailbox filter narrows the action to that mailbox", async () => {
  const mine = await deliver(team, "boxes@example.net", "Team box");
  const theirs = await deliver(shop, "boxes@example.net", "Shop box");

  const counted = await preview({
    kind: "address",
    value: "boxes@example.net",
    mailbox: team.uuid,
  });
  expect(counted.data).toEqual({ threads: 1 });
  const acted = await act({
    kind: "address",
    value: "boxes@example.net",
    mailbox: team.uuid,
  });
  expect(acted.data).toEqual({ moved: 1, skipped: 0 });
  expect(await folderOf(mine.thread)).toBe("spam");
  expect(await folderOf(theirs.thread)).toBe("inbox");
});

test("a conversation with a draft moves to spam with its draft in it", async () => {
  const thread = await deliver(team, "drafty@example.net", "Drafted");
  const draft = await f.app("main", "POST", "/drafts", {
    mailbox: team.uuid,
    from: TEAM,
    to: [{ name: "S", address: "drafty@example.net" }],
    cc: [],
    bcc: [],
    subject: "Re: Drafted",
    html: "<p>Draft</p>",
    reply_to_message: thread.message,
  });
  expect(draft.status, draft.text).toBe(200);

  const acted = await act({ kind: "address", value: "drafty@example.net" });
  expect(acted.data).toEqual({ moved: 1, skipped: 0 });
  expect(await folderOf(thread.thread)).toBe("spam");
  const shown = await f.thread("main", thread.thread);
  expect(shown.messages.some((message) => message.status === "draft")).toBe(true);
  const drafts = await f.threads("main", "?view=drafts&limit=100");
  expect(drafts.some((one) => one.uuid === thread.thread)).toBe(true);
});

test("more than 200 conversations move in batches", async () => {
  for (let at = 0; at < 205; at++) {
    await deliver(team, "bulk@example.net", `Bulk ${at}`);
  }
  const counted = await preview({ kind: "address", value: "bulk@example.net" });
  expect(counted.data).toEqual({ threads: 205 });
  const acted = await act({ kind: "address", value: "bulk@example.net" });
  expect(acted.data).toEqual({ moved: 205, skipped: 0 });
  const again = await preview({ kind: "address", value: "bulk@example.net" });
  expect(again.data).toEqual({ threads: 0 });
});

test("inbox:send is required, on the project mount", async () => {
  const thread = await deliver(team, "guarded@example.net", "Guarded");
  const reader = await f.apiUser("main", ["inbox:get"]);
  for (const body of [
    { kind: "address", value: "guarded@example.net", preview: true },
    { kind: "address", value: "guarded@example.net" },
  ]) {
    const refused = await f.project(
      "main",
      "POST",
      "/api/inbox/threads/report-spam-sender",
      body,
      reader,
    );
    expect(refused.status).toBe(403);
  }
  expect(await folderOf(thread.thread)).toBe("inbox");

  const sender = await f.apiUser("main", ["inbox:send"]);
  const allowed = await f.project<ReportSpamFromSenderResult>(
    "main",
    "POST",
    "/api/inbox/threads/report-spam-sender",
    { kind: "address", value: "guarded@example.net" },
    sender,
  );
  expect(allowed.status, allowed.text).toBe(200);
  expect(allowed.data).toEqual({ moved: 1, skipped: 0 });
  expect(await folderOf(thread.thread)).toBe("spam");
});

test("a malformed sender is refused", async () => {
  for (const body of [
    { kind: "sender", value: "x@example.net" },
    { kind: "address", value: "not-an-address" },
    { kind: "domain", value: "x@example.net" },
    { kind: "address", value: "x@example.net", mailbox: "nope" },
    { kind: "address", value: "x@example.net", preview: "yes" },
  ]) {
    const refused = await act(body);
    expect({ body, status: refused.status }).toEqual({ body, status: 400 });
  }
});
