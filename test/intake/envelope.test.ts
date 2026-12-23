import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { INSTANCE_DATABASE, PROJECT_DATABASE, projectDirectory } from "@/projects/layout";
import { holdRecord, placeRestoreHold, releaseRestoreHold } from "@/settings/hold";
import {
  fixture,
  message,
  minute,
  other,
  prefix,
  team,
  unknown,
  unrouted,
} from "@/test/intake/fixture";
import { deleteProject } from "@/test/projects/lifecycle-fixture";
import { readJson } from "@/test/read-body";

let f: Awaited<ReturnType<typeof fixture>>;
const kept = "/api/instance/inbox/kept";
const rejection = { dmarcVerdict: { status: "FAIL" }, dmarcPolicy: "reject" } as const;
const day = 1440 * minute;
const get = "GET inbound/notice";
const remove = "DELETE inbound/notice";
const original = message("notice", "Cc: " + other + "\r\n");

function copies(slug: string) {
  const box = f.project(slug);
  try {
    return (["inbox", "spam"] as const).flatMap((view) =>
      box.threads({ view }).threads.flatMap((t) =>
        box.thread(t.uuid)!.messages.map((m) => ({
          view,
          uuid: m.uuid,
          auth: box.body(m.uuid).auth_json,
        })),
      ),
    );
  } finally {
    box.db.close();
  }
}
async function keptCount() {
  return (await readJson<{ data: Array<unknown> }>(await f.call("GET", kept))).data.length;
}
async function waiting(reason = "notice") {
  return (await (await f.call("GET", "/api/instance/inbox/waiting")).text()).includes(reason);
}
beforeEach(async () => {
  f = await fixture(false);
  await f.set("s3_keep_days", 30);
});
afterEach(() => f.close());

for (const state of ["pending", "waiting", "missing", "unrouted", "kept", "delivered"] as const) {
  test("a signed envelope and verdict supersede the sweep while " + state, async () => {
    const finished = state === "delivered" || state === "kept";
    const raw = finished
      ? message("notice")
      : state === "unrouted"
        ? message("notice").replace(team, unknown)
        : original;
    if (state === "pending" || state === "missing") {
      f.s3.errors.set(get, "stall");
    }
    if (state === "waiting") {
      f.s3.errors.set(get, "AccessDenied");
    }
    if (state === "delivered") {
      await f.set("s3_keep_days", 0);
      f.s3.errors.set(remove, "AccessDenied");
    }
    f.s3.put("notice", raw, 80);
    await f.set("enabled", true);
    await f.wait(() => f.s3.calls.includes(get));
    if (state === "missing") {
      f.s3.objects.delete(prefix + "notice");
      f.s3.release(get);
      await f.wait(async () => (await f.live.logs()).includes("notice disappeared"));
    }
    if (state === "waiting") {
      await f.wait(() => waiting("Retrying"));
    }
    if (state === "unrouted") {
      await f.wait(async () => (await f.list()).length === 1);
    }
    if (state === "kept") {
      await f.wait(async () => (await keptCount()) === 1);
    }
    if (state === "delivered") {
      await f.wait(async () => (await f.live.logs()).includes("s3:DeleteObject"));
    }
    f.s3.errors.clear();
    expect(await f.notify("notice", [other], rejection)).toBe(200);
    if (state === "pending") {
      f.s3.release(get);
    }
    if (state === "missing") {
      await f.restart();
      f.s3.put("notice", raw, 80);
      f.clock.advance(6 * minute);
    }
    await f.wait(() => copies("alpha").length === 1);
    expect(copies("alpha")).toMatchObject([
      { view: "spam", auth: expect.stringContaining("reject") },
    ]);
    expect(copies("main")).toHaveLength(finished ? 1 : 0);
    if (state === "delivered") {
      await f.wait(() => !f.s3.has("notice"));
    } else {
      await f.wait(async () => (await keptCount()) === 1);
    }
    expect(await f.list()).toEqual([]);
  });
}

