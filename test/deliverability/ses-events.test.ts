// B191 (D207): every SES event type through the instance's SNS route into a project's message log,
// read back through `GET /api/deliverability/...`. An instance in this process on a test clock, with
// the primary project and `alpha`; the SNS certificate comes from a stand-in, so nothing reaches AWS.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startReceiver } from "@/test/webhooks/receiver";
import type { Receiver } from "@/test/webhooks/receiver";
import { request } from "@/test/projects/fixture";
import { waitWall } from "@/test/wait";
import { asBody } from "@/test/read-body";
import { buildDocument } from "@/openapi/document";
import { validate } from "@/test/openapi/schema";
import type { Document } from "@/test/openapi/schema";
import {
  ALPHA,
  PRIMARY,
  hardBounce,
  seedCampaign,
  seedSend,
  sesEvent,
  sesFixture,
} from "@/test/deliverability/fixture";
import type { SesFixture } from "@/test/deliverability/fixture";

let f: SesFixture;
let receiver: Receiver;
const HOUR = 3_600_000;
/** A subscriber of `alpha`: a campaign Message-ID is alpha's only when both UUIDs are. */
let fan = "";

beforeAll(async () => {
  f = await sesFixture();
  receiver = startReceiver();
  fan = (
    await f.call(ALPHA, "POST", "/api/subscribers", {
      email: "fan@gmail.test",
      name: "Fan",
      status: "enabled",
    })
  ).body.data.uuid;
});
afterAll(async () => {
  await f?.close();
  await receiver?.close();
});

const at = () => f.clock.now().toISOString();
const messageOf = (uuid: string) => `<${uuid}@127.0.0.1>`;
interface Row {
  id: number;
  ses_id: string;
  kind: string;
  campaign_uuid: string | null;
  [field: string]: unknown;
}
interface Page {
  total: number;
  results: Array<Row>;
}
interface Detail {
  message: Row;
  events: Array<{ type: string; detail: Record<string, any> }>;
}
const log = async (host: string, query = "") =>
  asBody<Page>(
    (await f.call(host, "GET", `/api/deliverability/messages?per_page=100${query}`)).body.data,
  );
const detail = async (host: string, id: number) =>
  asBody<Detail>((await f.call(host, "GET", `/api/deliverability/messages/${id}`)).body.data);

test("every SES event type is recorded once against the send it names, with its outcome and engagement", async () => {
  const to = "reader@outlook.test";
  const send = seedSend(f, "main", to);
  const options = { sesId: "ses-every-1", messageId: messageOf(send), to, subject: "Your receipt" };
  const posted: Array<number> = [];
  for (const [type, extra] of [
    ["Send", { send: {} }],
    [
      "DeliveryDelay",
      {
        deliveryDelay: {
          timestamp: at(),
          delayType: "TransientCommunicationFailure",
          delayedRecipients: [
            { emailAddress: to, status: "4.4.1", diagnosticCode: `smtp; 421 try later ${to}` },
          ],
          expirationTime: at(),
        },
      },
    ],
    [
      "Delivery",
      {
        delivery: {
          timestamp: at(),
          processingTimeMillis: 812,
          recipients: [to],
          smtpResponse: "250 2.0.0 OK",
          reportingMTA: "a8-1.smtp-out.amazonses.com",
        },
      },
    ],
    ["Open", { open: { timestamp: at(), userAgent: "Mozilla/5.0", ipAddress: "198.51.100.7" } }],
    ["Open", { open: { timestamp: at(), userAgent: "Mozilla/5.0", ipAddress: "198.51.100.7" } }],
    [
      "Click",
      {
        click: {
          timestamp: at(),
          link: "https://example.test/receipt?email=reader@outlook.test#top",
          userAgent: "Mozilla/5.0",
          ipAddress: "198.51.100.7",
        },
      },
    ],
    [
      "Subscription",
      { subscription: { timestamp: at(), contactList: "news", source: "UnsubscribeHeader" } },
    ],
  ] as const) {
    posted.push((await f.notify(sesEvent(f, type, { ...options, extra }))).status);
  }
  expect(posted).toEqual([200, 200, 200, 200, 200, 200, 200]);
  // D207: own tracking's pixel counts the opens; SES's Open and Click events count nowhere.
  for (let hit = 0; hit < 2; hit++) {
    expect((await f.call(PRIMARY, "GET", `/m/${send}/px.png`)).status).toBe(200);
  }

  const page = await log(PRIMARY, "&query=reader@outlook");
  expect(page.total).toBe(1);
  const row = page.results[0]!;
  expect(row).toMatchObject({
    ses_id: "ses-every-1",
    kind: "tx",
    send_uuid: send,
    recipient: to,
    sender_domain: "send.example.test",
    subject: "Your receipt",
    status: "delivered",
    opens: 2,
    clicks: 0,
    bounce_type: null,
  });
  expect(row.delivered_at).not.toBeNull();
  expect(row.delayed_at).not.toBeNull();
  const timeline = await detail(PRIMARY, row.id);
  expect(timeline.events.map((event) => event.type)).toEqual([
    "Send",
    "DeliveryDelay",
    "Delivery",
    "Open",
    "Open",
    "Click",
    "Subscription",
  ]);
  const delay = timeline.events[1]!.detail;
  expect(delay).toMatchObject({ delay_type: "TransientCommunicationFailure", status: "4.4.1" });
  // Provider text loses addresses; the opener's IP address is not kept.
  expect(JSON.stringify(timeline.events)).not.toContain(to);
  expect(JSON.stringify(timeline.events)).not.toContain("198.51.100.7");
  expect(timeline.events[5]!.detail.link).toBe("https://example.test/receipt");
});

