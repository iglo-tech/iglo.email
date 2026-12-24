import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { holdRecord, placeRestoreHold, releaseRestoreHold } from "@/settings/hold";
import { INSTANCE_DATABASE, PROJECT_DATABASE, projectDirectory } from "@/projects/layout";
import {
  fixture,
  minute,
  message,
  other,
  team,
  unknown,
  unrouted,
  shuffle,
} from "@/test/intake/fixture";
import { createProject, deleteProject } from "@/test/projects/lifecycle-fixture";
import { readJson } from "@/test/read-body";

let f: Awaited<ReturnType<typeof fixture>>;
const kept = "/api/instance/inbox/kept";
const remove = "DELETE inbound/notice";

beforeEach(async () => {
  f = await fixture(false);
  await f.set("s3_keep_days", 30);
});
afterEach(() => f.close());

function copies(slug: string) {
  const store = f.project(slug);
  try {
    return store.mailboxes().reduce((n, m) => n + m.thread_count, 0);
  } finally {
    store.db.close();
  }
}
async function keptCount() {
  return (await readJson<{ data: Array<unknown> }>(await f.call("GET", kept))).data.length;
}
const boxes = (slug: string) => "/api/instance/inbox/projects/" + slug + "/mailboxes";
const box = async (slug: string) => {
  const response = await f.call("GET", boxes(slug));
  expect(response.status).toBe(200);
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
        expect(copies("alpha")).toBe(1);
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
        expect(copies("main")).toBe(0);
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
        reason: expect.stringContaining("ownership may have changed"),
      });
      await f.restart();
      await f.set("s3_keep_days", 0);
      f.clock.advance(80 * minute);
      expect(await f.list()).toEqual([row!]);
      expect(copies("main")).toBe(0);
      expect(f.s3.calls).not.toContain(remove);
      const discard = seed % 2 === 0;
      const response = await f.call(discard ? "DELETE" : "POST", unrouted + "/" + row!.id);
      expect(response.status).toBe(discard ? 204 : 200);
      await f.wait(() => !f.s3.has("notice"));
      expect(copies("main")).toBe(discard ? 0 : 1);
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
  expect(copies("main")).toBe(1);
  main.saveMailbox({ address: unknown });
  main.db.close();
  await f.restart();
  await f.wait(async () => (await keptCount()) === 2);
  expect(copies("main")).toBe(2);
});

for (const [index, owner] of ["exact", "exact and trace", "tagged base", "catch-all"].entries()) {
  const seed = index + 19;
  const order = shuffle(
    ["restart", "retry while unowned", "sweep", "keep zero"],
    Math.imul(seed, 2_654_435_761),
  );
  test(
    "intake safety seed " + seed + " — " + owner + " ownership gap — " + order.join(", "),
    async () => {
      const tagged = owner === "tagged base";
      const recipient = tagged ? "new+tag@example.org" : unknown;
      const trace =
        owner === "exact and trace"
          ? "Received: from sender.example.net by inbound-smtp.eu-west-1.amazonaws.com with SMTP id notice for <" +
            recipient +
            ">; Fri, 2 Jan 2026 01:00:00 +0000\r\n"
          : "";
      const raw = message("notice", trace).replace(team, recipient);
      const root = f.live.dataDir;
      const before = join(root, "before");
      await f.set("enabled", true);
      const old = await box("alpha");
      await save(
        "PUT",
        old,
        owner === "catch-all"
          ? { catch_all_domain: "example.org" }
          : { aliases: [{ address: unknown, display_name: "Receiving" }] },
      );
      f.clock.advance(minute);
      const db = f.instanceDb();
      db.run("VACUUM INTO ?", [before]);
      db.close();
      f.s3.put("notice", raw);
      expect(await f.notify("notice", [recipient])).toBe(200);
      await f.wait(async () => (await keptCount()) === 1);
      expect(copies("alpha")).toBe(1);
      f.clock.advance(minute);
      expect((await f.call("DELETE", old + "?delete_mail=true")).status).toBe(204);
      await f.restart(() => {
        copyFileSync(before, join(root, INSTANCE_DATABASE));
        f.clock.advance(80 * minute);
      });
      await f.wait(async () => (await f.list()).length === 1);
      const [row] = await f.list();
      expect(row).toMatchObject({
        recipients: [recipient],
        reason: expect.stringContaining("ownership may have changed"),
      });
      const path = unrouted + "/" + row!.id;
      for (const action of order) {
        if (action === "restart") {
          await f.restart();
        } else if (action === "retry while unowned") {
          expect(await (await f.call("POST", path)).json()).toMatchObject({
            data: { delivered: false },
          });
        } else if (action === "keep zero") {
          await f.set("s3_keep_days", 0);
        } else {
          f.clock.advance(80 * minute);
        }
        expect(await f.list()).toEqual([row!]);
      }
      await save("POST", boxes("main"), { address: unknown });
      await f.restart();
      f.clock.advance(80 * minute);
      expect(await f.list()).toEqual([row!]);
      expect(copies("main")).toBe(0);
      expect(f.s3.calls).not.toContain(remove);
      expect(await (await f.call("POST", path)).json()).toMatchObject({
        data: { delivered: true },
      });
      await f.wait(() => !f.s3.has("notice"));
      expect(copies("main")).toBe(1);
    },
    30_000,
  );
}