for (const days of [0, 30]) {
  test(
    "a signed envelope that completes a partial sweep commits before cleanup at " + days + " days",
    async () => {
      await f.set("s3_keep_days", days);
      const alpha = f.project("alpha");
      placeRestoreHold(alpha.db, f.clock.now().toISOString());
      alpha.db.close();
      f.s3.put("notice", original, 80);
      await f.set("enabled", true);
      await f.wait(() => waiting("Retrying"));
      expect(copies("main")).toHaveLength(1);
      const db = f.instanceDb();
      db.run(`CREATE TRIGGER full BEFORE UPDATE ON inbox_intake WHEN NEW.state IN ('delivered','kept')
     BEGIN SELECT RAISE(ABORT,'disk full'); END`);
      expect(await f.notify("notice", [team])).toBe(200);
      await f.wait(() => f.s3.calls.filter((c) => c === get).length === 2);
      await f.restart(() => {
        expect(f.s3.calls).not.toContain(remove);
        db.run("DROP TRIGGER full");
        db.close();
      });
      f.clock.advance(10 * minute);
      if (days) {
        await f.wait(async () => (await keptCount()) === 1);
        expect(f.s3.calls).not.toContain(remove);
        f.clock.advance(days * day);
      }
      await f.wait(() => !f.s3.has("notice"));
      await f.restart();
      expect(f.s3.calls.filter((c) => c === remove)).toHaveLength(1);
      expect(copies("main")).toHaveLength(1);
      expect(copies("alpha")).toHaveLength(0);
      expect(await waiting()).toBe(false);
    },
  );
}

test("a sweep reuses the signed rejection after an instance rollback, a new signed delivery can be good", async () => {
  await f.set("enabled", true);
  const root = f.live.dataDir;
  const snapshot = join(root, "before");
  const db = f.instanceDb();
  db.run("VACUUM INTO ?", [snapshot]);
  db.close();
  f.s3.put("notice");
  expect(await f.notify("notice", [team], rejection)).toBe(200);
  await f.wait(async () => (await keptCount()) === 1);
  const first = copies("main");
  expect(first).toMatchObject([{ view: "spam", auth: expect.stringContaining("reject") }]);
  await f.restart(() => {
    copyFileSync(snapshot, join(root, INSTANCE_DATABASE));
    f.clock.advance(80 * minute);
  });
  await f.wait(async () => (await keptCount()) === 1);
  expect(copies("main")).toEqual(first);
  f.s3.put("good", message("notice"));
  expect(await f.notify("good")).toBe(200);
  await f.wait(async () => (await keptCount()) === 2);
  expect(copies("main")).toEqual([expect.objectContaining({ view: "inbox" }), ...first]);
});

test("increasing retention after a failed immediate delete protects a rolled-back mailbox", async () => {
  const root = f.live.dataDir;
  const snapshot = join(root, "before");
  const main = f.project();
  main.db.run("VACUUM INTO ?", [snapshot]);
  main.db.close();
  await f.set("s3_keep_days", 0);
  await f.set("enabled", true);
  f.s3.errors.set(remove, "AccessDenied");
  f.s3.put("notice");
  expect(await f.notify("notice")).toBe(200);
  await f.wait(async () => (await f.live.logs()).includes("s3:DeleteObject"));
  await f.set("s3_keep_days", 30);
  await f.wait(async () => (await keptCount()) === 1);
  f.s3.errors.clear();
  await f.restart(() =>
    copyFileSync(snapshot, join(projectDirectory(root, "main"), PROJECT_DATABASE)),
  );
  expect(copies("main")).toHaveLength(0);
  f.clock.advance(30 * day);
  await f.wait(() => !f.s3.has("notice"));
  expect(copies("main")).toHaveLength(1);
});

function shuffle<T>(events: Array<T>, seed: number) {
  for (let i = events.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    const j = Math.floor((seed / 2 ** 32) * (i + 1));
    [events[i], events[j]] = [events[j]!, events[i]!];
  }
  return events;
}

