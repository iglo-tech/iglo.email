// Inbox Phase 1 end to end on the compiled executable, in real time and with production checks: the
// SNS signature, the S3 client, the push encryption and the IMAP client are the shipped ones, and
// only the network they reach is a stand-in (test/inbox/internet.ts). It runs where nothing but
// loopback exists (test/loopback-only.ts): a client that ignored the proxy reaches nobody. The sink is not an SES host, so
// answers name the Message-ID we sent; SES's replacement ids are covered in send.test.ts.
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { expect, test } from "bun:test";
import { join } from "node:path";
import PostalMime from "postal-mime";
import { createRealClock } from "@/clock";
import type { Draft, Mailbox, Message, Thread, ThreadPage } from "@/inbox/types";
import { must } from "@/invariant";
import { CERT, envelope, good, TOPIC } from "@/test/bounces/ses-fixture";
import { imapServer } from "@/test/inbox/imap-server";
import { startInternet } from "@/test/inbox/internet";
import { mail } from "@/test/inbox/mail";
import { inLoopbackOnly } from "@/test/loopback-only";
import { bucket, fakeS3, inbound, prefix, secret } from "@/test/intake/fixture";
import { instanceCall, instanceLogin } from "@/test/projects/admin-fixture";
import {
  adminCredentials,
  prepareExecutable,
  request,
  startInstance,
} from "@/test/projects/fixture";
import { device, PUBLIC_ADDRESS, pushService, vapid } from "@/test/push/fixture";
import { asBody, readJson } from "@/test/read-body";
import { instanceClient } from "@/test/settings/instance-client";
import { startSink } from "@/test/tx/sink";
import { untilState } from "@/test/wait";

const host = "127.0.0.1";
const shopAddress = "shop@example.org";
const teamAddress = "team@example.com";
const supportAddress = "support@example.org";
const vipAddress = "support+vip@example.org";
const archiveAddress = "archive@example.org";
const password = "fixture-secret";
const inbox = (slug: string, path: string) => `/api/instance/inbox/projects/${slug}${path}`;
const token = "acceptance0acceptance0acceptance0acceptance0abcd";

type Cleanup = () => unknown;

