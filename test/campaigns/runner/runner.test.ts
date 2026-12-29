// Campaign runner behavior through the campaigns API, the emailer seam and public pages,
// on the injected clock (docs/design/04-sending.md#campaigns).
import { afterEach, expect, test } from "bun:test";
import { runnerFixture } from "@/test/campaigns/runner/fixture";
import type { RunnerFixture } from "@/test/campaigns/runner/fixture";
import { createSends } from "@/messaging/sends";
import { createMarketingPolicy } from "@/unsubscribe/policy";
import { asBody } from "@/test/read-body";

let f: RunnerFixture;
afterEach(async () => {
  await f?.close();
});
const recipientsOf = () => f.pushes.map((p) => p.to).sort();
const header = (
  p: { message: { headers?: Record<string, string | Array<string>> } },
  name: string,
) => p.message.headers?.[name];

test("sends once to every eligible member and finishes", async () => {
  f = await runnerFixture();
  const single = await f.list("single", "single");
  const double = await f.list("double", "double");
  await f.member("a@x.test", [single], "unconfirmed");
  const sub = await f.member("b@x.test", [single, double], "confirmed");
  await f.member("c@x.test", [single], "unsubscribed");
  await f.member("d@x.test", [double], "unconfirmed");
  await f.member("e@x.test", [double], "confirmed");
  await f.member("f@x.test", [single], "confirmed", { status: "blocklisted" });
  const c = await f.campaign({
    name: "c",
    subject: "Hello {{ subscriber.name }}",
    lists: [single, double],
    content_type: "html",
    body: '<p>{{ unsubscribe_url }}</p><a href="{{ "https://example.test/x" | track_link }}">x</a>',
    headers: [{ "X-Custom": "1" }],
  });
  f.control.grant = 2;
  expect((await f.status(c.id, "running")).status).toBe(200);
  f.start();
  await f.until(c.id, "finished");
  const read = await f.read(c.id);
  expect(recipientsOf()).toEqual(["a@x.test", "b@x.test", "e@x.test"]);
  expect(read.status).toBe("finished");
  expect(read.sent).toBe(3);
  expect(read.to_send).toBe(3);
  expect(read.started_at).not.toBeNull();
  const push = f.pushes.find((p) => p.to === "b@x.test")!;
  const unsubscribe = `http://fixture.test/subscription/${c.uuid}/${sub.uuid}`;
  expect(push.message.subject).toBe("Hello Ada Lovelace");
  expect(push.message.messageId).toBe(`<${c.uuid}.${sub.uuid}@fixture.test>`);
  expect(header(push, "List-Unsubscribe")).toBe(`<${unsubscribe}>`);
  expect(header(push, "List-Unsubscribe-Post")).toBe("List-Unsubscribe=One-Click");
  expect(header(push, "X-Listmonk-Campaign")).toBe(c.uuid);
  expect(header(push, "X-Custom")).toBe("1");
  const body = Buffer.from(push.message.body).toString();
  expect(body).toContain(unsubscribe);
  // The tracked link was registered for this campaign, so its redirect works.
  const link = /http:\/\/fixture\.test(\/link\/[^"]+)/.exec(body)![1]!;
  const redirect = await f.request(link);
  expect(redirect.status).toBe(307);
  expect(redirect.headers.get("location")).toBe("https://example.test/x");
});

test("a campaign's custom headers never replace the app's own, in any case", async () => {
  // B155a item 1 (D176): the app's `X-Listmonk-*` and `List-Unsubscribe*` attribute late bounces
  // and complaints; a custom header of the same name in another case is dropped.
  f = await runnerFixture();
  const single = await f.list("single", "single");
  const sub = await f.member("a@x.test", [single], "confirmed");
  const c = await f.campaign({
    name: "c",
    subject: "s",
    lists: [single],
    headers: [
      { "x-listmonk-subscriber": "forged-subscriber" },
      { "X-LISTMONK-CAMPAIGN": "forged-campaign" },
      { "list-unsubscribe": "<https://evil.example.test/u>" },
      { "List-unsubscribe-post": "nothing" },
      { "X-Kept": "1" },
      { "x-kept": "2" },
    ],
  });
  await f.status(c.id, "running");
  f.start();
  await f.until(c.id, "finished");
  const [push] = f.pushes;
  expect(push?.message.headers).toEqual({
    "X-Listmonk-Campaign": c.uuid,
    "X-Listmonk-Subscriber": sub.uuid,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    "List-Unsubscribe": `<http://fixture.test/subscription/${c.uuid}/${sub.uuid}>`,
    "X-Kept": "1",
    "x-kept": "2",
  });
});

test("an opt-in campaign targets unconfirmed members of double opt-in lists", async () => {
  f = await runnerFixture();
  const single = await f.list("single", "single");
  const double = await f.list("double", "double");
  await f.member("a@x.test", [single], "unconfirmed");
  await f.member("b@x.test", [double], "unconfirmed");
  await f.member("c@x.test", [double], "confirmed");
  await f.member("d@x.test", [double], "unsubscribed");
  const c = await f.campaign({
    name: "o",
    subject: "s",
    lists: [single, double],
    type: "optin",
  });
  await f.status(c.id, "running");
  f.start();
  await f.until(c.id, "finished");
  expect(recipientsOf()).toEqual(["b@x.test"]);
});

test("a scheduled campaign starts when send_at passes on the injected clock", async () => {
  f = await runnerFixture();
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const sendAt = new Date(f.clock.now().getTime() + 60_000).toISOString();
  const c = await f.campaign({
    name: "s",
    subject: "s",
    lists: [list],
    send_at: sendAt,
  });
  expect((await f.status(c.id, "scheduled")).status).toBe(200);
  f.start();
  await f.drive(() => f.clock.now().getTime() >= Date.parse(sendAt) - 1000, 1000);
  expect(f.pushes.length).toBe(0);
  expect((await f.read(c.id)).status).toBe("scheduled");
  await f.until(c.id, "finished");
  expect(f.pushes.length).toBe(1);
  expect(f.pushes[0]!.at).toBeGreaterThanOrEqual(Date.parse(sendAt));
});

async function campaignOf(count: number) {
  const list = await f.list("l");
  for (let i = 0; i < count; i++) {
    await f.member(`s${String(i).padStart(4, "0")}@x.test`, [list]);
  }
  return f.campaign({ name: "bulk", subject: "s", lists: [list] });
}

test("the error threshold pauses the campaign and failed messages are never retried", async () => {
  f = await runnerFixture();
  const c = await campaignOf(10);
  // Three slots per grant: the first batch is the three failures that reach the threshold.
  Object.assign(f.settings, { maxSendErrors: 3 });
  f.control.grant = 3;
  f.control.outcome = "proven-not-accepted";
  await f.status(c.id, "running");
  f.start();
  await f.until(c.id, "paused");
  expect(f.pushes.length).toBe(3);
  const read = await f.read(c.id);
  expect(read.sent).toBe(0);
  f.control.outcome = "accepted";
  expect((await f.status(c.id, "running")).status).toBe(200);
  await f.until(c.id, "finished");
  // The three failures are not sent again; the fourth, never pushed, is.
  expect(f.pushes.length).toBe(10);
  expect(new Set(recipientsOf()).size).toBe(10);
  expect((await f.read(c.id)).sent).toBe(7);
});

test("ambiguous outcomes count as errors and are not resent", async () => {
  f = await runnerFixture();
  const c = await campaignOf(3);
  f.control.outcome = "ambiguous";
  await f.status(c.id, "running");
  f.start();
  await f.until(c.id, "finished");
  expect(recipientsOf().length).toBe(3);
  expect((await f.read(c.id)).sent).toBe(0);
});

test("pause takes effect after the batch in flight and resume sends only the unsent rest", async () => {
  f = await runnerFixture({ hold: true });
  const c = await campaignOf(12);
  f.control.grant = 2;
  await f.status(c.id, "running");
  f.start();
  await f.drive(() => f.pushes.length === 2);
  expect((await f.status(c.id, "paused")).status).toBe(200);
  for (const push of f.pushes) {
    push.settle();
  }
  await f.drive(async () => (await f.read(c.id)).sent === 2);
  await f.drive(() => false, 1000, 10).catch(() => {});
  expect(f.pushes.length).toBe(2);
  // The resume wakes the runner (B75), so the rest is pushed at once: sends must settle by then.
  f.control.hold = false;
  expect((await f.status(c.id, "running")).status).toBe(200);
  await f.until(c.id, "finished");
  expect(recipientsOf().length).toBe(12);
  expect(new Set(recipientsOf()).size).toBe(12);
  expect((await f.read(c.id)).sent).toBe(12);
});

test("cancel stops sending promptly", async () => {
  f = await runnerFixture({ hold: true });
  const c = await campaignOf(6);
  f.control.grant = 1;
  await f.status(c.id, "running");
  f.start();
  await f.drive(() => f.pushes.length === 1);
  expect((await f.status(c.id, "cancelled")).status).toBe(200);
  f.control.hold = false;
  f.pushes[0]!.settle();
  await f.drive(() => false, 1000, 10).catch(() => {});
  expect(f.pushes.length).toBe(1);
  expect((await f.read(c.id)).status).toBe("cancelled");
});

test("shutdown returns the unsent rest and a restarted runner resumes without duplicates", async () => {
  f = await runnerFixture({ hold: true });
  const c = await campaignOf(9);
  f.control.grant = 3;
  await f.status(c.id, "running");
  const first = f.start();
  await f.drive(() => f.pushes.length === 3);
  const stopping = first.stop();
  for (const push of f.pushes) {
    push.settle();
  }
  await stopping;
  expect(f.pushes.length).toBe(3);
  expect((await f.read(c.id)).status).toBe("running");
  f.control.hold = false;
  // The lease was released, so the next runner starts at once.
  f.start();
  await f.until(c.id, "finished");
  expect(recipientsOf().length).toBe(9);
  expect(new Set(recipientsOf()).size).toBe(9);
  expect(f.errors).toEqual([]);
});

test("a held lease keeps a second runner off the campaign", async () => {
  f = await runnerFixture({ hold: true });
  const c = await campaignOf(4);
  f.control.grant = 1;
  await f.status(c.id, "running");
  f.start(3000);
  await f.drive(() => f.pushes.length === 1);
  f.start(3000);
  // Longer than the lease: the first runner's heartbeat keeps it.
  await f.drive(() => false, 500, 20).catch(() => {});
  expect(f.pushes.length).toBe(1);
  f.control.hold = false;
  f.pushes[0]!.settle();
  await f.until(c.id, "finished");
  expect(recipientsOf().length).toBe(4);
  expect(new Set(recipientsOf()).size).toBe(4);
});

test("an unknown messenger cancels the campaign", async () => {
  f = await runnerFixture();
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const c = await f.campaign({
    name: "m",
    subject: "s",
    lists: [list],
    messenger: "fixture",
  });
  await f.status(c.id, "running");
  // The named SMTP server was disabled after the campaign was created.
  f.settings.messengers = ["email"];
  f.start();
  await f.until(c.id, "cancelled");
  expect(f.pushes.length).toBe(0);
});

test("a campaign without recipients finishes", async () => {
  f = await runnerFixture();
  const list = await f.list("empty");
  const c = await f.campaign({ name: "e", subject: "s", lists: [list] });
  await f.status(c.id, "running");
  f.start();
  await f.until(c.id, "finished");
  expect(f.pushes.length).toBe(0);
});

test("a campaign without recipients is finished by a scan, not by the wake (D120)", async () => {
  f = await runnerFixture();
  const list = await f.list("empty");
  const c = await f.campaign({ name: "e", subject: "s", lists: [list] });
  f.start();
  expect((await f.status(c.id, "running")).status).toBe(200);
  // The wake claims the campaign, but it stays running for one scan interval (5 s).
  await f.drive(() => false, 50, 20).catch(() => {});
  expect((await f.read(c.id)).status).toBe("running");
  await f.until(c.id, "finished");
  expect(f.pushes.length).toBe(0);
  expect((await f.read(c.id)).sent).toBe(0);
});

test("campaign deliveries count toward the marketing frequency cap", async () => {
  f = await runnerFixture();
  const list = await f.list("l");
  const a = await f.member("a@x.test", [list]);
  const b = await f.member("b@x.test", [list]);
  const c = await f.campaign({ name: "cap", subject: "s", lists: [list] });
  const minInterval = { value: "P1D" };
  const sends = createSends({
    db: f.db,
    clock: f.clock,
    subscribers: f.owners.subscribers,
    rootUrl: () => "http://fixture.test",
    marketingPolicy: createMarketingPolicy({
      subscribers: f.owners.subscribers,
      lists: f.owners.lists,
      settings: () => ({
        rootUrl: "http://fixture.test",
        siteName: "Fixture",
        brand: {
          logoUrl: "",
          siteName: "Fixture",
          siteUrl: "",
          accent: "",
          font: "system-sans",
          header: "auto",
        },
        minInterval: minInterval.value,
        unsubscribeHeader: true,
        allowBlocklist: false,
        individualTracking: false,
        disableTracking: false,
      }),
      campaignDeliveries: f.runnerStore,
    }),
  });
  try {
    expect(sends.marketingReason(BigInt(a.id), BigInt(list))).toBeNull();
    // Campaigns are not blocked by the cap: a second campaign still reaches everyone.
    await f.status(c.id, "running");
    f.start();
    await f.until(c.id, "finished");
    const sentAt = f.clock.now().getTime();
    expect(sends.marketingReason(BigInt(a.id), BigInt(list))).toBe("frequency_cap");
    expect(sends.marketingReason(BigInt(b.id), BigInt(list))).toBe("frequency_cap");
    expect(sends.capFreeAt(BigInt(a.id), new Date(sentAt)).getTime()).toBeGreaterThan(
      sentAt + 86_000_000,
    );
    const again = await f.campaign({
      name: "cap2",
      subject: "s",
      lists: [list],
    });
    await f.status(again.id, "running");
    await f.until(again.id, "finished");
    expect(f.pushes.length).toBe(4);
    f.clock.advance(86_400_000 + 60_000);
    expect(sends.marketingReason(BigInt(a.id), BigInt(list))).toBeNull();
  } finally {
    sends.close();
  }
});

test("failed deliveries do not count toward the cap", async () => {
  f = await runnerFixture();
  const list = await f.list("l");
  const a = await f.member("a@x.test", [list]);
  const c = await f.campaign({ name: "f", subject: "s", lists: [list] });
  f.control.outcome = "proven-not-accepted";
  await f.status(c.id, "running");
  f.start();
  await f.until(c.id, "finished");
  expect(f.runnerStore.lastDelivery(BigInt(a.id))).toBeNull();
});

test("an unsubscribe or blocklist during a batch stops that subscriber's message", async () => {
  f = await runnerFixture({ hold: true });
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const b = await f.member("b@x.test", [list]);
  const c2 = await f.member("c@x.test", [list]);
  await f.member("d@x.test", [list]);
  const c = await f.campaign({ name: "u", subject: "s", lists: [list] });
  // The batch waits after its claim commits, before any push (B141: every recipient of a batch is
  // pushed in its granted slot at once), so the change lands between the claim and the push.
  let open!: () => void;
  f.control.gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const claimed = f.batchClaimed();
  await f.status(c.id, "running");
  f.start();
  await claimed;
  // The whole batch is claimed; b unsubscribes and c is blocklisted before their turn.
  await f.json("/api/subscribers/lists", "PUT", {
    ids: [b.id],
    action: "unsubscribe",
    target_list_ids: [list],
  });
  expect((await f.json("/api/subscribers/blocklist", "PUT", { ids: [c2.id] })).status).toBe(200);
  f.control.hold = false;
  open();
  await f.until(c.id, "finished");
  expect(recipientsOf()).toEqual(["a@x.test", "d@x.test"]);
  expect(f.runnerStore.lastDelivery(BigInt(b.id))).toBeNull();
  // B116 (D131): an unsubscribe and a blocklist at push are skips with their own reasons.
  expect(await skippedOf(c.id)).toEqual([
    [b.id, "unsubscribed"],
    [c2.id, "subscriber_blocklisted"],
  ]);
});

test("a membership removed during a batch is skipped as membership_changed, and an unsubscribe stays unsubscribed", async () => {
  f = await runnerFixture({ hold: true });
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const b = await f.member("b@x.test", [list]);
  const c2 = await f.member("c@x.test", [list]);
  const c = await f.campaign({ name: "m", subject: "s", lists: [list] });
  // The batch waits after its claim commits, before any push (B141: every recipient of a batch is
  // pushed in its granted slot at once), so the change lands between the claim and the push.
  let open!: () => void;
  f.control.gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const claimed = f.batchClaimed();
  await f.status(c.id, "running");
  f.start();
  await claimed;
  // b leaves the list outright (its membership is deleted); c2 is unsubscribed from it.
  await f.json("/api/subscribers/lists", "PUT", {
    ids: [b.id],
    action: "remove",
    target_list_ids: [list],
  });
  await f.json("/api/subscribers/lists", "PUT", {
    ids: [c2.id],
    action: "unsubscribe",
    target_list_ids: [list],
  });
  f.control.hold = false;
  open();
  await f.until(c.id, "finished");
  expect(recipientsOf()).toEqual(["a@x.test"]);
  // B127: the reason names the change; only an unsubscribed membership is `unsubscribed`.
  expect(await skippedOf(c.id)).toEqual([
    [b.id, "membership_changed"],
    [c2.id, "unsubscribed"],
  ]);
});

/** The campaign's skipped deliveries as [subscriber id, reason], by subscriber ID. */
async function skippedOf(campaign: number): Promise<Array<[number, string]>> {
  const r = await f.json(`/api/campaigns/${campaign}/skipped`);
  expect(r.status).toBe(200);
  return asBody<Array<{ subscriber_id: number; reason: string }>>(r.body.data.results)
    .map((row): [number, string] => [row.subscriber_id, row.reason])
    .sort((x, y) => x[0] - y[0]);
}

test("pause, list edit and resume while a message is outstanding reaches the new audience", async () => {
  f = await runnerFixture({ hold: true });
  const before = await f.list("before");
  const after = await f.list("after");
  await f.member("s1@x.test", [before]);
  await f.member("s2@x.test", [before]);
  await f.member("s3@x.test", [after]);
  await f.member("s4@x.test", [after]);
  const c = await f.campaign({ name: "edit", subject: "Old", lists: [before] });
  f.control.grant = 1;
  await f.status(c.id, "running");
  f.start();
  await f.drive(() => f.pushes.length === 1);
  // Pause, replace the lists and resume before the outstanding message settles.
  expect((await f.status(c.id, "paused")).status).toBe(200);
  const edited = await f.json(`/api/campaigns/${c.id}`, "PUT", {
    name: "edit",
    subject: "New",
    lists: [after],
    content_type: c.content_type,
    body: c.body,
    messenger: c.messenger,
  });
  expect(edited.status).toBe(200);
  expect((await f.status(c.id, "running")).status).toBe(200);
  f.control.hold = false;
  f.pushes[0]!.settle();
  await f.until(c.id, "finished");
  // s2 left the audience before its turn; the replacement audience gets the new content.
  expect(recipientsOf()).toEqual(["s1@x.test", "s3@x.test", "s4@x.test"]);
  expect(f.pushes.slice(1).map((p) => p.message.subject)).toEqual(["New", "New"]);
  expect((await f.read(c.id)).sent).toBe(3);
});

test("a subscriber whose email changed after the claim is not sent the old address", async () => {
  f = await runnerFixture({ hold: true });
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const b = await f.member("b@x.test", [list]);
  const c = await f.campaign({ name: "id", subject: "s", lists: [list] });
  // The batch waits after its claim commits, before any push (B141: every recipient of a batch is
  // pushed in its granted slot at once), so the change lands between the claim and the push.
  let open!: () => void;
  f.control.gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const claimed = f.batchClaimed();
  await f.status(c.id, "running");
  f.start();
  await claimed;
  // b's message is claimed and waits; b moves to a new address and the old one is blocklisted.
  const moved = await f.json(`/api/subscribers/${b.id}`, "PUT", {
    email: "b2@x.test",
    name: "Ada Lovelace",
    status: "enabled",
    lists: [list],
    preconfirm_subscriptions: true,
  });
  expect(moved.status).toBe(200);
  const old = await f.subscriber("b@x.test", [], { status: "blocklisted" });
  expect(old.email).toBe("b@x.test");
  f.control.hold = false;
  open();
  await f.until(c.id, "finished");
  expect(recipientsOf()).toEqual(["a@x.test"]);
  // Resolved as not sent, and logged for a manual resend; never sent again.
  expect(f.runnerStore.lastDelivery(BigInt(b.id))).toBeNull();
  expect(f.errors.map(String).some((e) => e.includes(`subscriber ${b.id} changed`))).toBe(true);
  // B116 (D131): the skip names its reason, the same one a send skipped for identity carries.
  expect(await skippedOf(c.id)).toEqual([[b.id, "subscriber_unavailable"]]);
});

function capSends(minInterval: string) {
  return createSends({
    db: f.db,
    clock: f.clock,
    subscribers: f.owners.subscribers,
    rootUrl: () => "http://fixture.test",
    marketingPolicy: createMarketingPolicy({
      subscribers: f.owners.subscribers,
      lists: f.owners.lists,
      settings: () => ({
        rootUrl: "http://fixture.test",
        siteName: "Fixture",
        brand: {
          logoUrl: "",
          siteName: "Fixture",
          siteUrl: "",
          accent: "",
          font: "system-sans",
          header: "auto",
        },
        minInterval,
        unsubscribeHeader: true,
        allowBlocklist: false,
        individualTracking: false,
        disableTracking: false,
      }),
      campaignDeliveries: f.runnerStore,
    }),
  });
}

test("a batch still in flight holds the cap for messages sent late in the batch", async () => {
  f = await runnerFixture({ hold: true });
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const b = await f.member("b@x.test", [list]);
  await f.member("c@x.test", [list]);
  const c = await f.campaign({ name: "slow", subject: "s", lists: [list] });
  const sends = capSends("PT1M");
  try {
    await f.status(c.id, "running");
    f.start();
    const t0 = f.clock.now().getTime();
    // Each message takes 30 s of SMTP time: b goes out at about 60 s, c is still in flight.
    await f.drive(() => {
      for (const push of f.pushes) {
        if (f.clock.now().getTime() - push.at >= 30_000) {
          push.settle();
        }
      }
      return f.clock.now().getTime() - t0 >= 64_000;
    }, 1000);
    expect(f.pushes.map((p) => p.to)).toEqual(["a@x.test", "b@x.test", "c@x.test"]);
    expect(sends.marketingReason(BigInt(b.id), BigInt(list))).toBe("frequency_cap");
  } finally {
    sends.close();
  }
});

test("claims a stopped runner left on a cancelled campaign stop holding the cap at restart", async () => {
  f = await runnerFixture();
  const list = await f.list("l");
  const b = await f.member("b@x.test", [list]);
  const c = await f.campaign({ name: "gone", subject: "s", lists: [list] });
  await f.status(c.id, "running");
  expect((await f.status(c.id, "cancelled")).status).toBe(200);
  // The state a crash leaves: a committed claim with no outcome, and no runner alive.
  const claimedAt = new Date(f.clock.now().getTime()).toISOString();
  f.db.run(
    "INSERT INTO campaign_deliveries (campaign_id, subscriber_id, status, at) VALUES (?, ?, 'claimed', ?)",
    [c.id, b.id, claimedAt],
  );
  const sends = capSends("PT1S");
  try {
    expect(sends.marketingReason(BigInt(b.id), BigInt(list))).toBe("frequency_cap");
    f.start();
    f.clock.advance(2000);
    expect(sends.marketingReason(BigInt(b.id), BigInt(list))).toBeNull();
    expect(f.pushes.length).toBe(0);
    expect(f.errors.map(String).join("\n")).toContain("may not have received the campaign");
  } finally {
    sends.close();
  }
});

test("a runner whose heartbeat stalled keeps its campaign from a second pipe in the process", async () => {
  f = await runnerFixture({ hold: true });
  const c = await campaignOf(4);
  f.control.grant = 1;
  await f.status(c.id, "running");
  // The first runner's timers stall, as in a blocked event loop, so it misses its renewals.
  let resume!: () => void;
  const stalled = new Promise<void>((done) => {
    resume = done;
  });
  let stall = false;
  const stallable = {
    now: () => f.clock.now(),
    async sleep(ms: number, signal?: AbortSignal) {
      if (stall) {
        await stalled;
      }
      return f.clock.sleep(ms, signal);
    },
  };
  f.start(3000, stallable);
  await f.drive(() => f.pushes.length === 1);
  stall = true;
  // Well past the lease; a second runner in the same process scans meanwhile.
  f.start(3000);
  await f.drive(() => false, 500, 30).catch(() => {});
  expect(f.pushes.length).toBe(1);
  expect(f.maxInFlight).toBe(1);
  stall = false;
  resume();
  f.control.hold = false;
  f.pushes[0]!.settle();
  await f.until(c.id, "finished");
  expect(recipientsOf().length).toBe(4);
  expect(new Set(recipientsOf()).size).toBe(4);
  expect(f.maxInFlight).toBe(1);
});

test("tracked links personalized per subscriber do not accumulate across batches", async () => {
  // This test's own fixture. The module's `f` is replaced by the next test, and a wait that outlives
  // this test must keep driving this test's campaign, not the next one's.
  const fx = await runnerFixture({ hold: true });
  f = fx;
  const { heapStats } = await import("bun:jsc");
  const list = await fx.list("l");
  // 10 messages per batch: 6 batches. Each message carries 8 distinct tracked links of 7 KB: a template's
  // source is limited to 64 KB, so 8 links is as long as the links can be. The work of a wait is its messages
  // (one render and link registration each), so 60 messages instead of 160 is the cut.
  const count = 60;
  for (let i = 0; i < count; i++) {
    await fx.member(`p${String(i).padStart(4, "0")}@x.test`, [list]);
  }
  const pad = "x".repeat(7000);
  const links = Array.from(
    { length: 8 },
    (_, n) =>
      `{% capture u${n} %}https://example.test/${pad}/${n}/{{ subscriber.uuid }}{% endcapture %}` +
      `<a href="{{ u${n} | track_link }}">${n}</a>`,
  ).join("");
  const c = await fx.campaign({
    name: "links",
    subject: "s",
    lists: [list],
    body: links,
  });
  fx.control.grant = 10;
  await fx.status(c.id, "running");
  fx.start();
  const heap = () => {
    Bun.gc(true);
    return heapStats().heapSize;
  };
  // The first measurement is after the first batch (10 pushes), so most of the run's growth is inside the window.
  // The drive does not step the injected clock: nothing asserted here needs fake time, and every
  // wait below ends on the state it waits for, not on how long the host took to reach it.
  // Each push is settled once, when the wait first sees it. settle() does nothing after the first
  // call, and settling every push on every iteration kept a core busy for the length of the wait.
  let first = 0;
  let settled = 0;
  const done = () => {
    if (fx.pushes.length >= 10 && !first) {
      first = heap();
    }
    if (fx.pushes.length === count) {
      return true;
    }
    for (; settled < fx.pushes.length; settled++) {
      fx.pushes[settled]!.settle();
    }
    return false;
  };
  // The wait ends when every message is pushed, and fails when no push comes, however long all of them
  // take.
  await fx.drive(done, 0);
  const last = heap();
  // 50 messages after the first measurement, each with 8 links of about 7 KB: about 2.8 MB of URLs
  // (50 × 8 × 7 KB). A cache that kept them across batches grew the heap by about 3.2 MB in the
  // mutation run (PR #206 mutation table). The bound is 1 MiB, far below that growth.
  expect(last - first).toBeLessThan(1024 * 1024);
  fx.control.hold = false;
  for (const push of fx.pushes) {
    push.settle();
  }
  await fx.until(c.id, "finished");
  // Every link still redirects: campaign_links is the lasting record.
  const body = Buffer.from(fx.pushes.at(-1)!.message.body).toString();
  const link = /http:\/\/fixture\.test(\/link\/[^"]+)/.exec(body)![1]!;
  expect((await fx.request(link)).status).toBe(307);
});

test("a wait that never completes fails with the stuck state, not at the test timeout", async () => {
  f = await runnerFixture({ hold: true });
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const c = await f.campaign({ name: "stuck", subject: "s", lists: [list] });
  await f.status(c.id, "running");
  f.start();
  // The push is never settled, so the send stays pending and the condition never holds.
  const error = await f
    .drive(() => false, 10, 50)
    .then(
      () => "",
      (error_: unknown) => {
        expect(error_).toBeInstanceOf(Error);
        return error_ instanceof Error ? error_.message : String(error_);
      },
    );
  expect(error).toContain("condition not reached after 50 iterations");
  expect(error).toContain("pending sends 1");
  expect(error).toContain(`campaign ${c.id} status running`);
  expect(error).toContain("lease held");
});

test("a wait with no iteration limit ends at the CPU time it may use and names it", async () => {
  f = await runnerFixture({ hold: true });
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const c = await f.campaign({ name: "stuck wall", subject: "s", lists: [list] });
  await f.status(c.id, "running");
  f.start();
  // No iteration limit (undefined is none), so only the CPU time can end the
  // wait: 200 ms here instead of the default, which keeps the test fast.
  const error = await f
    .drive(() => false, 50, undefined, 200)
    .then(
      () => "",
      (error_: unknown) => {
        expect(error_).toBeInstanceOf(Error);
        return error_ instanceof Error ? error_.message : String(error_);
      },
    );
  expect(error).toContain("drive: spins, no progress in");
  expect(error).not.toContain("iteration limit");
  expect(error).toContain(`campaign ${c.id} status running`);
});

test("a due scheduled campaign sends its first batch on the first scan that finds it due", async () => {
  f = await runnerFixture();
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const sendAt = new Date(f.clock.now().getTime() + 60_000).toISOString();
  const c = await f.campaign({
    name: "s",
    subject: "s",
    lists: [list],
    send_at: sendAt,
  });
  await f.status(c.id, "scheduled");
  f.start();
  await f.drive(() => f.clock.now().getTime() >= Date.parse(sendAt) - 1000, 1000);
  expect(f.pushes.length).toBe(0);
  await f.drive(() => f.clock.now().getTime() >= Date.parse(sendAt), 100);
  // The clock stands still now: a first pickup that sent nothing would need the next scan, 5 s later.
  await f.drive(() => f.pushes.length > 0, 0);
});

/** The first message goes out while the clock stands still: without the wake it waits for the next scan. */
async function pushedByWake(requested: number) {
  await f.drive(() => f.pushes.length > 0, 0);
  expect(f.pushes[0]!.at).toBe(requested);
}

/** Starts an idle runner and lets 100 ms of injected time pass, so the next scan is 4.9 s away. */
async function idleRunner(): Promise<number> {
  f.start();
  const started = f.clock.now().getTime();
  await f.drive(() => f.clock.now().getTime() >= started + 100, 50);
  return f.clock.now().getTime();
}

test("a start wakes the runner: the first message goes out without waiting for the next scan", async () => {
  f = await runnerFixture();
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const c = await f.campaign({ name: "w", subject: "s", lists: [list] });
  await idleRunner();
  const requested = f.clock.now().getTime();
  expect((await f.status(c.id, "running")).status).toBe(200);
  await pushedByWake(requested);
});

test("a resume from paused wakes the runner", async () => {
  f = await runnerFixture();
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const c = await f.campaign({ name: "r", subject: "s", lists: [list] });
  expect((await f.status(c.id, "running")).status).toBe(200);
  expect((await f.status(c.id, "paused")).status).toBe(200);
  await idleRunner();
  expect(f.pushes.length).toBe(0);
  const requested = f.clock.now().getTime();
  expect((await f.status(c.id, "running")).status).toBe(200);
  await pushedByWake(requested);
});

test("a draft whose send_at has passed wakes the runner when it is scheduled", async () => {
  f = await runnerFixture();
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const sendAt = new Date(f.clock.now().getTime() + 60_000).toISOString();
  const c = await f.campaign({ name: "due", subject: "s", lists: [list], send_at: sendAt });
  await idleRunner();
  await f.drive(() => f.clock.now().getTime() > Date.parse(sendAt), 1000);
  expect(f.pushes.length).toBe(0);
  const requested = f.clock.now().getTime();
  expect((await f.status(c.id, "scheduled")).status).toBe(200);
  await pushedByWake(requested);
});

test("a schedule with a future send_at does not send before it is due, even after the wake", async () => {
  f = await runnerFixture();
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const sendAt = new Date(f.clock.now().getTime() + 60_000).toISOString();
  const c = await f.campaign({ name: "later", subject: "s", lists: [list], send_at: sendAt });
  await idleRunner();
  expect((await f.status(c.id, "scheduled")).status).toBe(200);
  await f.drive(() => f.clock.now().getTime() >= Date.parse(sendAt) - 1000, 1000);
  expect(f.pushes.length).toBe(0);
  await f.drive(() => f.pushes.length > 0, 100, 200);
  expect(f.pushes[0]!.at).toBeGreaterThanOrEqual(Date.parse(sendAt));
});

test("a failing wake is logged and does not change the status response", async () => {
  f = await runnerFixture();
  const list = await f.list("l");
  await f.member("a@x.test", [list]);
  const c = await f.campaign({ name: "wf", subject: "s", lists: [list] });
  f.runnerWake.current = () => {
    throw new Error("wake failed in test");
  };
  const response = await f.status(c.id, "running");
  expect(response.status).toBe(200);
  expect(response.body.data.status).toBe("running");
  expect(f.errors.some((e) => e instanceof Error && e.message === "wake failed in test")).toBe(
    true,
  );
});

async function staleSetup() {
  f = await runnerFixture();
  const list = await f.list("l");
  const subs = [];
  for (const email of ["a@x.test", "b@x.test"]) {
    subs.push(await f.member(email, [list]));
  }
  const c = await f.campaign({ name: "stale", subject: "s", lists: [list] });
  await f.status(c.id, "running");
  const now = f.clock.now().toISOString();
  const until = new Date(f.clock.now().getTime() + 30_000).toISOString();
  const held = f.runnerStore.acquire(BigInt(c.id), "A", until, now)!;
  expect(held).not.toBeNull();
  const id = BigInt(c.id);
  for (const s of subs) {
    expect(f.runnerStore.claim(id, BigInt(s.id), now)).toBe(true);
  }
  // The lease passes to another holder.
  f.db.run("UPDATE campaigns SET runner_lease = 'B' WHERE id = ?", [c.id]);
  return { id, subs, now, held };
}
const deliveries = (id: bigint) =>
  f.db
    .query("SELECT subscriber_id, status FROM campaign_deliveries WHERE campaign_id = ? ORDER BY 1")
    .all(id);

test("a runner that lost its lease writes no cursor, count or delivery change", async () => {
  const { id, subs, now } = await staleSetup();
  const before = f.runnerStore.state(id)!;
  const sub = BigInt(subs[0]!.id);
  f.runnerStore.advance(id, "A", 99n, now);
  f.runnerStore.addSent(id, "A", 2, now);
  f.runnerStore.settle(id, "A", sub, "sent", now);
  f.runnerStore.unclaim(id, "A", sub);
  expect(f.runnerStore.state(id)!.last_subscriber_id).toBe(before.last_subscriber_id);
  const sent = asBody<{ sent: bigint }>(
    f.db.query("SELECT sent FROM campaigns WHERE id = ?").get(id),
  );
  expect(sent.sent).toBe(0n);
  expect(deliveries(id).map((d) => asBody<{ status: string }>(d).status)).toEqual([
    "claimed",
    "claimed",
  ]);
});

test("a runner cannot settle or unclaim a delivery that is no longer claimed", async () => {
  const { id, subs, now } = await staleSetup();
  f.db.run("UPDATE campaigns SET runner_lease = 'A' WHERE id = ?", [Number(id)]);
  const sub = BigInt(subs[0]!.id);
  f.runnerStore.settle(id, "A", sub, "sent", now);
  expect(deliveries(id).map((d) => asBody<{ status: string }>(d).status)).toEqual([
    "sent",
    "claimed",
  ]);
  f.runnerStore.settle(id, "A", sub, "failed", now);
  f.runnerStore.unclaim(id, "A", sub);
  expect(deliveries(id).map((d) => asBody<{ status: string }>(d).status)).toEqual([
    "sent",
    "claimed",
  ]);
});

test("the runner's own pause does not stop a campaign paused and resumed since", async () => {
  const { id, held } = await staleSetup();
  f.db.run("UPDATE campaigns SET runner_lease = 'A' WHERE id = ?", [Number(id)]);
  expect((await f.status(Number(id), "paused")).status).toBe(200);
  expect((await f.status(Number(id), "running")).status).toBe(200);
  const now = f.clock.now().toISOString();
  f.runnerStore.pause(id, "A", held.runner_generation, now);
  expect((await f.read(Number(id))).status).toBe("running");
  const current = f.runnerStore.state(id)!;
  f.runnerStore.pause(id, "A", current.runner_generation, now);
  expect((await f.read(Number(id))).status).toBe("paused");
});

// B23: the two lease-loss drop branches, through the loop on the injected clock.
const farFuture = () => new Date(f.clock.now().getTime() + 3_600_000).toISOString();
const stealLease = (id: number) =>
  f.db.run("UPDATE campaigns SET runner_lease = 'B', runner_lease_until = ? WHERE id = ?", [
    farFuture(),
    id,
  ]);
const sentOf = (id: number) =>
  asBody<{ sent: bigint }>(f.db.query("SELECT sent FROM campaigns WHERE id = ?").get(id)).sent;
const statuses = (id: number) =>
  asBody<Array<{ status: string }>>(
    f.db
      .query("SELECT status FROM campaign_deliveries WHERE campaign_id = ? ORDER BY subscriber_id")
      .all(id),
  ).map((d) => d.status);

test("a runner that loses its lease between batches stops sending and writes nothing more", async () => {
  f = await runnerFixture();
  const c = await campaignOf(4);
  f.control.grant = 2;
  await f.status(c.id, "running");
  f.start(3000);
  await f.drive(() => sentOf(c.id) === 2n);
  stealLease(c.id);
  const cursor = f.runnerStore.state(BigInt(c.id))!.last_subscriber_id;
  // Well past the scan interval and the lease: the second holder's lease still stands.
  await f.drive(() => false, 500, 40).catch(() => {});
  expect(f.pushes.length).toBe(2);
  expect(sentOf(c.id)).toBe(2n);
  expect(f.runnerStore.state(BigInt(c.id))!.last_subscriber_id).toBe(cursor);
  expect(statuses(c.id)).toEqual(["sent", "sent"]);
  // Once the other holder's lease ends, the runner resumes with the rest; nobody is sent twice.
  f.clock.advance(3_600_001);
  await f.until(c.id, "finished");
  expect(recipientsOf()).toEqual(["s0000@x.test", "s0001@x.test", "s0002@x.test", "s0003@x.test"]);
});

test("a runner that loses its lease mid-batch writes nothing, and no one is sent twice", async () => {
  f = await runnerFixture({ hold: true });
  const c = await campaignOf(4);
  f.control.grant = 2;
  await f.status(c.id, "running");
  f.start(3000);
  await f.drive(() => f.pushes.length === 2);
  stealLease(c.id);
  f.control.hold = false;
  for (const push of f.pushes) {
    push.settle();
  }
  await f.drive(() => false, 500, 40).catch(() => {});
  // The stale batch wrote no count and no settlement; its claims stay for the next holder.
  expect(f.pushes.length).toBe(2);
  expect(sentOf(c.id)).toBe(0n);
  expect(statuses(c.id)).toEqual(["claimed", "claimed"]);
  f.clock.advance(3_600_001);
  await f.until(c.id, "finished");
  // The two already sent are abandoned as unknown, never resent; the rest are sent once.
  expect(recipientsOf()).toEqual(["s0000@x.test", "s0001@x.test", "s0002@x.test", "s0003@x.test"]);
  expect(statuses(c.id)).toEqual(["unknown", "unknown", "sent", "sent"]);
});

test("cursor rewind across an active campaign_wait_queue row preserves backoff and wait attempts", async () => {
  f = await runnerFixture({ hold: true });
  const list = await f.list("l");
  const subLo = await f.member("lo@x.test", [list]);
  const subHi = await f.member("hi@x.test", [list]);
  const c = await f.campaign({ name: "wait-rewind", subject: "s", lists: [list] });
  await f.status(c.id, "running");
  f.start();

  // Batch 1 claims both subscribers. `subHi` hits wait-timeout (attempt 1, backoff 1 s) while
  // `subLo` ends not-started and rewinds `campaigns.last_subscriber_id` before `subLo`.
  await f.drive(() => f.pushes.length === 2, 0);
  const firstLo = f.pushes.find((p) => p.to === "lo@x.test")!;
  const firstHi = f.pushes.find((p) => p.to === "hi@x.test")!;
  const waitStarted = f.clock.now().getTime();
  firstHi.settle("proven-not-accepted", "wait-timeout");
  firstLo.settle("proven-not-accepted", "not-started");

  // Before `subHi`'s 1 s backoff expires, the rewound cursor resumes from `subLo`: only `subLo`
  // is pushed; `subHi` stays owned by `campaign_wait_queue` until its `next_attempt_at`.
  await f.drive(() => f.pushes.length >= 3, 50);
  expect(f.pushes.length).toBe(3);
  expect(f.clock.now().getTime() - waitStarted).toBeLessThan(1000);
  expect(f.pushes[2]!.to).toBe("lo@x.test");
  f.pushes[2]!.settle("accepted");

  // Advance to just before 1 s and verify `subHi` is still waiting.
  await f.drive(() => f.clock.now().getTime() >= waitStarted + 900, 100);
  expect(f.pushes.filter((p) => p.to === "hi@x.test").length).toBe(1);

  // Drive `subHi` through its remaining 4 wait-timeout attempts (1 s, 2 s, 4 s, 8 s backoffs):
  // the 5th attempt hits MAX_WAIT_ATTEMPTS and fails permanently with `connection_wait_timeout`.
  for (let attempt = 2; attempt <= 5; attempt++) {
    await f.drive(() => f.pushes.filter((p) => p.to === "hi@x.test").length === attempt, 250);
    const push = f.pushes.filter((p) => p.to === "hi@x.test")[attempt - 1]!;
    push.settle("proven-not-accepted", "wait-timeout");
  }

  await f.until(c.id, "finished");
  expect(f.pushes.filter((p) => p.to === "lo@x.test").length).toBe(2);
  expect(f.pushes.filter((p) => p.to === "hi@x.test").length).toBe(5);
  expect(sentOf(c.id)).toBe(1n);
  const rows = asBody<Array<{ subscriber_id: bigint; status: string; reason: string | null }>>(
    f.db
      .query(
        "SELECT subscriber_id, status, reason FROM campaign_deliveries WHERE campaign_id = ? ORDER BY subscriber_id",
      )
      .all(c.id),
  );
  expect(rows).toEqual([
    { subscriber_id: BigInt(subLo.id), status: "sent", reason: null },
    { subscriber_id: BigInt(subHi.id), status: "failed", reason: "connection_wait_timeout" },
  ]);
  const waitRows = asBody<{ n: bigint }>(
    f.db.query("SELECT count(*) AS n FROM campaign_wait_queue WHERE campaign_id = ?").get(c.id),
  );
  expect(waitRows.n).toBe(0n);
});

test("cursor rewind across a waiting subscriber leaves no stale campaign_wait_queue row on success", async () => {
  f = await runnerFixture({ hold: true });
  const list = await f.list("l");
  await f.member("lo@x.test", [list]);
  await f.member("hi@x.test", [list]);
  const c = await f.campaign({ name: "wait-rewind-ok", subject: "s", lists: [list] });
  await f.status(c.id, "running");
  f.start();

  await f.drive(() => f.pushes.length === 2, 0);
  f.pushes.find((p) => p.to === "hi@x.test")!.settle("proven-not-accepted", "wait-timeout");
  f.pushes.find((p) => p.to === "lo@x.test")!.settle("proven-not-accepted", "not-started");

  await f.drive(() => f.pushes.length >= 3, 50);
  expect(f.pushes.length).toBe(3);
  expect(f.pushes[2]!.to).toBe("lo@x.test");
  f.pushes[2]!.settle("accepted");

  await f.drive(() => f.pushes.filter((p) => p.to === "hi@x.test").length === 2, 250);
  f.pushes.filter((p) => p.to === "hi@x.test")[1]!.settle("accepted");

  await f.until(c.id, "finished");
  expect(sentOf(c.id)).toBe(2n);
  const waitRows = asBody<{ n: bigint }>(
    f.db.query("SELECT count(*) AS n FROM campaign_wait_queue WHERE campaign_id = ?").get(c.id),
  );
  expect(waitRows.n).toBe(0n);
});
