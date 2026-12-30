// B193c: campaign failed and unknown counts, paged reader listings, permissions, and project isolation.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInstance } from "@/projects/instance";
import { serveRouted } from "@/server/server";
import { runnerFixture } from "@/test/campaigns/runner/fixture";
import { adminCredentials, api, createApiUser, logIn } from "@/test/projects/fixture";
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { asBody } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";

type Fixture = Awaited<ReturnType<typeof runnerFixture>>;
let current: Fixture | undefined;

async function open(options?: Parameters<typeof runnerFixture>[0]) {
  current = await runnerFixture(options);
  return current;
}

afterEach(async () => {
  await current?.close();
  current = undefined;
});

async function apiUser(
  f: Fixture,
  username: string,
  permissions: Array<string>,
  lists?: Array<{ id: number; permissions: Array<string> }>,
) {
  const userRole = await f.json("/api/roles/users", "POST", {
    name: `${username}-role`,
    permissions,
  });
  expect(userRole.status).toBe(200);
  let listRoleId: number | null = null;
  if (lists) {
    const listRole = await f.json("/api/roles/lists", "POST", {
      name: `${username}-list-role`,
      lists,
    });
    expect(listRole.status).toBe(200);
    listRoleId = asBody<number>(listRole.body.data.id);
  }
  const user = await f.json("/api/users", "POST", {
    username,
    name: username,
    type: "api",
    status: "enabled",
    user_role_id: userRole.body.data.id,
    list_role_id: listRoleId,
  });
  expect(user.status).toBe(200);
  return {
    authorization: `Basic ${btoa(`${user.body.data.username}:${user.body.data.password}`)}`,
  };
}

