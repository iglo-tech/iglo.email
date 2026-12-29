import { afterAll, beforeAll, expect, test } from "bun:test";
import { mail, TEAM } from "@/test/inbox/mail";
import { OTHER, seenOf, SHOP, wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import { must } from "@/invariant";
import type {
  Address,
  Draft,
  Mailbox,
  Message,
  Quote,
  ThreadPage,
  ThreadsPatch,
} from "@/inbox/types";
import { instanceCall } from "@/test/projects/admin-fixture";
import { request } from "@/test/projects/fixture";
import { PRIMARY } from "@/test/projects/lifecycle-fixture";

let f: Wired;
let team: Mailbox;
let shop: Mailbox;
beforeAll(async () => {
  f = await wired();
  [team, shop] = await Promise.all([
    f.mailbox("main", TEAM, { aliases: [{ address: "a+b@example.com", display_name: "Plus" }] }),
    f.mailbox("other", SHOP),
  ]);
});
afterAll(async () => {
  const { failures } = f;
  await f.close();
  expect(failures).toEqual([]);
});

/** A message with two files, one inline image and a draft of the other project. */
async function theirs() {
  const boundary = "b1";
  const raw = [
    "From: Ben <ben@example.net>",
    `To: ${SHOP}`,
    "Subject: Files",
    `Message-ID: <${crypto.randomUUID()}@example.net>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/related; boundary=${boundary}`,
    "",
    `--${boundary}`,
    "Content-Type: text/html",
    "",
    '<p>Look</p><img src="cid:pic@example.net"><img src="https://tracker.example/p.gif">',
    `--${boundary}`,
    "Content-Type: image/png",
    "Content-ID: <pic@example.net>",
    "Content-Transfer-Encoding: base64",
    "",
    "iVBORw0KGgo=",
    `--${boundary}`,
    "Content-Type: image/svg+xml",
    "Content-Disposition: attachment; filename=logo.svg",
    "",
    "<svg/>",
    `--${boundary}--`,
    "",
  ].join("\r\n");
  const { message, thread } = await f.deliver("other", shop.uuid, raw);
  const draft = (await f.draft("other", shop)).data;
  const file = await f.upload("other", draft.uuid, "a.txt", "text/plain", Buffer.from("A"));
  const [attachment] = must((await f.thread("other", thread)).messages[0], "message").attachments;
  return {
    message,
    thread,
    draft,
    file: file.data.uuid,
    attachment: must(attachment, "attachment").uuid,
  };
}
type Theirs = Awaited<ReturnType<typeof theirs>>;

/** Every route with a call that would work in the project that owns the rows. */
const routes = (t: Theirs): Array<[string, string, string, unknown?]> => [
  ["inbox:get", "GET", "/mailboxes"],
  ["inbox:manage", "PUT", `/mailboxes/${shop.uuid}`, { display_name: "Shop" }],
  ["inbox:get", "GET", "/threads"],
  ["inbox:get", "GET", `/threads/${t.thread}`],
  ["inbox:send", "PATCH", "/threads", { uuids: [t.thread], starred: true }],
  ["inbox:get", "GET", `/messages/${t.message}/document`],
  ["inbox:get", "GET", `/messages/${t.message}/quote`],
  ["inbox:get", "GET", `/messages/${t.message}/raw`],
  ["inbox:get", "GET", `/attachments/${t.attachment}`],
  ["inbox:get", "GET", "/contacts?q=ben"],
  ["inbox:get", "GET", `/drafts/${t.draft.uuid}`],
  ["inbox:send", "PUT", `/drafts/${t.draft.uuid}`, t.draft],
  ["inbox:send", "DELETE", `/drafts/${t.draft.uuid}/attachments/${t.file}`],
  [
    "inbox:send",
    "POST",
    `/drafts/${t.draft.uuid}/send`,
    { revision: t.draft.revision + 1, attachments: [] },
  ],
  ["inbox:send", "POST", "/drafts", { ...t.draft, uuid: undefined }],
  ["inbox:manage", "DELETE", "/threads", { uuids: [t.thread] }],
  ["inbox:manage", "DELETE", `/mailboxes/${shop.uuid}?delete_mail=true`],
];
/** What a call answers when it is let through: resend needs a failed message, a delete the trash. */
const let_through = (status: number) => status < 400 || status === 409;

test("every route asks for its own permission on the project's mount", async () => {
  const t = await theirs();
  const all = ["inbox:get", "inbox:send", "inbox:manage"];
  const users = new Map(
    await Promise.all(
      all.map(
        async (missing) =>
          [
            missing,
            await f.apiUser(
              "other",
              all.filter((item) => item !== missing),
            ),
          ] as const,
      ),
    ),
  );
  const extra: Array<[string, string, string, unknown?]> = [
    ["inbox:send", "POST", `/messages/${t.message}/resend`],
    ["inbox:send", "PUT", `/drafts/${t.draft.uuid}/attachments/${crypto.randomUUID()}`],
    ["inbox:send", "DELETE", `/drafts/${crypto.randomUUID()}`, { revision: 1, attachments: [] }],
    ["inbox:manage", "POST", "/mailboxes", { address: "x@example.org" }],
  ];
  for (const [permission, method, path, body] of [...extra, ...routes(t)]) {
    const refused = await f.project(
      "other",
      method,
      `/api/inbox${path}`,
      body,
      users.get(permission),
    );
    expect({ method, path, status: refused.status }).toEqual({ method, path, status: 403 });
    const anonymous = await request(f.port, OTHER, `/api/inbox${path}`, { method });
    expect({ method, path, status: anonymous.status }).toEqual({ method, path, status: 403 });
  }
  // The two permissions a route does not ask for never stand in for the one it does, and that one
  // is enough.
  for (const [permission, method, path, body] of routes(t).slice(0, -1)) {
    const only = await f.apiUser("other", [permission]);
    const answer = await f.project("other", method, `/api/inbox${path}`, body, only);
    expect({ method, path, ok: let_through(answer.status), text: answer.status }).toMatchObject({
      method,
      path,
      ok: true,
    });
  }
});

test("a project never reaches another one's rows, on either mount", async () => {
  const t = await theirs();
  for (const [, method, path, body] of routes(t)) {
    const named = [shop.uuid, t.thread, t.message, t.attachment, t.draft.uuid].some((id) =>
      path.includes(id),
    );
    for (const answer of [
      await f.app("main", method, path, body),
      await f.project("main", method, `/api/inbox${path}`, body),
    ]) {
      expect(answer.text).not.toContain("ben@example.net");
      if (named) {
        expect({ method, path, status: answer.status }).toEqual({ method, path, status: 404 });
      } else if (path === "/threads" && method !== "GET") {
        expect(answer.data).toEqual({ changed: 0 });
      }
    }
  }
  expect((await f.app("other", "GET", `/drafts/${t.draft.uuid}`)).data).toMatchObject({
    revision: t.draft.revision,
  });
  // Rows of another project cannot be answered, forwarded or written from either.
  for (const more of [
    { reply_to_message: t.message },
    { forward_message: t.message },
    { mailbox: shop.uuid },
  ]) {
    expect((await f.draft("main", team, more)).status).toBe(404);
  }
  expect((await f.threads("other")).find((item) => item.uuid === t.thread)?.is_starred).toBe(false);
});

test("the instance's mount takes its session with the CSRF token, and nothing else", async () => {
  const path = "/api/instance/inbox/projects/main/threads";
  const patch = { uuids: [crypto.randomUUID()], read: true };
  const user = await f.superUser("main");
  const init = { headers: { authorization: user } };
  expect((await request(f.port, PRIMARY, path, init)).status).toBe(401);
  expect((await request(f.port, PRIMARY, path)).status).toBe(401);
  expect((await f.call("GET", path)).status).toBe(200);
  expect((await f.call("PATCH", path, patch)).status).toBe(200);
  const forged = { cookie: f.operator.cookie, csrf: "0".repeat(f.operator.csrf.length) };
  expect((await instanceCall(f.port, PRIMARY, forged, "PATCH", path, patch)).status).toBe(403);
  // On a project's own host the path is that project's, which has no such route.
  expect((await instanceCall(f.port, OTHER, f.operator, "GET", path)).status).toBe(404);
  const missing = await f.call("GET", "/api/instance/inbox/projects/main/nothing");
  expect([missing.status, missing.headers.get("content-type")]).toEqual([404, "application/json"]);
  expect((await f.call("GET", "/api/instance/inbox/projects/nobody/threads")).status).toBe(404);
});

test("only the instance decides which addresses receive mail, one project each", async () => {
  const manager = await f.apiUser("main", ["inbox:manage"]);
  const own = (method: string, path: string, body: unknown) =>
    f.project("main", method, `/api/inbox${path}`, body, manager);
  expect((await own("POST", "/mailboxes", { address: "new@example.com" })).status).toBe(403);
  for (const body of [{ aliases: [] }, { catch_all_domain: "example.com" }]) {
    expect((await own("PUT", `/mailboxes/${team.uuid}`, body)).status).toBe(403);
  }
  // Which addresses another project holds is not for this one to learn.
  const guesses = await Promise.all(
    [SHOP, "free@example.org", TEAM].map((address) =>
      own("PUT", `/mailboxes/${team.uuid}`, { address, display_name: "x" }),
    ),
  );
  expect(new Set(guesses.map((answer) => `${answer.status} ${answer.message}`)).size).toBe(1);
  expect(guesses[0]?.status).toBe(403);
  const named = await own("PUT", `/mailboxes/${team.uuid}`, {
    display_name: "Team A",
    signature_html: '<p onclick="x()">Hi</p><img src="https://t.example/a.png"><script>1</script>',
  });
  expect(named.data).toMatchObject({ display_name: "Team A", signature_html: "<p>Hi</p>" });
  expect(named.data.aliases).toHaveLength(1);

  for (const [method, path, body] of [
    ["POST", "/mailboxes", { address: SHOP.toUpperCase() }],
    ["PUT", `/mailboxes/${team.uuid}`, { aliases: [{ address: SHOP, display_name: "" }] }],
    ["POST", "/mailboxes", { address: "a+b@example.com" }],
  ] as const) {
    expect((await f.app("main", method, path, body)).status).toBe(409);
  }
  for (const address of ["", "nobody", "a b@example.com", "a@", "<a@example.com>"]) {
    expect((await f.app("main", "POST", "/mailboxes", { address })).status).toBe(400);
  }
  for (const address of ['"help desk"@example.com', '"help"@example.com']) {
    for (const [method, path, body] of [
      ["POST", "/mailboxes", { address }],
      ["PUT", `/mailboxes/${team.uuid}`, { address }],
      ["PUT", `/mailboxes/${team.uuid}`, { aliases: [{ address, display_name: "" }] }],
    ] as const) {
      const answer = await f.app("main", method, path, body);
      expect(answer.status).toBe(400);
      expect(answer.message).toContain("quotation marks");
    }
  }
  // Two projects ask at once: one gets it, and one alone.
  for (const body of [
    (n: number) => ({ address: `race${n}@example.com` }),
    (n: number) => ({
      address: `own-${crypto.randomUUID()}@example.com`,
      catch_all_domain: `race${n}.example`,
    }),
  ]) {
    for (let n = 0; n < 5; n++) {
      const answers = await Promise.all(
        (["main", "other"] as const).map((slug) => f.app(slug, "POST", "/mailboxes", body(n))),
      );
      expect(answers.map((answer) => answer.status).sort((a, b) => a - b)).toEqual([200, 409]);
    }
  }
});

test("a message that carries a virus gives out neither files nor source", async () => {
  const raw = [
    "From: Eve <eve@example.net>",
    `To: ${TEAM}`,
    "Subject: Invoice",
    "Message-ID: <virus@example.net>",
    "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=b",
    "",
    "--b",
    "Content-Type: text/html",
    "",
    '<p>Pay</p><img src="cid:x@example.net">',
    "--b",
    "Content-Type: image/png",
    "Content-ID: <x@example.net>",
    "",
    "PNG",
    "--b--",
    "",
  ].join("\r\n");
  const { message, thread } = await f.deliver("main", team.uuid, raw, {
    verdicts: { virus: "FAIL" },
  });
  const [stored] = (await f.thread("main", thread)).messages;
  expect(stored).toMatchObject({ has_virus: true, attachments: [{ content_type: "image/png" }] });
  const file = must(stored?.attachments[0], "file").uuid;
  for (const path of [`/attachments/${file}`, `/messages/${message}/raw`]) {
    for (const answer of [
      await f.app("main", "GET", path),
      await f.project("main", "GET", `/api/inbox${path}`),
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.text).not.toContain("PNG");
    }
  }
  expect((await f.draft("main", team, { forward_message: message })).status).toBe(403);
  // The words can still be read, without the image, and quoted in an answer.
  const page = await f.app("main", "GET", `/messages/${message}/document`);
  expect(page.status).toBe(200);
  expect(page.text).toContain("<p>Pay</p>");
  expect(page.text).not.toContain("data:image");
  expect((await f.draft("main", team, { reply_to_message: message })).status).toBe(200);
});

test("someone who loses access while their request arrives changes nothing", async () => {
  const user = await f.apiUser("main", ["inbox:get", "inbox:send"]);
  const { thread } = await f.deliver("main", team.uuid, mail({ id: "slow@example.net" }));
  const body = JSON.stringify({ uuids: [thread], starred: true });
  const rest = Promise.withResolvers<void>();
  const pending = request(f.port, PRIMARY, "/api/inbox/threads", {
    method: "PATCH",
    headers: { authorization: user, "content-type": "application/json" },
    body: new ReadableStream({
      async start(controller) {
        controller.enqueue(Buffer.from(body.slice(0, 5)));
        await rest.promise;
        controller.enqueue(Buffer.from(body.slice(5)));
        controller.close();
      },
    }),
  });
  const users = await f.project<Array<{ id: number; username: string }>>(
    "main",
    "GET",
    "/api/users",
  );
  const name = atob(user.slice(6)).split(":")[0];
  const { id } = must(
    users.data.find((item) => item.username === name),
    "user",
  );
  expect((await f.project("main", "DELETE", `/api/users/${id}`)).status).toBe(200);
  rest.resolve();
  expect((await pending).status).toBe(403);
  expect((await f.thread("main", thread)).is_starred).toBe(false);
});

test("a draft is deleted only as its user saw it", async () => {
  const { data: draft } = await f.draft("main", team);
  const remove = (seen: unknown) => f.app("main", "DELETE", `/drafts/${draft.uuid}`, seen);
  const kept = async () => (await f.app<Draft>("main", "GET", `/drafts/${draft.uuid}`)).data;
  expect((await remove(undefined)).status).toBe(400);
  const text = await f.app<Draft>("main", "PUT", `/drafts/${draft.uuid}`, {
    ...draft,
    subject: "B",
  });
  expect((await remove(seenOf(draft))).status).toBe(409);
  const attach = async (name: string) =>
    (await f.upload("main", draft.uuid, name, "text/plain", Buffer.from(name))).data.uuid;
  const first = await attach("a.txt");
  await attach("b.txt");
  expect((await remove(seenOf(text.data))).status).toBe(409);
  const both = seenOf(await kept());
  await f.app("main", "DELETE", `/drafts/${draft.uuid}/attachments/${first}`);
  expect((await remove(both)).status).toBe(409);
  expect((await kept()).attachments.map((file) => file.filename)).toEqual(["b.txt"]);
  await attach("c.txt");
  const last = seenOf(await kept());
  expect((await remove({ ...last, attachments: last.attachments.toReversed() })).status).toBe(204);
  expect((await remove(last)).status).toBe(404);
});

test("markup without an end tag does not make a message unreadable", async () => {
  for (const html of ['<p>Hi</p><br class="gmail_quote">', "<p>Hi</p><svg><title/></svg>"]) {
    const { message } = await f.deliver("other", shop.uuid, mail({ html, to: SHOP }));
    const shown = await f.app("other", "GET", `/messages/${message}/document`);
    expect([shown.status, shown.text.includes("<p>Hi</p>")]).toEqual([200, true]);
    const quote = await f.app<Quote>("other", "GET", `/messages/${message}/quote`);
    expect(quote.data.html).toContain("<p>Hi</p>");
    const draft = await f.draft("other", shop, { html });
    expect([draft.status, draft.data.html.includes("<p>Hi</p>")]).toEqual([200, true]);
  }
});

test("drafts, quotes and what an attachment downloads as", async () => {
  const t = await theirs();
  const draft = await f.draft("other", shop, {
    forward_message: t.message,
    html: '<p style="x">Hi</p><img src="https://t.example/x.gif"><a href="javascript:1">a</a><div data-signature="">S</div>',
  });
  expect(draft.data.html).toBe('<p>Hi</p><a>a</a><div data-signature="">S</div>');
  expect(draft.data.attachments).toMatchObject([{ filename: "logo.svg" }]);
  expect(draft.data.attachments[0]?.uuid).not.toBe(t.attachment);
  const quote = await f.app<Quote>("other", "GET", `/messages/${t.message}/quote`);
  expect(quote.data).toEqual({ html: "<p>Look</p>\r\n".trimEnd() });
  const svg = await f.app("other", "GET", `/attachments/${t.attachment}`);
  expect(svg.headers.get("content-type")).toBe("application/octet-stream");
  expect(svg.headers.get("content-disposition")).toStartWith("attachment");
  expect(svg.headers.get("cache-control")).toBe("no-store");
  expect(svg.headers.get("content-security-policy")).toBe("sandbox");
  // A browser shows how much is left of a file that takes several reads.
  const size = 3_000_000;
  const large = await f.upload(
    "other",
    t.draft.uuid,
    "a.bin",
    "text/plain",
    Buffer.alloc(size, 97),
  );
  const whole = await f.app("other", "GET", `/attachments/${large.data.uuid}`);
  expect(whole.text).toHaveLength(size);
  expect(whole.headers.get("content-length")).toBe(String(size));
  expect(whole.headers.get("transfer-encoding")).toBeNull();
  const text = await f.deliver("other", shop.uuid, mail({ text: "1 < 2\r\n<b>x</b>", to: SHOP }));
  const plain = await f.app<Quote>("other", "GET", `/messages/${text.message}/quote`);
  expect(plain.data.html).toBe("<p>1 &lt; 2<br>&lt;b&gt;x&lt;/b&gt;</p>");
  expect(
    (await f.app("other", "DELETE", `/drafts/${draft.data.uuid}`, seenOf(draft.data))).status,
  ).toBe(204);
  expect((await f.app("other", "GET", `/drafts/${draft.data.uuid}`)).status).toBe(404);
});

test("threads are listed, changed and deleted; mailboxes with mail need a clear word", async () => {
  const box = await f.mailbox("main", "folders@example.com");
  const sent = await Promise.all(
    [1, 2, 3].map((n) =>
      f.deliver("main", box.uuid, mail({ id: `t${n}@example.net`, subject: `Topic ${n}` })),
    ),
  );
  const query = `/threads?mailbox=${box.uuid}&limit=2`;
  const page = (await f.app<ThreadPage>("main", "GET", query)).data;
  expect(page.threads).toHaveLength(2);
  const rest = await f.app<ThreadPage>("main", "GET", `${query}&before=${page.next}`);
  expect(rest.data).toMatchObject({ next: null });
  expect(rest.data.threads).toHaveLength(1);
  const found = await f.threads("main", `?mailbox=${box.uuid}&q=subject:"topic 2"`);
  expect(found.map((item) => item.subject)).toEqual(["Topic 2"]);
  const uuids = sent.map((item) => item.thread);
  const patch = (body: Omit<ThreadsPatch, "uuids">) =>
    f.app("main", "PATCH", "/threads", { uuids, ...body });
  expect((await f.app("main", "DELETE", "/threads", { uuids })).status).toBe(409);
  expect((await patch({ folder: "trash", read: true })).data).toEqual({ changed: 3 });
  expect(await f.threads("main", `?mailbox=${box.uuid}&view=trash`)).toHaveLength(3);
  expect((await f.app("main", "DELETE", "/threads", { uuids: uuids.slice(1) })).data).toEqual({
    changed: 2,
  });
  const contacts = await f.app<Array<Address>>(
    "main",
    "GET",
    `/contacts?q=ANA&mailbox=${box.uuid}&limit=1`,
  );
  expect(contacts.data).toEqual([{ name: "Ana", address: "ana@example.net" }]);
  expect((await f.app("main", "DELETE", `/mailboxes/${box.uuid}`)).status).toBe(409);
  const gone = await f.app("main", "DELETE", `/mailboxes/${box.uuid}?delete_mail=true`);
  expect([gone.status, gone.text]).toEqual([204, ""]);
  expect((await f.app("main", "GET", `/threads/${uuids[0]}`)).status).toBe(404);
  const seen = { uuid: uuids[0], status: "received", refused: 0 };
  for (const body of [
    { uuids: "x" },
    { uuids: [], read: true },
    { uuids, folder: "sent" },
    [1],
    { uuids, seen: [seen] },
    { uuids, read: false, seen: [seen] },
    { uuids, read: true, seen: "x" },
    { uuids, read: true, seen: [uuids[0]] },
    { uuids, read: true, seen: [{ ...seen, status: "read" }] },
    { uuids, read: true, seen: [{ ...seen, refused: -1 }] },
    { uuids, read: true, seen: [{ ...seen, refused: "0" }] },
  ]) {
    expect((await f.app("main", "PATCH", "/threads", body)).status).toBe(400);
  }
  for (const bad of ["view=all", "limit=0", "limit=101", "limit=x", "before=x"]) {
    expect((await f.app("main", "GET", `/threads?${bad}`)).status).toBe(400);
  }
});

test("identity filters use delivery and From within one mailbox, before paging conversations", async () => {
  const sales = "sales@example.org";
  const tagged = "sales+vip@example.org";
  const box = await f.mailbox("main", "shared@example.com", {
    aliases: [sales, tagged, "sales@eu.example.org"].map((address) => ({
      address,
      display_name: "",
    })),
    catch_all_domain: "example.com",
  });
  const receive = (id: string, deliveredTo: string, parent?: string) =>
    f.deliver(
      "main",
      box.uuid,
      mail({
        id: id + "@example.net",
        to: box.address,
        subject: id,
        headers: parent ? [`In-Reply-To: <${parent}@example.net>`] : [],
      }),
      { deliveredTo },
    );
  const first = await receive("First", "Sales+ticket@example.org");
  await receive("Second", tagged, "First");
  await receive("Third", sales, "First");
  const second = await receive("Fourth", tagged);
  await receive("Elsewhere", "sales@eu.example.org");
  await receive("Catchall", "unknown@example.com");
  const path = (identity: string, extra = "") =>
    `?mailbox=${box.uuid}&identity=${encodeURIComponent(identity)}${extra}`;
  const ids = async (identity: string, extra = "") =>
    (await f.threads("main", path(identity, extra))).map((thread) => thread.uuid);
  expect(await ids(sales)).toEqual([first.thread]);
  expect(await ids(tagged)).toEqual([second.thread, first.thread]);
  expect(await ids("@EXAMPLE.ORG")).toEqual([second.thread, first.thread]);
  expect(await ids(box.address)).toEqual([]);
  expect(await ids("@example.com")).toHaveLength(1);
  expect(await ids(sales, "&q=subject:first")).toEqual([first.thread]);
  expect(await ids(sales, "&q=subject:fourth")).toEqual([]);
  const url = "/api/inbox/threads" + path("@example.org", "&limit=1");
  const page = (await f.project<ThreadPage>("main", "GET", url)).data;
  expect(page.threads.map((thread) => thread.uuid)).toEqual([second.thread]);
  const rest = await f.project<ThreadPage>("main", "GET", url + "&before=" + page.next);
  expect(rest.data.threads.map((thread) => thread.uuid)).toEqual([first.thread]);
  expect(rest.data.next).toBeNull();
  expect((await f.project<ThreadPage>("other", "GET", url)).data.threads).toEqual([]);
  expect(await f.threads("main", `?mailbox=${team.uuid}&identity=@example.org`)).toEqual([]);
  for (const invalid of ["identity=@example.org", `mailbox=${box.uuid}&identity=example.org`]) {
    expect((await f.app("main", "GET", "/threads?" + invalid)).status).toBe(400);
  }

  const reply = (await f.draft("main", box, { from: box.address, reply_to_message: first.message }))
    .data;
  expect(await ids(box.address)).toEqual([]);
  expect(await ids(sales, "&view=drafts")).toEqual([]);
  expect(await ids("@example.com", "&view=drafts")).toEqual([first.thread]);
  expect((await f.send("main", reply.uuid)).data.status).toBe("sent");
  expect(await ids(box.address, "&view=sent")).toEqual([first.thread]);
  expect(await ids(sales, "&view=sent")).toEqual([]);
  expect(await ids("@example.org", "&view=sent")).toEqual([]);
  expect(await ids(box.address)).toEqual([first.thread]);
  expect(await ids(sales)).toEqual([first.thread]);
});

test("a plus alias answers under its own address", async () => {
  const { message, thread } = await f.deliver(
    "main",
    team.uuid,
    mail({ id: "plus@example.net", to: "a+b@example.com" }),
    { deliveredTo: "a+b@example.com" },
  );
  const draft = await f.draft("main", team, { from: "a+b@example.com", reply_to_message: message });
  const sent = await f.send("main", draft.data.uuid);
  expect(sent.data).toMatchObject({
    status: "sent",
    from: { name: "Plus", address: "a+b@example.com" },
    thread_uuid: thread,
  });
  const drafts: Array<Draft | Message> = (await f.thread("main", thread)).messages.slice();
  expect(drafts).toHaveLength(2);
});