for (let seed = 1; seed <= 12; seed++) {
  const order = shuffle(
    [
      "sweep",
      "notice",
      "missing",
      "return",
      "restore instance",
      "restore project",
      "restart",
      "release",
      "expiry",
      "repair",
      "repair",
      "sweep",
    ],
    Math.imul(seed, 2_654_435_761),
  );
  test(
    "intake safety seed " + seed + " — " + order.join(", "),
    async () => {
      const root = f.live.dataDir;
      const instance = join(root, "instance-before");
      const project = join(root, "project-before");
      const both = seed % 2 === 0;
      const rolledBack = seed % 3 === 0 ? "alpha" : "main";
      const snapshot = f.project(rolledBack);
      snapshot.db.run("VACUUM INTO ?", [project]);
      snapshot.db.close();
      const alpha = f.project("alpha");
      placeRestoreHold(alpha.db, f.clock.now().toISOString());
      alpha.db.close();
      await f.set("enabled", true);
      const db = f.instanceDb();
      db.run("VACUUM INTO ?", [instance]);
      db.close();
      const put = () => f.s3.put("notice", original, 80);
      const release = () => {
        const store = f.project("alpha");
        const hold = holdRecord(store.db);
        if (hold && !hold.releasedAt) {
          releaseRestoreHold(store.db, hold, f.clock.now().toISOString());
        }
        store.db.close();
      };
      let signed = false;
      let allowed = new Set<string>();
      const removals: Array<{ main: number; alpha: number; both: boolean }> = [];
      f.s3.onDelete = () => {
        removals.push({
          main: copies("main").length,
          alpha: copies("alpha").length,
          both: !signed || both,
        });
      };
      // Keep failed deletes retryable while injecting further restores.
      f.s3.errors.set(remove, "AccessDenied");
      if (seed % 4 !== 0) {
        put();
        f.clock.advance(6 * minute);
        await f.wait(() => waiting("Retrying"));
        expect(copies("main")).toHaveLength(1);
      }
      const sign = async () => {
        expect(await f.notify("notice", both ? [team, other] : [team], rejection)).toBe(200);
        signed = true;
        allowed = new Set(copies("alpha").map((m) => m.uuid));
      };
      const check = () => {
        const main = copies("main");
        const peer = copies("alpha");
        expect(main.length).toBeLessThanOrEqual(1);
        expect(peer.length).toBeLessThanOrEqual(1);
        if (signed && !both) {
          expect(peer.every((m) => allowed.has(m.uuid))).toBe(true);
        }
      };
      for (const action of order) {
        switch (action) {
          case "notice":
            await sign();
            break;
          case "sweep":
            f.clock.advance(80 * minute);
            break;
          case "missing":
            f.s3.objects.delete(prefix + "notice");
            break;
          case "return":
            put();
            break;
          case "release":
            await f.restart(release);
            break;
          case "restart":
            await f.restart();
            break;
          case "restore instance":
            await f.restart(() => {
              copyFileSync(instance, join(root, INSTANCE_DATABASE));
              signed = false;
            });
            break;
          case "restore project":
            await f.restart(() =>
              copyFileSync(project, join(projectDirectory(root, rolledBack), PROJECT_DATABASE)),
            );
            break;
          case "repair":
            expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
            break;
          case "expiry":
            await f.set("s3_keep_days", 0);
            break;
        }
        await keptCount();
        check();
      }
      put();
      if (!signed) {
        await sign();
      }
      await f.restart(release);
      f.s3.errors.clear();
      await f.set("s3_keep_days", 0);
      f.clock.advance(80 * minute);
      await f.wait(() => !f.s3.has("notice"));
      check();
      expect(removals.length).toBeGreaterThan(0);
      for (const attempt of removals) {
        expect(attempt.main).toBe(1);
        if (attempt.both) {
          expect(attempt.alpha).toBe(1);
        }
      }
    },
    30_000,
  );
}

const boxes = (slug: string) => "/api/instance/inbox/projects/" + slug + "/mailboxes";
const box = async (slug: string) => {
  const response = await f.call("GET", boxes(slug));
  const { data } = await readJson<{ data: Array<{ uuid: string }> }>(response);
  return boxes(slug) + "/" + data[0]!.uuid;
};
const save = async (method: string, path: string, body: unknown) => {
  const response = await f.call(method, path, body);
  expect(response.status, await response.text()).toBe(200);
};