for (const repair of [false, true]) {
  test(
    (repair ? "repair" : "automatic retry") +
      " checks changes after discovery, including a former catch-all",
    async () => {
      const raw = repair
        ? message("notice", "Cc: " + unknown + "\r\n")
        : message("notice").replace(team, unknown);
      f.s3.put("notice", raw, 80);
      await f.set("enabled", true);
      await f.wait(async () =>
        repair ? (await keptCount()) === 1 : (await f.list()).length === 1,
      );
      f.clock.advance(minute);
      const alpha = f.project("alpha");
      const id = alpha.mailboxes()[0]!.uuid;
      alpha.saveMailbox({ catch_all_domain: "example.org" }, id);
      f.clock.advance(minute);
      alpha.saveMailbox({ catch_all_domain: null }, id);
      alpha.db.close();
      f.clock.advance(minute);
      await save("POST", boxes("main"), { address: unknown });
      if (repair) {
        expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
      }
      const expected = repair ? 1 : 0;
      await f.wait(async () => !!(await f.list())[0]?.reason || copies("main") > expected);
      expect(copies("main")).toBe(expected);
      expect((await f.list())[0]?.recipients).toEqual([unknown]);
      expect(await (await f.call("GET", "/admin/instance/projects")).text()).toContain(
        "1 message is waiting for you to decide where it goes.",
      );
      await f.set("s3_keep_days", 0);
      await f.restart();
      expect((await f.list())[0]?.reason).toContain("ownership may have changed");
      expect(f.s3.calls).not.toContain(remove);
    },
  );
}

test("project deletion preserves a release that predates the original", async () => {
  await f.set("enabled", true);
  const old = await box("alpha");
  await save("PUT", old, { aliases: [{ address: unknown, display_name: "Receiving" }] });
  await save("PUT", old, { aliases: [] });
  f.clock.advance(minute);
  f.s3.put("notice", message("notice").replace(team, unknown));
  f.clock.advance(minute);
  expect((await deleteProject(f.live, "alpha")).status).toBe(200);
  f.clock.advance(80 * minute);
  await f.wait(async () => (await f.list()).length === 1);
  expect((await f.list())[0]?.reason).toBeFalsy();
  f.clock.advance(minute);
  await save("POST", boxes("main"), { address: unknown });
  await f.wait(async () => (await keptCount()) === 1);
  expect(copies("main")).toBe(1);
});

for (const delay of [2000, 18 * 60 * minute]) {
  for (const first of ["sweep", "notice"]) {
    test(`a signed Bcc moved before S3 wrote the original (${delay} ms delay, ${first} first)`, async () => {
      const alias = "alias@example.com";
      await f.set("enabled", true);
      const timestamp = f.clock.now().toISOString();
      const signed = delay === 2000 ? { timestamp } : { mailTimestamp: timestamp };
      f.clock.advance(1000);
      await save("PUT", await box("alpha"), { aliases: [] });
      await save("POST", boxes("main"), { address: alias });
      await f.set("enabled", false);
      f.clock.advance(delay - 1000);
      f.s3.put("notice", message("notice").replace(team, other));
      if (first === "sweep") {
        f.clock.advance(76 * minute);
      }
      await f.set("enabled", true);
      if (first === "sweep") {
        await f.wait(async () => (await keptCount()) === 1);
        expect(copies("alpha")).toBe(1);
      }
      expect(await f.notify("notice", [other, alias], signed)).toBe(200);
      await f.wait(async () => (await f.list()).length === 1 || copies("main") !== 0);
      expect((await f.list())[0]).toMatchObject({
        recipients: [alias],
        received_at: timestamp,
        reason: expect.stringContaining("ownership may have changed"),
      });
      expect(copies("main")).toBe(0);
      expect(copies("alpha")).toBe(1);
      expect(await f.notify("notice", [other, alias], signed)).toBe(200);
      await f.restart();
      expect((await f.list())[0]?.received_at).toBe(timestamp);
      expect(copies("main")).toBe(0);
    });
  }
}

