// Inbox Phase 1 end to end on the compiled executable, in real time and with production checks: the
// SNS signature, the S3 client, the push encryption and the IMAP client are the shipped ones, and
// only the network they reach is a stand-in (test/inbox/internet.ts). The sink is not an SES host, so
// answers name the Message-ID we sent; SES's replacement ids are covered in send.test.ts.
import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import PostalMime from "postal-mime";
import { createRealClock } from "@/clock";
import type { Draft, Mailbox, Message, Thread, ThreadPage } from "@/inbox/types";
import { must } from "@/invariant";
import { CERT, envelope, good, TOPIC } from "@/test/bounces/ses-fixture";
import { imapServer } from "@/test/inbox/imap-server";
import { startInternet } from "@/test/inbox/internet";
import { mail } from "@/test/inbox/mail";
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

setDefaultTimeout(180_000);
const host = "127.0.0.1";
const shopAddress = "shop@example.org";
const teamAddress = "team@example.com";
const password = "fixture-secret";
const inbox = (slug: string, path: string) => `/api/instance/inbox/projects/${slug}${path}`;
const token = "acceptance0acceptance0acceptance0acceptance0abcd";

async function open() {
  const clock = createRealClock();
  const { directory, executable, cleanup } = await prepareExecutable();
  const s3 = await fakeS3(clock);
  const push = pushService();
  const sink = await startSink({ clock });
  const { hostname, pathname } = new URL(CERT);
  const internet = await startInternet(directory, {
    [hostname]: (incoming) =>
      new URL(incoming.url).pathname === pathname
        ? new Response(good.pem)
        : new Response(null, { status: 404 }),
    "s3.eu-west-1.amazonaws.com": (incoming) => {
      const url = new URL(incoming.url);
      // The listing signs in a header, reading and deleting in the URL.
      const signed =
        incoming.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ") ||
        url.searchParams.has("X-Amz-Signature");
      return signed
        ? fetch(s3.endpoint + url.pathname + url.search, {
            method: incoming.method,
            headers: incoming.headers.has("range")
              ? { range: must(incoming.headers.get("range"), "range") }
              : {},
          })
        : new Response(null, { status: 403 });
    },
    [PUBLIC_ADDRESS]: async (incoming) =>
      must(push.transport.fetch, "push fetch")(new URL(incoming.url), {
        method: incoming.method,
        headers: incoming.headers,
        body: await incoming.arrayBuffer(),
      }),
  });
  const admin = await adminCredentials();
  const live = await startInstance(executable, join(directory, "data"), admin, {
    ...internet.environment,
    IGLO_EMAIL_API_USER: "importer",
    IGLO_EMAIL_API_TOKEN: token,
  });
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
    async close() {
      await live.stop();
      await internet.close();
      await push.close();
      s3.close();
      await sink.close();
      await cleanup();
    },
  };
}

test("the compiled inbox receives, notifies, answers with a file, threads the reply and imports", async () => {
  const f = await open();
  try {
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
    const team = await f.call<Mailbox>("POST", inbox("main", "/mailboxes"), {
      address: teamAddress,
    });
    const shop = await f.call<Mailbox>("POST", inbox("shop", "/mailboxes"), {
      address: shopAddress,
      display_name: "Shop",
    });
    const threads = async (slug: string) =>
      (await f.call<ThreadPage>("GET", inbox(slug, "/threads?view=inbox"))).threads;
    const read = (uuid: string) => f.call<Thread>("GET", inbox("shop", `/threads/${uuid}`));
    const phone = device("phone", PUBLIC_ADDRESS);
    await f.call("POST", "/api/instance/push/subscriptions", phone.subscription);

    const question = mail({
      id: "question@example.net",
      to: shopAddress,
      subject: "Opening hours",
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
    const [thread] = await threads("shop");
    const { uuid } = must(thread, "thread");
    expect(thread).toMatchObject({ subject: "Opening hours", unread_count: 1, message_count: 1 });
    expect(await threads("shop")).toHaveLength(1);
    expect(await threads("main")).toEqual([]);
    const [received] = (await read(uuid)).messages;
    expect(received).toMatchObject({ direction: "inbound", sender_check: "verified" });

    const first = must(f.push.at("phone")[0], "push");
    expect(phone.payload(first)).toMatchObject({
      title: "Ana",
      url: `/inbox/shop/t/${uuid}`,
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
      headers: [`In-Reply-To: ${parsed.messageId}`],
    });
    expect(await f.receive("thanks", shopAddress, reply)).toBe(200);
    // SNS delivers at least once.
    expect(await f.receive("thanks", shopAddress, reply)).toBe(200);
    await pushes(2);
    expect(await threads("shop")).toHaveLength(1);
    expect((await read(uuid)).messages.map((message) => message.direction)).toEqual([
      "inbound",
      "outbound",
      "inbound",
    ]);
    expect(phone.payload(must(f.push.at("phone")[1], "push")).url).toBe(`/inbox/shop/t/${uuid}`);
    expect(await threads("main")).toEqual([]);

    const imap = await imapServer(f.directory, {
      INBOX: {
        flag: "",
        count: 3,
        message: (id) =>
          Buffer.from(mail({ id: `old-${id}@example.net`, to: teamAddress, subject: `Old ${id}` })),
      },
    });
    try {
      await f.settings.put("webhooks.block_private_addresses", false);
      expect(await f.importMail(imap.port, teamAddress)).toContain("3 imported, 0 duplicates");
      expect(await f.importMail(imap.port, team.uuid)).toContain("0 imported, 3 duplicates");
    } finally {
      imap.close();
    }
    const imported = await f.call<ThreadPage>("GET", inbox("main", "/threads?q=Old"));
    expect(imported.threads.map((item) => item.subject).sort()).toEqual([
      "Old 1",
      "Old 2",
      "Old 3",
    ]);
    expect(await threads("shop")).toHaveLength(1);
    expect(f.push.at("phone")).toHaveLength(2);
    expect(f.sink.messages).toHaveLength(1);

    expect(f.s3.calls).not.toContain(`GET ${prefix}forged`);
    expect(await f.stop()).toMatchObject({
      code: 0,
      stderr: "[instance] Refused SES inbound notice. Check the SNS signature and timestamp.\n",
    });
    expect(f.refused).toEqual([]);
  } finally {
    await f.close();
  }
});