const changes = [
  "move alias",
  "recreate mailbox",
  "fall through",
  "delete project",
  "new catch-all",
  "new address",
];
for (const [index, change] of changes.entries()) {
  const seed = index + 13;
  const order = shuffle(
    ["restore instance", "change", "restart", "expiry", "sweep"],
    Math.imul(seed, 2_654_435_761),
  );
  // Restoring a registry that still points to a deleted project's directory cannot boot.
  if (change === "delete project" && order.indexOf("change") < order.indexOf("restore instance")) {
    order.reverse();
  }
  test(
    "intake safety seed " + seed + " — " + change + " — " + order.join(", "),
    async () => {
      const alias = "alias@example.com";
      const recipient =
        change === "move alias"
          ? "alias+tag@example.com"
          : change.startsWith("new")
            ? unknown
            : other;
      const raw = message("notice").replace(team, recipient);
      const root = f.live.dataDir;
      const before = join(root, "instance-before");
      await f.set("enabled", true);
      const db = f.instanceDb();
      db.run("VACUUM INTO ?", [before]);
      db.close();
      if (!change.startsWith("new")) {
        f.s3.put("notice", raw);
        expect(await f.notify("notice", [recipient])).toBe(200);
        await f.wait(async () => (await keptCount()) === 1);
        expect(copies("alpha")).toHaveLength(1);
      }
      f.s3.errors.set(remove, "AccessDenied");
      f.clock.advance(minute);
      for (const action of order) {
        if (action === "change") {
          if (change === "delete project") {
            expect((await deleteProject(f.live, "alpha")).status).toBe(200);
          } else {
            if (change === "move alias") {
              await save("PUT", await box("alpha"), { aliases: [] });
              await save("PUT", await box("main"), {
                aliases: [{ address: alias, display_name: "Alias" }],
              });
            } else if (change === "new catch-all") {
              await save("POST", boxes("main"), {
                address: "receiving@example.org",
                catch_all_domain: "example.org",
              });
            } else if (change === "new address") {
              await save("POST", boxes("main"), { address: recipient });
            } else {
              expect(
                (await f.call("DELETE", (await box("alpha")) + "?delete_mail=true")).status,
              ).toBe(204);
              if (change === "recreate mailbox") {
                await save("POST", boxes("main"), { address: recipient });
              }
            }
          }
        } else if (action === "restore instance") {
          await f.restart(() => copyFileSync(before, join(root, INSTANCE_DATABASE)));
        } else if (action === "restart") {
          await f.restart();
        } else if (action === "expiry") {
          await f.set("s3_keep_days", 0);
        } else {
          f.clock.advance(6 * minute);
        }
        expect(copies("main")).toHaveLength(0);
      }
      if (change.startsWith("new")) {
        f.s3.put("notice", raw, 80);
      }
      f.s3.errors.clear();
      f.s3.calls.length = 0;
      f.clock.advance(80 * minute);
      await f.wait(async () => (await f.list()).length === 1 || !f.s3.has("notice"));
      const [row] = await f.list();
      expect(row).toMatchObject({
        recipients: [recipient],
        reason: expect.stringContaining("ownership changed"),
      });
      await f.restart();
      await f.set("s3_keep_days", 0);
      f.clock.advance(80 * minute);
      expect(await f.list()).toEqual([row!]);
      expect(copies("main")).toHaveLength(0);
      expect(f.s3.calls).not.toContain(remove);
      const discard = seed % 2 === 0;
      const response = await f.call(discard ? "DELETE" : "POST", unrouted + "/" + row!.id);
      expect(response.status).toBe(discard ? 204 : 200);
      await f.wait(() => !f.s3.has("notice"));
      expect(copies("main")).toHaveLength(discard ? 0 : 1);
    },
    30_000,
  );
}

test("a display name edit keeps ownership, adding a missing address to an existing unrouted row still delivers", async () => {
  const main = f.project();
  main.saveMailbox({ display_name: "Team" }, main.mailboxes()[0]!.uuid);
  f.s3.put("notice", message("notice"), 80);
  f.s3.put("unknown", message("unknown").replace(team, unknown), 80);
  await f.set("enabled", true);
  await f.wait(async () => (await keptCount()) === 1 && (await f.list()).length === 1);
  expect(copies("main")).toHaveLength(1);
  main.saveMailbox({ address: unknown });
  main.db.close();
  await f.restart();
  await f.wait(async () => (await keptCount()) === 2);
  expect(copies("main")).toHaveLength(2);
});