describe("B193c: failed and unknown campaign deliveries", () => {
  test("counts sent, failed, unknown, and skipped accurately when finished and pages readers with distinct reasons", async () => {
    const f = await open({ hold: true });
    const list = await f.list("readers");
    const sent1 = await f.subscriber("sent1@example.test", [list]);
    const sent2 = await f.subscriber("sent2@example.test", [list]);
    const refused1 = await f.subscriber("refused1@example.test", [list]);
    const refused2 = await f.subscriber("refused2@example.test", [list]);
    const waited = await f.subscriber("waited@example.test", [list]);
    const unknown1 = await f.subscriber("unknown1@example.test", [list]);
    const unknown2 = await f.subscriber("unknown2@example.test", [list]);
    const skipped = await f.subscriber("skipped@example.test", [list]);

    const c = await f.campaign({
      name: "B193c mixed outcomes",
      subject: "Mixed",
      lists: [list],
      content_type: "plain",
      body: "Hello {{ subscriber.email }}",
    });

    let releaseGate!: () => void;
    f.control.gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const waiting = f.batchClaimed();
    await f.json(`/api/campaigns/${c.id}/status`, "PUT", { status: "running" });
    f.start();
    await waiting;
    // The whole batch is claimed; unsubscribe the skipped reader before push.
    expect(
      (
        await f.json("/api/subscribers/lists", "PUT", {
          ids: [skipped.id],
          action: "unsubscribe",
          target_list_ids: [list],
        })
      ).status,
    ).toBe(200);
    f.control.gate = null;
    releaseGate();

    const settled = new Set<number>();
    const settlePushes = () => {
      for (let i = 0; i < f.pushes.length; i++) {
        if (settled.has(i)) {
          continue;
        }
        settled.add(i);
        const push = f.pushes[i]!;
        if (push.to === sent1.email || push.to === sent2.email) {
          push.settle("accepted", "smtp-complete");
        } else if (push.to === refused1.email || push.to === refused2.email) {
          push.settle("proven-not-accepted", "recipients");
        } else if (push.to === waited.email) {
          push.settle("proven-not-accepted", "wait-timeout");
        } else if (push.to === unknown1.email || push.to === unknown2.email) {
          push.settle("ambiguous", "unknown");
        }
      }
    };

    await f.drive(async () => {
      settlePushes();
      return (await f.read(c.id)).status === "finished";
    }, 500);

    // Single campaign read (finished).
    const detail = await f.json(`/api/campaigns/${c.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data).toMatchObject({
      id: c.id,
      status: "finished",
      to_send: 8,
      sent: 2,
      failed: 3,
      unknown: 2,
    });

    // Campaign list read.
    const listed = await f.json("/api/campaigns?no_body=true");
    expect(listed.status).toBe(200);
    const listedRows = asBody<Array<{ id: number }>>(listed.body.data.results);
    const listedRow = listedRows.find((item) => item.id === c.id);
    expect(listedRow).toMatchObject({
      id: c.id,
      status: "finished",
      to_send: 8,
      sent: 2,
      failed: 3,
      unknown: 2,
    });

    // Failed readers: paged, sorted by subscriber_id, with reasons distinguishing refusal from wait timeout.
    const failedPage1 = await f.json(`/api/campaigns/${c.id}/failed?page=1&per_page=2`);
    expect(failedPage1.status).toBe(200);
    expect(failedPage1.body.data.total).toBe(3);
    expect(failedPage1.body.data.page).toBe(1);
    expect(failedPage1.body.data.per_page).toBe(2);
    expect(failedPage1.body.data.results).toEqual([
      {
        subscriber_id: refused1.id,
        subscriber_email: refused1.email,
        status: "failed",
        reason: "not_accepted",
        at: expect.any(String),
      },
      {
        subscriber_id: refused2.id,
        subscriber_email: refused2.email,
        status: "failed",
        reason: "not_accepted",
        at: expect.any(String),
      },
    ]);

    const failedPage2 = await f.json(`/api/campaigns/${c.id}/failed?page=2&per_page=2`);
    expect(failedPage2.status).toBe(200);
    expect(failedPage2.body.data.total).toBe(3);
    expect(failedPage2.body.data.page).toBe(2);
    expect(failedPage2.body.data.results).toEqual([
      {
        subscriber_id: waited.id,
        subscriber_email: waited.email,
        status: "failed",
        reason: "connection_wait_timeout",
        at: expect.any(String),
      },
    ]);

    const failedPage3 = await f.json(`/api/campaigns/${c.id}/failed?page=3&per_page=2`);
    expect(failedPage3.status).toBe(200);
    expect(failedPage3.body.data.total).toBe(3);
    expect(failedPage3.body.data.results).toEqual([]);

    // Unknown readers: paged, sorted by subscriber_id, never counted as failed.
    const unknownPage1 = await f.json(`/api/campaigns/${c.id}/unknown?page=1&per_page=1`);
    expect(unknownPage1.status).toBe(200);
    expect(unknownPage1.body.data.total).toBe(2);
    expect(unknownPage1.body.data.page).toBe(1);
    expect(unknownPage1.body.data.per_page).toBe(1);
    expect(unknownPage1.body.data.results).toEqual([
      {
        subscriber_id: unknown1.id,
        subscriber_email: unknown1.email,
        status: "unknown",
        reason: null,
        at: expect.any(String),
      },
    ]);

    const unknownPage2 = await f.json(`/api/campaigns/${c.id}/unknown?page=2&per_page=1`);
    expect(unknownPage2.status).toBe(200);
    expect(unknownPage2.body.data.total).toBe(2);
    expect(unknownPage2.body.data.results).toEqual([
      {
        subscriber_id: unknown2.id,
        subscriber_email: unknown2.email,
        status: "unknown",
        reason: null,
        at: expect.any(String),
      },
    ]);

    // Skipped readers remain on /skipped only and are not counted as failed.
    const skippedPage = await f.json(`/api/campaigns/${c.id}/skipped`);
    expect(skippedPage.status).toBe(200);
    expect(skippedPage.body.data.total).toBe(1);
    expect(skippedPage.body.data.results).toEqual([
      {
        subscriber_id: skipped.id,
        status: "skipped",
        reason: "unsubscribed",
        at: expect.any(String),
      },
    ]);

    // Invalid paging parameters are refused with 400.
    for (const bad of [
      `/api/campaigns/${c.id}/failed?page=0`,
      `/api/campaigns/${c.id}/failed?per_page=101`,
      `/api/campaigns/${c.id}/unknown?page=abc`,
      `/api/campaigns/${c.id}/unknown?per_page=0`,
    ]) {
      expect((await f.json(bad)).status).toBe(400);
    }
  });

  test("running stats include live failed and unknown counts while sending", async () => {
    const f = await open({ hold: true });
    f.control.grant = 2;
    const list = await f.list("live");
    const first = await f.subscriber("live1@example.test", [list]);
    const second = await f.subscriber("live2@example.test", [list]);
    await f.subscriber("live3@example.test", [list]);

    const c = await f.campaign({
      name: "Live stats",
      subject: "Live",
      lists: [list],
      content_type: "plain",
      body: "Hi",
    });

    f.start();
    await f.json(`/api/campaigns/${c.id}/status`, "PUT", { status: "running" });

    // Wait for first batch (2 recipients) to be pushed, settle 1 failed + 1 unknown.
    await f.drive(() => f.pushes.length >= 2);
    for (const push of f.pushes) {
      if (push.to === first.email) {
        push.settle("proven-not-accepted", "recipients");
      } else if (push.to === second.email) {
        push.settle("ambiguous", "unknown");
      }
    }
    // Wait for second batch (3rd recipient) to be pushed and held so campaign stays running.
    await f.drive(() => f.pushes.length >= 3);

    const stats = await f.json("/api/campaigns/running/stats");
    expect(stats.status).toBe(200);
    expect(stats.body.data).toEqual([
      expect.objectContaining({
        id: c.id,
        status: "running",
        to_send: 3,
        sent: 0,
        failed: 1,
        unknown: 1,
      }),
    ]);

    f.pushes[2]!.settle("accepted", "smtp-complete");
    await f.drive(async () => (await f.read(c.id)).status === "finished");
  });

  test("enforces campaign permissions and subscriber read scope on addresses", async () => {
    const f = await open({ hold: true });
    const listA = await f.list("List A");
    const listB = await f.list("List B");
    const subA = await f.subscriber("only-a@example.test", [listA]);
    const subB = await f.subscriber("only-b@example.test", [listB]);
    const unkA = await f.subscriber("unk-a@example.test", [listA]);
    const unkB = await f.subscriber("unk-b@example.test", [listB]);

    const c = await f.campaign({
      name: "Scoped campaign",
      subject: "Scoped",
      lists: [listA, listB],
      content_type: "plain",
      body: "Hello",
    });
    const listBOnlyCampaign = await f.campaign({
      name: "B only campaign",
      subject: "B only",
      lists: [listB],
      content_type: "plain",
      body: "Hello",
    });

    f.start();
    await f.json(`/api/campaigns/${c.id}/status`, "PUT", { status: "running" });
    await f.drive(() => f.pushes.length >= 4);
    for (const push of f.pushes) {
      if (push.to === subA.email || push.to === subB.email) {
        push.settle("proven-not-accepted", "recipients");
      } else {
        push.settle("ambiguous", "unknown");
      }
    }
    await f.drive(async () => (await f.read(c.id)).status === "finished");

    // 1. Unauthenticated caller sees nothing.
    expect((await f.json(`/api/campaigns/${c.id}/failed`, "GET", undefined, {})).status).toBe(403);
    expect((await f.json(`/api/campaigns/${c.id}/unknown`, "GET", undefined, {})).status).toBe(403);

    // 2. User without campaign permissions sees neither readers nor addresses.
    const subsOnly = await apiUser(f, "subs-only", ["subscribers:get_all", "lists:get_all"]);
    expect((await f.json(`/api/campaigns/${c.id}/failed`, "GET", undefined, subsOnly)).status).toBe(
      403,
    );
    expect(
      (await f.json(`/api/campaigns/${c.id}/unknown`, "GET", undefined, subsOnly)).status,
    ).toBe(403);

    // 3. User with campaign access but WITHOUT subscriber read permission gets rows with NO addresses.
    const campOnly = await apiUser(f, "camp-only", ["campaigns:get_all"]);
    const campOnlyFailed = await f.json(
      `/api/campaigns/${c.id}/failed`,
      "GET",
      undefined,
      campOnly,
    );
    expect(campOnlyFailed.status).toBe(200);
    expect(campOnlyFailed.body.data.total).toBe(2);
    for (const row of campOnlyFailed.body.data.results) {
      expect(row).not.toHaveProperty("subscriber_email");
    }
    const campOnlyUnknown = await f.json(
      `/api/campaigns/${c.id}/unknown`,
      "GET",
      undefined,
      campOnly,
    );
    expect(campOnlyUnknown.status).toBe(200);
    expect(campOnlyUnknown.body.data.total).toBe(2);
    for (const row of campOnlyUnknown.body.data.results) {
      expect(row).not.toHaveProperty("subscriber_email");
    }

    // 4. List-scoped user (List A only): refused on List-B-only campaign, and on A+B campaign sees
    // addresses ONLY for List A subscribers (never List B subscribers).
    const listAReader = await apiUser(
      f,
      "list-a-reader",
      ["campaigns:get", "subscribers:get"],
      [{ id: listA, permissions: ["list:get"] }],
    );
    expect(
      (await f.json(`/api/campaigns/${listBOnlyCampaign.id}/failed`, "GET", undefined, listAReader))
        .status,
    ).toBe(403);
    expect(
      (
        await f.json(
          `/api/campaigns/${listBOnlyCampaign.id}/unknown`,
          "GET",
          undefined,
          listAReader,
        )
      ).status,
    ).toBe(403);
    // Scoped user cannot probe missing campaign IDs either (403 before 400).
    expect(
      (await f.json("/api/campaigns/999999/failed", "GET", undefined, listAReader)).status,
    ).toBe(403);

    const scopedFailed = await f.json(
      `/api/campaigns/${c.id}/failed`,
      "GET",
      undefined,
      listAReader,
    );
    expect(scopedFailed.status).toBe(200);
    expect(scopedFailed.body.data.results).toEqual([
      {
        subscriber_id: subA.id,
        subscriber_email: subA.email,
        status: "failed",
        reason: "not_accepted",
        at: expect.any(String),
      },
      {
        subscriber_id: subB.id,
        status: "failed",
        reason: "not_accepted",
        at: expect.any(String),
      },
    ]);

    const scopedUnknown = await f.json(
      `/api/campaigns/${c.id}/unknown`,
      "GET",
      undefined,
      listAReader,
    );
    expect(scopedUnknown.status).toBe(200);
    expect(scopedUnknown.body.data.results).toEqual([
      {
        subscriber_id: unkA.id,
        subscriber_email: unkA.email,
        status: "unknown",
        reason: null,
        at: expect.any(String),
      },
      {
        subscriber_id: unkB.id,
        status: "unknown",
        reason: null,
        at: expect.any(String),
      },
    ]);

    // 5. D103: subscribers:get_all without list scope still omits list-bound subscriber addresses.
    const bareSubsAll = await apiUser(f, "bare-subs-all", [
      "campaigns:get_all",
      "subscribers:get_all",
    ]);
    const bareFailed = await f.json(`/api/campaigns/${c.id}/failed`, "GET", undefined, bareSubsAll);
    expect(bareFailed.status).toBe(200);
    for (const row of bareFailed.body.data.results) {
      expect(row).not.toHaveProperty("subscriber_email");
    }

    // 6. Missing campaign for Super Admin returns 400 not_found.
    const missing = await f.json("/api/campaigns/999999/failed");
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe("not_found");
  });

  test("another project's user sees nothing of this project's failed or unknown readers", async () => {
    const PRIMARY = "127.0.0.1";
    const ALPHA = "alpha.example.test";
    const clock = new TestClock();
    const admin = await adminCredentials();
    const dataDir = await mkdtemp(join(tmpdir(), "iglo-email-b193c-iso-"));
    registerLegacyPrimary(dataDir);
    const instance = await openInstance(
      {
        dataDir,
        rootUrl: "http://127.0.0.1",
        listen: { host: "127.0.0.1", port: 0 },
        seed: { admin: { user: admin.user, password: admin.password } },
      },
      clock,
    );
    await instance.add({ slug: "alpha", name: "Alpha", hostname: ALPHA });
    const server = serveRouted({ host: "127.0.0.1", port: 0 }, (incoming, peer) =>
      instance.dispatch(incoming, peer),
    );
    instance.attach(server);
    const port = server.port!;
    try {
      const primaryKey = await createApiUser(
        port,
        PRIMARY,
        await logIn(port, PRIMARY, admin),
        "primary-api",
      );
      const alphaKey = await createApiUser(
        port,
        ALPHA,
        await logIn(port, ALPHA, admin),
        "alpha-api",
      );

      // Create list, subscriber, and campaign in Primary.
      const list = JSON.parse(
        (
          await api(port, PRIMARY, primaryKey, "POST", "/api/lists", {
            name: "Primary news",
            type: "public",
            optin: "single",
          })
        ).text,
      ).data;
      const sub = JSON.parse(
        (
          await api(port, PRIMARY, primaryKey, "POST", "/api/subscribers", {
            email: "primary-reader@example.test",
            name: "Primary Reader",
            lists: [list.id],
          })
        ).text,
      ).data;
      const camp = JSON.parse(
        (
          await api(port, PRIMARY, primaryKey, "POST", "/api/campaigns", {
            name: "Primary Campaign",
            subject: "Hello",
            lists: [list.id],
            content_type: "plain",
            body: "Hi",
          })
        ).text,
      ).data;

      // Primary sees its own campaign (0 failed/unknown).
      expect(
        (await api(port, PRIMARY, primaryKey, "GET", `/api/campaigns/${camp.id}/failed`)).status,
      ).toBe(200);

      // Alpha's API key against Primary's host is refused (403).
      expect(
        (await api(port, PRIMARY, alphaKey, "GET", `/api/campaigns/${camp.id}/failed`)).status,
      ).toBe(403);
      expect(
        (await api(port, PRIMARY, alphaKey, "GET", `/api/campaigns/${camp.id}/unknown`)).status,
      ).toBe(403);

      // Alpha's API key against Alpha's host does not see Primary's campaign (400 not_found).
      expect(
        (await api(port, ALPHA, alphaKey, "GET", `/api/campaigns/${camp.id}/failed`)).status,
      ).toBe(400);
      expect(
        (await api(port, ALPHA, alphaKey, "GET", `/api/campaigns/${camp.id}/unknown`)).status,
      ).toBe(400);
      expect(sub.id).toBeGreaterThan(0);
    } finally {
      instance.stop();
      await server.stop(true);
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