test("late signed Bcc after a sweep still checks who owned the address at receipt", async () => {
  await f.set("enabled", true);
  const old = await box("alpha");
  await save("PUT", old, { aliases: [{ address: unknown, display_name: "Receiving" }] });
  f.clock.advance(minute);
  f.s3.put("notice");
  f.clock.advance(minute);
  await save("PUT", old, { aliases: [] });
  f.clock.advance(80 * minute);
  await f.wait(async () => (await keptCount()) === 1);
  f.clock.advance(minute);
  await save("POST", boxes("main"), { address: unknown });
  expect(await f.notify("notice", [team, unknown])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1 || copies("main") > 1);
  expect((await f.list())[0]).toMatchObject({
    recipients: [unknown],
    reason: expect.stringContaining("ownership may have changed"),
  });
  expect(copies("main")).toBe(1);
  await f.set("s3_keep_days", 0);
  await f.restart();
  expect(f.s3.calls).not.toContain(remove);
});

for (const rollback of [true, false]) {
  test(
    "discarding a moved Cc cannot delete the only copy after a failed repair of " +
      (rollback ? "a rolled-back mailbox" : "a missing raw file"),
    async () => {
      const root = f.live.dataDir;
      const before = join(root, "before");
      const main = f.project();
      if (rollback) {
        main.db.run("VACUUM INTO ?", [before]);
      }
      main.db.close();
      await createProject(f.live, { slug: "beta", name: "Beta", hostname: "beta.example.com" });
      const raw = message("notice", "Cc: " + unknown + "\r\n");
      f.s3.put("notice", raw, 80);
      await f.set("enabled", true);
      await f.wait(async () => (await keptCount()) === 1);
      expect(copies("main")).toBe(1);
      f.clock.advance(minute);
      const old = await box("alpha");
      await save("PUT", old, { aliases: [{ address: unknown, display_name: "Receiving" }] });
      await save("PUT", old, { aliases: [] });
      await save("POST", boxes("beta"), { address: unknown });
      const directory = projectDirectory(root, "main");
      if (!rollback) {
        const store = f.project();
        await store.files.discard(readdirSync(join(directory, "inbox")));
        store.db.close();
      }
      await f.restart(() => {
        if (rollback) {
          copyFileSync(before, join(directory, PROJECT_DATABASE));
        }
        const store = f.project();
        placeRestoreHold(store.db, f.clock.now().toISOString());
        store.db.close();
      });
      expect(copies("main")).toBe(rollback ? 0 : 1);
      expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
      await f.wait(async () => !!(await f.list())[0]?.reason);
      const [row] = await f.list();
      const logs = await f.live.logs();
      await f.restart();
      expect(await f.list()).toEqual([row!]);
      expect((await f.call("DELETE", unrouted + "/" + row!.id)).status).toBe(204);
      await f.wait(
        async () => !f.s3.has("notice") || (await f.live.logs()).includes("stays in S3"),
      );
      expect(f.s3.has("notice")).toBe(true);
      expect(f.s3.calls).not.toContain(remove);
      expect(row?.recipients).toEqual([unknown]);
      expect(row?.reason).toContain("ownership may have changed");
      expect(row?.reason).toContain("repair failed");
      expect(row?.reason).toContain("main");
      expect(logs).toContain("SES notice repair failed");
      expect(logs).not.toContain(unknown);
      expect(copies("beta")).toBe(0);
      await f.restart(() => {
        const store = f.project();
        releaseRestoreHold(store.db, holdRecord(store.db)!, f.clock.now().toISOString());
        store.db.close();
      });
      await f.wait(() => !f.s3.has("notice"));
      expect(copies("main")).toBe(1);
      expect(copies("beta")).toBe(0);
      const restored = f.project();
      try {
        const thread = restored.unread(1).threads[0]!;
        const copy = restored.thread(thread.uuid)!.messages[0]!;
        expect(await new Response(restored.raw(copy.uuid)).text()).toBe(raw);
      } finally {
        restored.db.close();
      }
    },
    30_000,
  );
}
