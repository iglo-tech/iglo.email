// B191b (D207): project /admin/deliverability, instance /admin/instance/deliverability, and the
// five ses.* fields on /admin/instance/settings.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { adminCredentials, logIn, request } from "@/test/projects/fixture";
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

setDefaultTimeout(30_000);

let f: SesFixture;
let projectCookie = "";

beforeAll(async () => {
  f = await sesFixture();
  const admin = await adminCredentials();
  const session = await logIn(f.port, PRIMARY, admin);
  projectCookie = session.cookie;
});

afterAll(async () => {
  await f?.close();
});

const at = () => f.clock.now().toISOString();
const messageOf = (uuid: string) => `<${uuid}@127.0.0.1>`;

test("project /admin/deliverability renders the dashboard shell and sidebar link", async () => {
  const res = await request(f.port, PRIMARY, "/admin/deliverability", {
    headers: { cookie: projectCookie },
  });
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain('data-testid="reputation-card"');
  expect(html).toContain('data-testid="deliverability-kpis"');
  expect(html).toContain('data-testid="deliverability-domains"');
  expect(html).toContain('data-testid="deliverability-messages"');
  expect(html).toContain('data-testid="deliverability-recipient"');
  expect(html).toContain('data-testid="deliverability-problems"');
  expect(html).toContain('data-testid="deliverability-export"');
  expect(html).toContain("/admin/deliverability");
  expect(html).toContain("deliverability.js");
});

test("project /admin/deliverability refuses list-role users with 403 and hides the sidebar link", async () => {
  const list = await f.call(PRIMARY, "POST", "/api/lists", {
    name: "Scoped List",
    type: "private",
    optin: "single",
  });
  const userRole = await f.call(PRIMARY, "POST", "/api/roles/users", {
    name: "Deliverability Scoped",
    permissions: ["bounces:get"],
  });
  const listRole = await f.call(PRIMARY, "POST", "/api/roles/lists", {
    name: "Deliverability One List",
    lists: [{ id: list.body.data.id, permissions: ["list:get"] }],
  });
  const created = await f.call(PRIMARY, "POST", "/api/users", {
    username: "scoped-ui",
    name: "Scoped UI",
    email: "scoped-ui@example.test",
    type: "user",
    status: "enabled",
    password_login: true,
    password: "scoped-password-1",
    password2: "scoped-password-1",
    user_role_id: userRole.body.data.id,
    list_role_id: listRole.body.data.id,
  });
  expect(created.status).toBe(200);
  const scopedSession = await logIn(f.port, PRIMARY, {
    user: "scoped-ui",
    password: "scoped-password-1",
  });
  const scopedCookie = scopedSession.cookie;
  const denied = await request(f.port, PRIMARY, "/admin/deliverability", {
    headers: { cookie: scopedCookie },
  });
  expect(denied.status).toBe(403);
  const home = await request(f.port, PRIMARY, "/admin", {
    headers: { cookie: scopedCookie },
  });
  expect(home.status).toBe(200);
  expect(await home.text()).not.toContain("/admin/deliverability");
});

test("instance /admin/instance/deliverability renders account gauges, per-project breakdown, and stale warning", async () => {
  const instanceCookie = f.operator.cookie;
  const empty = await request(f.port, PRIMARY, "/admin/instance/deliverability", {
    headers: { cookie: instanceCookie },
  });
  expect(empty.status).toBe(200);
  const emptyHtml = await empty.text();
  expect(emptyHtml).toContain('data-testid="instance-ingestion-none"');
  expect(emptyHtml).toContain('data-testid="instance-low-volume"');

  // Seed 110 messages in alpha with 6 hard bounces (5.45% -> Under review).
  const fan = (
    await f.call(ALPHA, "POST", "/api/subscribers", {
      email: "dash-fan@gmail.test",
      name: "Fan",
      status: "enabled",
    })
  ).body.data.uuid;
  const campaign = seedCampaign(f, "alpha");
  for (let i = 0; i < 110; i++) {
    const to = `u${i}@outlook.test`;
    const messageId = `<${campaign}.${fan}@${ALPHA}>`;
    await f.notify(sesEvent(f, "Send", { sesId: `ses-dash-${i}`, messageId, to }));
    if (i < 6) {
      await f.notify(
        sesEvent(f, "Bounce", {
          sesId: `ses-dash-${i}`,
          messageId,
          to,
          extra: hardBounce(to, at()),
        }),
      );
    }
  }
  const send = seedSend(f, "main", "ok@gmail.test");
  await f.notify(
    sesEvent(f, "Send", {
      sesId: "ses-dash-main",
      messageId: messageOf(send),
      to: "ok@gmail.test",
    }),
  );

  const populated = await request(f.port, PRIMARY, "/admin/instance/deliverability", {
    headers: { cookie: instanceCookie },
  });
  expect(populated.status).toBe(200);
  const html = await populated.text();
  expect(html).toContain('data-testid="instance-ingestion-fresh"');
  expect(html).not.toContain('data-testid="instance-low-volume"');
  expect(html).toContain("Under review");
  expect(html).toContain("Alpha");
  expect(html).toContain("/admin/instance/open/alpha?next=%2Fadmin%2Fdeliverability");

  // Advance clock past ses.events_stale_hours (24h) -> stale warning renders.
  f.clock.advance(25 * 3_600_000);
  const stale = await request(f.port, PRIMARY, "/admin/instance/deliverability", {
    headers: { cookie: instanceCookie },
  });
  expect(stale.status).toBe(200);
  expect(await stale.text()).toContain('data-testid="instance-ingestion-stale"');
});

test("instance /admin/instance/settings renders all five ses.* deliverability fields", async () => {
  const res = await request(f.port, PRIMARY, "/admin/instance/settings", {
    headers: { cookie: f.operator.cookie },
  });
  expect(res.status).toBe(200);
  const html = await res.text();
  for (const key of [
    "ses.cost_per_1000",
    "ses.warning_bounce_rate",
    "ses.warning_complaint_rate",
    "ses.events_stale_hours",
    "ses.events_retention_days",
  ]) {
    expect(html).toContain(`name="${key}"`);
  }
});