/** Each part adds its cleanup as soon as it runs, so a setup that fails halfway leaves nothing. */
async function open(cleanups: Array<Cleanup>) {
  const clock = createRealClock();
  const { directory, executable, cleanup } = await prepareExecutable();
  cleanups.push(cleanup);
  const s3 = await fakeS3(clock);
  cleanups.push(s3.close);
  const push = pushService();
  cleanups.push(push.close);
  const sink = await startSink({ clock });
  cleanups.push(sink.close);
  /** Each original S3 was told to delete, with the subjects the inbox held at that moment. */
  const deletions: Array<{ key: string; stored: Array<string>; answered: boolean }> = [];
  let stored: (() => Promise<Array<string>>) | undefined;
  const { hostname, pathname } = new URL(CERT);
  const internet = await startInternet(directory, {
    [hostname]: (incoming) =>
      new URL(incoming.url).pathname === pathname
        ? new Response(good.pem)
        : new Response(null, { status: 404 }),
    "s3.eu-west-1.amazonaws.com": async (incoming) => {
      const url = new URL(incoming.url);
      const deletion = {
        key: url.pathname.split("/").at(-1) ?? "",
        stored: incoming.method === "DELETE" ? ((await stored?.()) ?? []) : [],
        answered: false,
      };
      if (incoming.method === "DELETE") {
        deletions.push(deletion);
      }
      const answer = await fetch(s3.endpoint + url.pathname + url.search, {
        method: incoming.method,
        headers: ["authorization", "range"].flatMap((name): Array<[string, string]> => {
          const value = incoming.headers.get(name);
          return value === null ? [] : [[name, value]];
        }),
      });
      deletion.answered = true;
      return answer;
    },
    [PUBLIC_ADDRESS]: async (incoming) =>
      must(push.transport.fetch, "push fetch")(new URL(incoming.url), {
        method: incoming.method,
        headers: incoming.headers,
        body: await incoming.arrayBuffer(),
      }),
  });
  cleanups.push(internet.close);
  const admin = await adminCredentials();
  registerLegacyPrimary(join(directory, "data"));
  const live = await startInstance(executable, join(directory, "data"), admin, {
    ...internet.environment,
    IGLO_EMAIL_API_USER: "importer",
    IGLO_EMAIL_API_TOKEN: token,
  });
  cleanups.push(live.stop);
  const origin = `http://${host}:${live.port}`;
  const settings = await instanceClient(origin, admin);
  const session = must((await instanceLogin(live.port, host, admin)).session, "session");
  async function call<T>(method: string, path: string, body?: unknown) {
    const response = await instanceCall(live.port, host, session, method, path, body);
    expect(response.status, `${method} ${path}`).toBe(200);
    return (await readJson<{ data: T }>(response)).data;
  }
  return {
    clock,
    directory,
    s3,
    deletions,
    observeStored(read: () => Promise<Array<string>>) {
      stored = read;
    },
    push,
    sink,
    settings,
    session,
    port: live.port,
    refused: internet.refused,
    call,
    /** SES stores a message in S3 and SNS announces it; answers the webhook's status. */
    async receive(id: string, recipient: string, raw: string, forged = false) {
      s3.put(id, raw);
      const now = clock.now().toISOString();
      const pass = { status: "PASS" };
      const body = envelope(
        { clock },
        {
          Message: JSON.stringify({
            notificationType: "Received",
            mail: {
              timestamp: now,
              messageId: id,
              source: "ana@example.net",
              destination: [recipient],
            },
            receipt: {
              timestamp: now,
              recipients: [recipient],
              spamVerdict: pass,
              virusVerdict: pass,
              spfVerdict: pass,
              dkimVerdict: pass,
              dmarcVerdict: pass,
              action: {
                type: "S3",
                topicArn: TOPIC,
                bucketName: bucket,
                objectKey: prefix + id,
              },
            },
          }),
        },
      );
      const response = await request(live.port, host, inbound, {
        method: "POST",
        headers: { "x-amz-sns-message-type": "Notification" },
        body: JSON.stringify(forged ? { ...body, Signature: "bad" } : body),
      });
      return response.status;
    },
    async importMail(port: number, mailbox: string) {
      const child = Bun.spawn(
        [
          executable,
          "inbox",
          "import-imap",
          "--url",
          origin,
          "--mailbox",
          mailbox,
          "--host",
          host,
          "--port",
          String(port),
          "--user",
          "test",
        ],
        {
          env: { IGLO_API_TOKEN: `importer:${token}`, IMAP_PASSWORD: password },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [output, errors] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(await child.exited, output + errors).toBe(0);
      return output;
    },
    stop: live.stop,
  };
}

test("the compiled inbox receives, notifies, answers with a file, threads the reply and imports", async () => {
  if (!(await inLoopbackOnly(import.meta.path))) {
    return;
  }
  const cleanups: Array<Cleanup> = [];
  try {
    const f = await open(cleanups);
    await f.call("POST", "/api/instance/projects", {
      name: "Shop",
      slug: "shop",
      hostname: "shop.example.org",
    });
    await f.settings.useSink(f.sink.port);
    await f.settings.update((current) => ({
      ...current,
      "inbox.enabled": true,
      "inbox.ses_topic_arns": [TOPIC],
      "inbox.s3_bucket": bucket,
      "inbox.s3_prefix": prefix,
      "inbox.s3_region": "eu-west-1",
      "inbox.s3_access_key": "AKIASYNTHETIC0000000",
      "inbox.s3_secret_key": secret,
    }));
    // The exact tag can be registered in another project before the base address.
    const shop = await f.call<Mailbox>("POST", inbox("shop", "/mailboxes"), {
      address: shopAddress,
      display_name: "Shop",
      aliases: [{ address: vipAddress, display_name: "VIP" }],
    });
    // One before and one after `team` in the list, so that an import into another one shows.
    await f.call("POST", inbox("main", "/mailboxes"), { address: archiveAddress });
    const team = await f.call<Mailbox>("POST", inbox("main", "/mailboxes"), {
      address: teamAddress,
      aliases: [{ address: supportAddress, display_name: "Support" }],
    });
    await f.call("POST", inbox("main", "/mailboxes"), { address: "zoo@example.org" });
    const threads = async (slug: string) =>
      (await f.call<ThreadPage>("GET", inbox(slug, "/threads?view=inbox"))).threads;
    const read = (uuid: string, slug = "shop") =>
      f.call<Thread>("GET", inbox(slug, `/threads/${uuid}`));
    /** The page the inbox shows for a message. */
    const shown = async (slug: string, message: string) => {
      const path = inbox(slug, `/messages/${message}/document`);
      const page = await request(f.port, host, path, { headers: { cookie: f.session.cookie } });
      expect(page.status, path).toBe(200);
      return page.text();
    };
    f.observeStored(async () => {
      const found = await Promise.all((await threads("shop")).map((thread) => read(thread.uuid)));
      return found.flatMap(({ messages }) => messages.map((message) => message.subject));
    });
    /**
     * Waits until intake is done with everything announced so far, to its last write. It takes one
     * message at a time, oldest first, so one that is announced now appears only after that.
     */
    const settled = async (subject: string) => {
      const later = mail({ id: `${subject}@example.net`, to: archiveAddress, subject });
      expect(await f.receive(subject, archiveAddress, later)).toBe(200);
      const found = async () =>
        (await threads("main")).find((thread) => thread.subject === subject)?.uuid;
      await untilState(async () => (await found()) !== undefined, {
        label: `Intake done before "${subject}"`,
        progress: () => f.s3.calls.join(),
        stallMs: 30_000,
      });
      // A delete that S3 leaves unanswered is given up and tried again later, after other messages.
      const unanswered = f.deletions.filter(({ key, answered }) => key !== subject && !answered);
      expect(unanswered.map(({ key }) => key)).toEqual([]);
      const { messages } = await read(must(await found(), subject), "main");
      return must(messages[0], subject).uuid;
    };
    const phone = device("phone", PUBLIC_ADDRESS);
    await f.call("POST", "/api/instance/push/subscriptions", phone.subscription);

    const question = mail({
      id: "question@example.net",
      to: shopAddress,
      subject: "Opening hours",
      text: "When do you open on Sunday?",
    });
    expect(await f.receive("forged", shopAddress, question, true)).toBeGreaterThanOrEqual(400);
    expect(await f.receive("question", shopAddress, question)).toBe(200);
    const pushes = (count: number) =>
      untilState(() => f.push.at("phone").length >= count, {
        label: `Push ${count}`,
        progress: () => [...f.s3.calls, f.push.received.length].join(),
        stallMs: 30_000,
      });
    await pushes(1);
    expect(await threads("main")).toEqual([]);
    const inShop = await threads("shop");
    expect(inShop).toMatchObject([{ subject: "Opening hours", unread_count: 1, message_count: 1 }]);
    const { uuid } = must(inShop[0], "thread");
    const [received] = (await read(uuid)).messages;
    expect(received).toMatchObject({ direction: "inbound", sender: { level: "verified" } });
    expect(await shown("shop", must(received, "message").uuid)).toContain(
      "When do you open on Sunday?",
    );

    const first = must(f.push.at("phone")[0], "push");
    expect(phone.payload(first)).toMatchObject({
      title: "Ana",
      body: expect.stringContaining("Opening hours"),
      url: `/_/inbox/shop/t/${uuid}`,
      tag: must(received, "message").uuid,
      badge: 1,
    });
    expect(vapid(first).claims.aud).toBe(`https://${PUBLIC_ADDRESS}`);
    expect(first.body.includes("Opening hours")).toBe(false);

    const draft = await f.call<Draft>("POST", inbox("shop", "/drafts"), {
      mailbox: shop.uuid,
      from: shopAddress,
      to: [{ name: "Ana", address: "ana@example.net" }],
      cc: [],
      bcc: [],
      subject: "Re: Opening hours",
      html: "<p>See the <b>file</b>.</p>",
      reply_to_message: must(received, "message").uuid,
    });
    const file = new Uint8Array(100_000).map((_, index) => index % 251);
    const attachment = crypto.randomUUID();
    const form = new FormData();
    form.append(
      "file",
      new File([file], "godziny żółte.bin", { type: "application/octet-stream" }),
    );
    const uploaded = await request(
      f.port,
      host,
      inbox("shop", `/drafts/${draft.uuid}/attachments/${attachment}`),
      {
        method: "PUT",
        headers: { cookie: f.session.cookie, "x-csrf-token": f.session.csrf },
        body: form,
      },
    );
    expect(uploaded.status, await uploaded.text()).toBe(200);
    const send = () =>
      f.call<Message>("POST", inbox("shop", `/drafts/${draft.uuid}/send`), {
        revision: draft.revision,
        attachments: [attachment],
      });
    expect(await send()).toMatchObject({ status: "sent", thread_uuid: uuid, refused: [] });
    expect((await send()).status).toBe("sent");
    expect(f.sink.messages).toHaveLength(1);
    const out = must(f.sink.messages[0], "sent message");
    expect(out.to).toEqual(["ana@example.net"]);
    const parsed = await PostalMime.parse(out.data);
    expect(parsed.from).toMatchObject({ name: "Shop", address: shopAddress });
    expect(parsed.inReplyTo).toBe("<question@example.net>");
    expect(parsed.html).toContain("<b>file</b>");
    expect(parsed.attachments.map((item) => item.filename)).toEqual(["godziny żółte.bin"]);
    expect(Buffer.from(asBody<ArrayBuffer>(parsed.attachments[0]?.content)).equals(file)).toBe(
      true,
    );

    const reply = mail({
      id: "thanks@example.net",
      to: shopAddress,
      subject: "Thanks",
      text: "Then see you at nine.",
      headers: [`In-Reply-To: ${parsed.messageId}`],
    });
    expect(await f.receive("thanks", shopAddress, reply)).toBe(200);
    await untilState(async () => (await read(uuid)).messages.length >= 3, {
      label: "The answer in its thread",
      progress: () => f.s3.calls.join(),
      stallMs: 30_000,
    });
    const before = await settled("before-repeat");
    // SNS delivers at least once. The original is there again too, so only the repeat check stops it.
    expect(await f.receive("thanks", shopAddress, reply)).toBe(200);
    const after = await settled("after-repeat");
    expect(await threads("shop")).toHaveLength(1);
    expect((await read(uuid)).messages.map((message) => message.direction)).toEqual([
      "inbound",
      "outbound",
      "inbound",
    ]);
    const last = must((await read(uuid)).messages.at(-1), "answer");
    expect(last.subject).toBe("Thanks");
    expect(await shown("shop", last.uuid)).toContain("Then see you at nine.");
    expect((await threads("main")).map(({ subject }) => subject).sort()).toEqual([
      "after-repeat",
      "before-repeat",
    ]);

    /** The imported threads and their messages, by subject. */
    const imported = async () => {
      const { threads: found } = await f.call<ThreadPage>("GET", inbox("main", "/threads?q=Old"));
      const all = await Promise.all(
        found.map(async ({ uuid: id, subject, mailbox_uuid }) => ({
          uuid: id,
          subject,
          mailbox: mailbox_uuid,
          messages: (await read(id, "main")).messages,
        })),
      );
      return all.sort((a, b) => a.subject.localeCompare(b.subject));
    };
    const recipients = ["support+case@example.org", shopAddress, teamAddress, vipAddress];
    const imap = await imapServer(f.directory, {
      INBOX: {
        flag: "",
        count: recipients.length,
        message: (id) =>
          Buffer.from(
            mail({
              id: `old-${id}@example.net`,
              to: must(recipients[id - 1], "IMAP recipient"),
              subject: `Old ${id}`,
              text: `Letter number ${id}.`,
            }),
          ),
      },
    });
    try {
      await f.settings.put("webhooks.block_private_addresses", false);
      expect(await f.importMail(imap.port, teamAddress)).toContain("4 imported, 0 duplicates");
      const first = await imported();
      expect(first.map(({ subject }) => subject)).toEqual(["Old 1", "Old 2", "Old 3", "Old 4"]);
      expect(first.map(({ messages }) => messages.length)).toEqual([1, 1, 1, 1]);
      expect(first.map(({ mailbox }) => mailbox)).toEqual(recipients.map(() => team.uuid));
      expect(first.map(({ messages }) => messages[0]?.delivered_to)).toEqual([
        supportAddress,
        teamAddress,
        teamAddress,
        teamAddress,
      ]);
      for (const [index, { messages }] of first.entries()) {
        expect(await shown("main", must(messages[0], "imported message").uuid)).toContain(
          `Letter number ${index + 1}.`,
        );
      }
      expect(await f.importMail(imap.port, team.uuid)).toContain("0 imported, 4 duplicates");
      expect(await imported()).toEqual(first);
    } finally {
      imap.close();
    }
    expect(await threads("shop")).toHaveLength(1);
    expect((await read(uuid)).messages, "messages after the repeated notice").toHaveLength(3);

    await pushes(4);
    expect(f.s3.calls).not.toContain(`GET ${prefix}forged`);
    expect(await f.stop()).toMatchObject({
      code: 0,
      stderr: "[instance] Refused SES inbound notice. Check the SNS signature and timestamp.\n",
    });
    // Kept for 0 days, the default: each original goes once, and only when its message is stored.
    const inThread = ["Opening hours", "Re: Opening hours", "Thanks"];
    expect(f.deletions).toEqual([
      { key: "question", stored: ["Opening hours"], answered: true },
      { key: "thanks", stored: inThread, answered: true },
      { key: "before-repeat", stored: inThread, answered: true },
      { key: "after-repeat", stored: inThread, answered: true },
    ]);
    expect(["question", "forged"].map(f.s3.has)).toEqual([false, true]);
    // Stopped, so nothing can follow: one push for each received message and one mail in all.
    const announced = f.push.at("phone").map((sent) => phone.payload(sent));
    expect(announced.find(({ tag }) => tag === last.uuid)).toMatchObject({
      title: "Ana",
      body: expect.stringContaining("Thanks"),
      url: `/_/inbox/shop/t/${uuid}`,
    });
    expect(announced.map(({ tag }) => tag).sort(), "one push for each received message").toEqual(
      [must(received, "message").uuid, last.uuid, before, after].sort(),
    );
    expect(f.sink.messages).toHaveLength(1);
    expect(f.refused).toEqual([]);
  } finally {
    for (const cleanup of cleanups.reverse()) {
      await cleanup();
    }
  }
});