test("a repeated SNS message is recorded once", async () => {
  const to = "twice@example.test";
  const send = seedSend(f, "main", to);
  const message = sesEvent(f, "Delivery", {
    sesId: "ses-twice",
    messageId: messageOf(send),
    to,
    extra: { delivery: { timestamp: at(), recipients: [to] } },
  });
  const id = crypto.randomUUID();
  expect((await f.notify(message, id)).status).toBe(200);
  expect((await f.notify(message, id)).status).toBe(200);
  const page = await log(PRIMARY, "&query=twice@");
  expect(page.total).toBe(1);
  expect((await detail(PRIMARY, page.results[0]!.id)).events.length).toBe(1);
});

test("bounces and complaints still record bounces and act, and fold into the message", async () => {
  const hard = "gone@yahoo.test";
  const angry = "angry@yahoo.test";
  const created = await f.call(PRIMARY, "POST", "/api/subscribers", {
    email: hard,
    name: "Gone",
    status: "enabled",
  });
  expect(created.status).toBe(200);
  const sendHard = seedSend(f, "main", hard, "tx", created.body.data.id);
  const sendAngry = seedSend(f, "main", angry);
  await f.notify(
    sesEvent(f, "Send", { sesId: "ses-hard", messageId: messageOf(sendHard), to: hard }),
  );
  await f.notify(
    sesEvent(f, "Send", { sesId: "ses-angry", messageId: messageOf(sendAngry), to: angry }),
  );
  expect(
    (
      await f.notify(
        sesEvent(f, "Bounce", {
          sesId: "ses-hard",
          messageId: messageOf(sendHard),
          to: hard,
          extra: hardBounce(hard, at()),
        }),
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await f.notify(
        sesEvent(f, "Complaint", {
          sesId: "ses-angry",
          messageId: messageOf(sendAngry),
          to: angry,
          extra: {
            complaint: {
              timestamp: at(),
              complainedRecipients: [{ emailAddress: angry }],
              complaintFeedbackType: "abuse",
            },
          },
        }),
      )
    ).status,
  ).toBe(200);
  // The bounce record and its hard action are as before (the default hard action blocklists).
  const subscriber = await f.call(PRIMARY, "GET", `/api/subscribers/${created.body.data.id}`);
  expect(subscriber.body.data.status).toBe("blocklisted");
  const bounces = await f.call(PRIMARY, "GET", "/api/bounces?per_page=50");
  expect(
    asBody<Array<{ email: string; type: string }>>(bounces.body.data.results).some(
      (b: { email: string; type: string }) => b.email === hard && b.type === "hard",
    ),
  ).toBe(true);

  const hardRow = (await log(PRIMARY, "&query=gone@yahoo")).results[0]!;
  expect(hardRow).toMatchObject({ status: "bounced", bounce_type: "hard" });
  const diagnostics = (await detail(PRIMARY, hardRow.id)).events.find(
    (e) => e.type === "Bounce",
  )!.detail;
  expect(diagnostics).toMatchObject({
    bounce_type: "Permanent",
    status: "5.1.1",
    action: "failed",
  });
  expect(diagnostics.diagnostic_code).toContain("[address]");
  const angryRow = (await log(PRIMARY, "&query=angry@yahoo")).results[0]!;
  expect(angryRow).toMatchObject({ status: "complained", bounce_type: null });
  expect(angryRow.complained_at).not.toBeNull();
});

test("Reject and RenderingFailure are recorded; a later delivery never outranks them", async () => {
  const to = "odd@example.test";
  const send = seedSend(f, "main", to, "sequence");
  await f.notify(
    sesEvent(f, "Reject", {
      sesId: "ses-reject",
      messageId: messageOf(send),
      to,
      extra: { reject: { reason: "Bad content" } },
    }),
  );
  await f.notify(
    sesEvent(f, "Rendering Failure", {
      sesId: "ses-render",
      messageId: messageOf(send),
      to,
      extra: { failure: { errorMessage: "Attribute 'name' missing", templateName: "welcome" } },
    }),
  );
  await f.notify(
    sesEvent(f, "Delivery", {
      sesId: "ses-render",
      messageId: messageOf(send),
      to,
      extra: { delivery: { timestamp: at() } },
    }),
  );
  const rows = (await log(PRIMARY, "&query=odd@")).results;
  const byId = Object.fromEntries(rows.map((row) => [row.ses_id, row]));
  expect(byId["ses-reject"]).toMatchObject({ kind: "sequence", status: "rejected" });
  expect(byId["ses-render"]).toMatchObject({ status: "failed" });
  expect(byId["ses-render"]!.delivered_at).not.toBeNull();
  expect((await detail(PRIMARY, byId["ses-reject"]!.id)).events[0]!.detail.reason).toBe(
    "Bad content",
  );
});

test("a notice goes to the project its Message-ID names; another sender's events are ignored", async () => {
  const to = "fan@gmail.test";
  const campaign = seedCampaign(f, "alpha");
  const messageId = `<${campaign}.${fan}@${ALPHA}>`;
  expect(
    (
      await f.notify(
        sesEvent(f, "Delivery", {
          sesId: "ses-alpha",
          messageId,
          to,
          extra: { delivery: { timestamp: at() } },
        }),
      )
    ).status,
  ).toBe(200);
  expect(
    (await log(ALPHA)).results.map((row) => [row.ses_id, row.kind, row.campaign_uuid]),
  ).toEqual([["ses-alpha", "campaign", campaign]]);
  expect((await log(PRIMARY, "&query=fan@")).total).toBe(0);
  // Another application's mail on the same topic matches no project and is accepted unrecorded.
  expect(
    (
      await f.notify(
        sesEvent(f, "Delivery", {
          sesId: "ses-foreign",
          messageId: "<x@other.test>",
          to: "x@other.test",
          extra: { delivery: { timestamp: at() } },
        }),
      )
    ).status,
  ).toBe(200);
  expect((await log(PRIMARY, "&query=x@other")).total).toBe(0);
  expect((await log(ALPHA, "&query=x@other")).total).toBe(0);
});

const ownOpen = async () =>
  (await log(ALPHA, "&query=fan@")).results.find((row) => row.ses_id === "ses-own-open")!;

test("a campaign delivery's own-tracking open counts with individual tracking", async () => {
  const to = "fan@gmail.test";
  const campaign = seedCampaign(f, "alpha");
  const messageId = `<${campaign}.${fan}@${ALPHA}>`;
  f.write(
    "alpha",
    [
      `INSERT INTO campaign_deliveries (campaign_id, subscriber_id, status, at)
       SELECT c.id, s.id, 'sent', ? FROM campaigns c, subscribers s WHERE c.uuid = ? AND s.uuid = ?`,
    ],
    [[at(), campaign, fan]],
  );
  await f.notify(sesEvent(f, "Send", { sesId: "ses-own-open", messageId, to }));
  const pixel = `/campaign/${campaign}/${fan}/px.png`;
  // Without individual tracking the view names nobody, so no message is counted, and SES's own
  // Open/Click events on the campaign message are dropped too.
  expect((await f.call(ALPHA, "GET", pixel)).status).toBe(200);
  await f.notify(
    sesEvent(f, "Open", {
      sesId: "ses-own-open",
      messageId,
      to,
      extra: { open: { timestamp: at(), userAgent: "Mozilla/5.0" } },
    }),
  );
  await f.notify(
    sesEvent(f, "Click", {
      sesId: "ses-own-open",
      messageId,
      to,
      extra: { click: { timestamp: at(), link: "https://example.test/promo?who=fan" } },
    }),
  );
  expect(await ownOpen()).toMatchObject({ opens: 0, opened_at: null });
  expect((await detail(ALPHA, (await ownOpen()).id)).events.map((e) => e.type)).toEqual(["Send"]);
  expect(
    (await f.call(ALPHA, "PUT", "/api/settings/privacy.individual_tracking", true)).status,
  ).toBe(200);
  expect((await f.call(ALPHA, "GET", pixel)).status).toBe(200);
  await f.notify(
    sesEvent(f, "Open", {
      sesId: "ses-own-open",
      messageId,
      to,
      extra: { open: { timestamp: at(), userAgent: "Mozilla/5.0" } },
    }),
  );
  expect(await ownOpen()).toMatchObject({ opens: 1, opened_at: at() });
  expect((await detail(ALPHA, (await ownOpen()).id)).events.map((e) => e.type)).toEqual([
    "Send",
    "Open",
  ]);
  expect(
    (await f.call(ALPHA, "PUT", "/api/settings/privacy.individual_tracking", false)).status,
  ).toBe(200);
});

test("a campaign test send is classified as test and never receives the delivery's opens", async () => {
  const to = "fan@gmail.test";
  const campaign = seedCampaign(f, "alpha");
  const testMessageId = `<test-${crypto.randomUUID()}@${ALPHA}>`;
  const normalizedTestId = testMessageId.slice(1, -1).toLowerCase();
  const deliveryMessageId = `<${campaign}.${fan}@${ALPHA}>`;
  f.write(
    "alpha",
    [
      `INSERT INTO test_sends (message_id, kind, campaign_id, created_at)
       SELECT ?, 'campaign', id, ? FROM campaigns WHERE uuid = ?`,
      `INSERT INTO campaign_deliveries (campaign_id, subscriber_id, status, at)
       SELECT c.id, s.id, 'sent', ? FROM campaigns c, subscribers s WHERE c.uuid = ? AND s.uuid = ?`,
    ],
    [
      [normalizedTestId, at(), campaign],
      [at(), campaign, fan],
    ],
  );
  await f.notify(
    sesEvent(f, "Send", {
      sesId: "ses-test-send",
      messageId: testMessageId,
      to,
      mail: {
        headers: [
          { name: "Message-ID", value: testMessageId },
          { name: "X-Listmonk-Campaign", value: campaign },
          { name: "X-Listmonk-Subscriber", value: fan },
          { name: "Subject", value: "Test send" },
        ],
      },
    }),
  );
  await f.notify(sesEvent(f, "Send", { sesId: "ses-real-send", messageId: deliveryMessageId, to }));
  expect(
    (await f.call(ALPHA, "PUT", "/api/settings/privacy.individual_tracking", true)).status,
  ).toBe(200);
  expect((await f.call(ALPHA, "GET", `/campaign/${campaign}/${fan}/px.png`)).status).toBe(200);
  expect(
    (await f.call(ALPHA, "PUT", "/api/settings/privacy.individual_tracking", false)).status,
  ).toBe(200);
  const rows = (await log(ALPHA, "&query=fan@")).results;
  const testRow = rows.find((row) => row.ses_id === "ses-test-send")!;
  const realRow = rows.find((row) => row.ses_id === "ses-real-send")!;
  expect(testRow).toMatchObject({ kind: "test", campaign_uuid: null, opens: 0 });
  expect(realRow).toMatchObject({ kind: "campaign", campaign_uuid: campaign, opens: 1 });
});

test("privacy.disable_tracking keeps no opens or clicks", async () => {
  expect((await f.call(ALPHA, "PUT", "/api/settings/privacy.disable_tracking", true)).status).toBe(
    200,
  );
  const campaign = seedCampaign(f, "alpha");
  const messageId = `<${campaign}.${fan}@${ALPHA}>`;
  const to = "private@example.test";
  await f.notify(sesEvent(f, "Send", { sesId: "ses-private", messageId, to }));
  await f.notify(
    sesEvent(f, "Open", {
      sesId: "ses-private",
      messageId,
      to,
      extra: { open: { timestamp: at() } },
    }),
  );
  const row = (await log(ALPHA, "&query=private@")).results[0]!;
  expect(row).toMatchObject({ opens: 0, opened_at: null });
  expect((await detail(ALPHA, row.id)).events.map((e) => e.type)).toEqual(["Send"]);
  expect((await f.call(ALPHA, "PUT", "/api/settings/privacy.disable_tracking", false)).status).toBe(
    200,
  );
});

test("overview, domains, recipient history, problem recipients and the CSV export", async () => {
  const from = at().slice(0, 10);
  const overview = (
    await f.call(PRIMARY, "GET", `/api/deliverability/overview?from=${from}&to=${from}`)
  ).body.data;
  expect(overview.totals.sent).toBe(3);
  expect(overview.totals).toMatchObject({ hard_bounced: 1, complained: 1, rejected: 1, failed: 1 });
  expect(overview.totals.opened).toBe(1);
  expect(overview.totals.clicked).toBe(0);
  expect(overview.cost.per_1000).toBe(0.1);
  expect(overview.cost.estimated).toBeCloseTo((overview.totals.sent * 0.1) / 1000, 4);
  expect(overview.series).toEqual([
    expect.objectContaining({ bucket: from, sent: overview.totals.sent }),
  ]);
  const hourly = (
    await f.call(PRIMARY, "GET", `/api/deliverability/overview?from=${from}&to=${from}&unit=hour`)
  ).body.data;
  expect(hourly.series[0].bucket).toBe(at().slice(0, 13));

  const domains = asBody<Array<{ domain: string }>>(
    (await f.call(PRIMARY, "GET", "/api/deliverability/domains")).body.data.results,
  );
  const yahoo = domains.find((row: { domain: string }) => row.domain === "yahoo.test");
  expect(yahoo).toMatchObject({ sent: 2, hard_bounced: 1, complained: 1 });
  const senders = (await f.call(PRIMARY, "GET", "/api/deliverability/domains?by=sender")).body.data
    .results;
  expect(senders[0].domain).toBe("send.example.test");

  const history = (
    await f.call(PRIMARY, "GET", "/api/deliverability/recipient?email=Reader@Outlook.test")
  ).body.data;
  expect(history.email).toBe("reader@outlook.test");
  expect(history.totals).toMatchObject({ sent: 1, delivered: 1, opened: 1 });
  expect(history.messages[0].ses_id).toBe("ses-every-1");

  const problems = asBody<Array<{ recipient: string }>>(
    (await f.call(PRIMARY, "GET", "/api/deliverability/problems")).body.data.results,
  );
  expect(problems.map((row: { recipient: string }) => row.recipient).sort()).toEqual([
    "angry@yahoo.test",
    "gone@yahoo.test",
  ]);

  // A subject a spreadsheet would run is written as text.
  const send = seedSend(f, "main", "csv@example.test");
  await f.notify(
    sesEvent(f, "Send", {
      sesId: "ses-csv",
      messageId: messageOf(send),
      to: "csv@example.test",
      subject: '=HYPERLINK("x")',
    }),
  );
  const csv = await f.call(PRIMARY, "GET", "/api/deliverability/export?status=sent&query=csv@");
  expect(csv.status).toBe(200);
  const lines = csv.text.trim().split("\n");
  expect(lines[0]).toStartWith("sent_at,kind,status,bounce_type,recipient");
  expect(lines.length).toBe(2);
  expect(lines[1]).toContain("'=HYPERLINK");
  const all = await f.call(PRIMARY, "GET", "/api/deliverability/export");
  expect(all.text.trim().split("\n").length).toBe(1 + (await log(PRIMARY)).total);
});

test("every answer matches its documented schema", async () => {
  const openapi = asBody<Document>(JSON.parse(buildDocument()));
  const page = await log(PRIMARY);
  for (const [path, schema] of [
    ["overview", "SesOverview"],
    [`overview?unit=hour&kind=tx&from=${at().slice(0, 10)}`, "SesOverview"],
    ["reputation", "SesReputationAnswer"],
    ["domains", "SesDomains"],
    ["domains?by=sender", "SesDomains"],
    [`messages/${page.results[0]!.id}`, "SesMessageDetail"],
    ["recipient?email=reader@outlook.test", "SesRecipient"],
    ["problems", "SesProblems"],
    ["ingestion", "SesIngestion"],
  ] as const) {
    const answer = await f.call(PRIMARY, "GET", `/api/deliverability/${path}`);
    expect([path, answer.status]).toEqual([path, 200]);
    expect([
      path,
      validate(openapi, { $ref: `#/components/schemas/${schema}` }, answer.body.data),
    ]).toEqual([path, []]);
  }
  for (const row of page.results) {
    expect(validate(openapi, { $ref: "#/components/schemas/SesMessage" }, row)).toEqual([]);
  }
});

test("refused queries", async () => {
  for (const query of [
    "overview?from=yesterday",
    "overview?from=2026-02-01&to=2026-01-01",
    "overview?from=2020-01-01&to=2026-01-01",
    "overview?unit=minute",
    "overview?unit=hour&from=2025-01-01&to=2025-02-01",
    "messages?kind=newsletter",
    "messages?per_page=1000",
    "recipient?email=nobody",
    "domains?by=ip",
  ]) {
    expect([query, (await f.call(PRIMARY, "GET", `/api/deliverability/${query}`)).status]).toEqual([
      query,
      400,
    ]);
  }
  expect((await f.call(PRIMARY, "GET", "/api/deliverability/messages/999999")).status).toBe(404);
});

test("the reputation warning webhook fires once per crossing, and the account sums every project", async () => {
  const hook = await f.call(ALPHA, "POST", "/api/webhooks", {
    url: receiver.url(),
    events: ["reputation.warning"],
    enabled: true,
  });
  expect(hook.status).toBe(200);
  const secret = hook.body.data.secret;
  // 120 messages in alpha, then hard bounces: 4% of 120 is 4.8, so the fifth crosses the warning.
  const campaign = seedCampaign(f, "alpha");
  for (let i = 0; i < 120; i++) {
    const messageId = `<${campaign}.${fan}@${ALPHA}>`;
    await f.notify(
      sesEvent(f, "Send", { sesId: `ses-rep-${i}`, messageId, to: `r${i}@hotmail.test` }),
    );
  }
  const bounce = async (i: number) => {
    const to = `r${i}@hotmail.test`;
    const messageId = `<${campaign}.${fan}@${ALPHA}>`;
    await f.notify(
      sesEvent(f, "Bounce", { sesId: `ses-rep-${i}`, messageId, to, extra: hardBounce(to, at()) }),
    );
  };
  for (let i = 0; i < 4; i++) {
    await bounce(i);
  }
  f.clock.advance(60_000);
  let reputation = (await f.call(ALPHA, "GET", "/api/deliverability/reputation")).body.data;
  expect(reputation.project.bounce).toMatchObject({
    count: 4,
    level: "ok",
    review: 0.05,
    pause: 0.1,
    warning: 0.04,
  });
  expect(receiver.received.length).toBe(0);
  for (let i = 4; i < 7; i++) {
    await bounce(i);
    f.clock.advance(60_000);
  }
  reputation = (await f.call(ALPHA, "GET", "/api/deliverability/reputation")).body.data;
  expect(reputation.project.bounce.level).toBe("review");
  expect(reputation.project.complaint.level).toBe("ok");
  const alphaSent = reputation.project.sent;
  expect(reputation.account.sent).toBeGreaterThan(alphaSent);
  expect(reputation.account.bounce.count).toBe(8);
  const [warning] = await receiver.waitFor(1);
  expect(warning!.body.event).toBe("reputation.warning");
  expect(warning!.body.data.reputation).toMatchObject({
    metric: "bounce",
    count: 5,
    warning_threshold: 0.04,
    review_threshold: 0.05,
    pause_threshold: 0.1,
  });
  expect(warning!.signature).toContain("v1=");
  expect(typeof secret).toBe("string");
  // Still over the threshold: no second warning.
  const deliveries = await f.call(ALPHA, "GET", `/api/webhooks/${hook.body.data.id}/deliveries`);
  expect(deliveries.body.data.total).toBe(1);
});

test("identity-only bounces without Send events never count as sent or fire reputation warnings", async () => {
  const hook = await f.call(PRIMARY, "POST", "/api/webhooks", {
    url: receiver.url(),
    events: ["reputation.warning"],
    enabled: true,
  });
  expect(hook.status).toBe(200);
  const beforeSent = (await f.call(PRIMARY, "GET", "/api/deliverability/reputation")).body.data
    .project.sent;
  const beforeReceived = receiver.received.length;
  for (let i = 0; i < 101; i++) {
    const to = `idonly-${i}@bounced.test`;
    const send = seedSend(f, "main", to);
    const payload = JSON.stringify({
      notificationType: "Bounce",
      mail: {
        timestamp: at(),
        source: "news@send.example.test",
        messageId: `ses-idonly-${i}`,
        destination: [to],
        headers: [{ name: "Message-ID", value: messageOf(send) }],
        commonHeaders: { messageId: messageOf(send), subject: "No config set", to: [to] },
      },
      ...hardBounce(to, at()),
    });
    expect((await f.notify(payload)).status).toBe(200);
  }
  f.clock.advance(60_000);
  const rep = (await f.call(PRIMARY, "GET", "/api/deliverability/reputation")).body.data;
  expect(rep.project.sent).toBe(beforeSent);
  expect(rep.project.low_volume).toBe(true);
  expect(rep.project.bounce.level).toBe("ok");
  const overview = (await f.call(PRIMARY, "GET", "/api/deliverability/overview")).body.data;
  expect(overview.totals.sent).toBe(beforeSent);
  expect(overview.rates.hard_bounce).toBeLessThanOrEqual(1);
  expect(overview.reputation.bounce.level).toBe("ok");
  // Even with 100 real Send messages in the same range, the 101 identity-only bounces never push
  // overview rates over 100% or raise a false pause level.
  for (let i = 0; i < 100; i++) {
    const to = `real-${i}@clean.test`;
    const send = seedSend(f, "main", to);
    await f.notify(
      sesEvent(f, "Send", { sesId: `ses-clean-${i}`, messageId: messageOf(send), to }),
    );
  }
  const mixed = (await f.call(PRIMARY, "GET", "/api/deliverability/overview")).body.data;
  expect(mixed.totals.sent).toBe(beforeSent + 100);
  expect(mixed.rates.hard_bounce).toBeLessThan(0.02);
  expect(mixed.reputation.bounce.level).toBe("ok");
  const deliveries = await f.call(PRIMARY, "GET", `/api/webhooks/${hook.body.data.id}/deliveries`);
  expect(deliveries.body.data.total).toBe(0);
  expect(receiver.received.length).toBe(beforeReceived);
});

test("instance settings for the message log are validated", async () => {
  expect(await f.instanceKey("ses.warning_bounce_rate", 0)).toBe(400);
  expect(await f.instanceKey("ses.events_stale_hours", 1.5)).toBe(400);
  expect(await f.instanceKey("ses.cost_per_1000", 0.12)).toBe(200);
  const overview = (await f.call(PRIMARY, "GET", "/api/deliverability/overview")).body.data;
  expect(overview.cost.per_1000).toBe(0.12);
});

test("ingestion health: fresh, then stale after ses.events_stale_hours without an event", async () => {
  const health = await request(f.port, PRIMARY, "/health");
  expect(await health.json()).toEqual({ data: true });
  expect(health.headers.get("x-iglo-email-ses-events")).toStartWith("fresh ");
  expect((await f.call(PRIMARY, "GET", "/api/deliverability/ingestion")).body.data.stale).toBe(
    false,
  );
  f.clock.advance(25 * HOUR);
  const stale = await request(f.port, PRIMARY, "/health");
  expect(stale.status).toBe(200);
  expect(stale.headers.get("x-iglo-email-ses-events")).toStartWith("stale ");
  expect((await f.call(PRIMARY, "GET", "/api/deliverability/ingestion")).body.data).toMatchObject({
    stale: true,
    stale_hours: 24,
  });
  // An event on another project refreshes the instance's /health header on every host.
  const send = seedSend(f, "alpha", "fresh@example.test");
  await f.notify(
    sesEvent(f, "Send", {
      sesId: "ses-alpha-fresh",
      messageId: messageOf(send),
      to: "fresh@example.test",
    }),
  );
  const refreshed = await request(f.port, PRIMARY, "/health");
  expect(refreshed.status).toBe(200);
  expect(refreshed.headers.get("x-iglo-email-ses-events")).toStartWith("fresh ");
});

test("readers restricted by a list role cannot read deliverability statistics", async () => {
  const list = await f.call(PRIMARY, "POST", "/api/lists", {
    name: "Restricted",
    type: "private",
    optin: "single",
  });
  expect(list.status).toBe(200);
  const userRole = await f.call(PRIMARY, "POST", "/api/roles/users", {
    name: "Bounces Reader",
    permissions: ["bounces:get"],
  });
  expect(userRole.status).toBe(200);
  const listRole = await f.call(PRIMARY, "POST", "/api/roles/lists", {
    name: "One List",
    lists: [{ id: list.body.data.id, permissions: ["list:get"] }],
  });
  expect(listRole.status).toBe(200);
  const created = await f.call(PRIMARY, "POST", "/api/users", {
    username: "scoped-bounces",
    name: "Scoped",
    email: "scoped@example.test",
    type: "api",
    status: "enabled",
    user_role_id: userRole.body.data.id,
    list_role_id: listRole.body.data.id,
  });
  expect(created.status).toBe(200);
  const auth = `token scoped-bounces:${created.body.data.password}`;
  expect(
    (
      await request(f.port, PRIMARY, "/api/deliverability/dmarc", {
        headers: { authorization: auth },
      })
    ).status,
  ).toBe(403);
  const response = await request(f.port, PRIMARY, "/api/deliverability/overview", {
    headers: { authorization: auth },
  });
  expect(response.status).toBe(403);
});

test("a deleted subscriber's messages go with them", async () => {
  const email = "leaving@example.test";
  const created = await f.call(PRIMARY, "POST", "/api/subscribers", {
    email,
    name: "L",
    status: "enabled",
  });
  const send = seedSend(f, "main", email);
  await f.notify(
    sesEvent(f, "Send", { sesId: "ses-leaving", messageId: messageOf(send), to: email }),
  );
  expect((await log(PRIMARY, "&query=leaving@")).total).toBe(1);
  expect((await f.call(PRIMARY, "DELETE", `/api/subscribers/${created.body.data.id}`)).status).toBe(
    200,
  );
  expect((await log(PRIMARY, "&query=leaving@")).total).toBe(0);
});

test("the retention loop removes messages older than ses.events_retention_days", async () => {
  const send = seedSend(f, "main", "old@example.test");
  await f.notify(
    sesEvent(f, "Send", { sesId: "ses-old", messageId: messageOf(send), to: "old@example.test" }),
  );
  expect(await f.instanceKey("ses.events_retention_days", 2)).toBe(200);
  const since = new Date(f.clock.now().getTime() - 10 * 24 * HOUR).toISOString();
  const left = async () => (await log(PRIMARY, `&from=${since}&to=2027-01-01`)).total;
  expect(await left()).toBeGreaterThan(0);
  // The hourly pass takes them once the clock is past two days from their sending.
  await waitWall(async () => (await left()) === 0, {
    label: "retention",
    advance: (ms) => f.clock.advance(ms),
    step: HOUR,
    limit: 200,
  });
  expect(f.failures).toEqual([]);
});
