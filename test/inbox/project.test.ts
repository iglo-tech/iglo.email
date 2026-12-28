import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { openDatabase } from "@/db/connection";
import { productionMigrations, runMigrations } from "@/db/migrations";
import { createRoles, permissions } from "@/roles/roles";
import { createListReferences } from "@/lists/references";
import { projectDirectory } from "@/projects/layout";
import { openLifecycle, deleteProject, createProject } from "@/test/projects/lifecycle-fixture";
import { waitWall } from "@/test/wait";
import { TestClock } from "@/test/server/fixture";
import { InboxStore } from "@/inbox/store";

test("0041 roles upgrade on project start, repeated migration preserves custom roles", async () => {
  const clock = new TestClock();
  const f = await openLifecycle(clock, {
    before(root) {
      const dir = projectDirectory(root, "main");
      const db = openDatabase(dir);
      runMigrations(db, dir, clock, productionMigrations.slice(0, 41));
      const lists = createListReferences(db);
      const roles = createRoles(db, lists);
      roles.createUserRole(
        "Super Admin",
        permissions.filter((p) => !p.startsWith("inbox:")),
        clock.now().toISOString(),
      );
      roles.createUserRole("Support", ["lists:get_all"], clock.now().toISOString());
      roles.close();
      lists.close();
      db.close();
    },
  });
  try {
    expect(f.instance.healthy()).toBe(true);
    for (const path of [
      "/_/inbox/",
      "/webhooks/service/ses/inbound",
      "/api/instance/inbox/projects/main/threads",
    ]) {
      expect((await f.call(path.startsWith("/webhooks") ? "POST" : "GET", path)).status).toBe(404);
    }
    await f.call("PUT", "/api/instance/settings/inbox.enabled", true);
    expect((await f.call("GET", "/api/instance/inbox/projects/main/threads")).status).toBe(200);
    await f.close(true);
    const dir = projectDirectory(f.dataDir, "main");
    const db = openDatabase(dir);
    db.run("PRAGMA user_version=41");
    runMigrations(db, dir, clock, productionMigrations);
    const lists = createListReferences(db);
    const roles = createRoles(db, lists);
    expect(roles.userRole(1n)?.permissions).toEqual([...permissions]);
    expect(roles.userRole(2n)?.permissions).toEqual(["lists:get_all"]);
    roles.close();
    lists.close();
    db.close();
  } finally {
    await f.close();
  }
});

test("0042 fills each missing inbox grant without duplicating an existing one", async () => {
  const clock = new TestClock();
  for (const grant of permissions.filter((p) => p.startsWith("inbox:"))) {
    const f = await openLifecycle(clock, {
      before(root) {
        const dir = projectDirectory(root, "main");
        const db = openDatabase(dir);
        runMigrations(db, dir, clock, productionMigrations.slice(0, 41));
        const lists = createListReferences(db);
        const roles = createRoles(db, lists);
        roles.createUserRole(
          "Super Admin",
          permissions.filter((p) => !p.startsWith("inbox:") || p === grant),
          clock.now().toISOString(),
        );
        runMigrations(db, dir, clock, productionMigrations);
        db.run("PRAGMA user_version=41");
        runMigrations(db, dir, clock, productionMigrations);
        try {
          expect(roles.primordial(clock.now().toISOString())).toBe(1n);
        } finally {
          roles.close();
          lists.close();
          db.close();
        }
      },
    });
    await f.close();
  }
});

test("project isolation and a cut delivery fails without recreating the deleted directory", async () => {
  const clock = new TestClock();
  const f = await openLifecycle(clock);
  await createProject(f, { slug: "other", name: "Other", hostname: "other.example.com" });
  await f.call("PUT", "/api/instance/settings/inbox.enabled", true);
  await f.close(true);
  const dir = projectDirectory(f.dataDir, "other");
  const db = openDatabase(dir);
  const mailbox = new InboxStore(db, dir, clock).saveMailbox({
    address: "team@example.org",
    catch_all_domain: "example.net",
  }).uuid;
  db.close();
  const live = await openLifecycle(clock, { dataDir: f.dataDir });
  try {
    const projects = live.instance.inboxes();
    const other = projects.find((p) => p.slug === "other")!;
    const main = projects.find((p) => p.slug === "main")!;
    expect(main.mailboxFor("team@example.org")).toBeNull();
    expect(live.instance.heldElsewhere("main", "team@example.org", false)).toBe(true);
    expect(live.instance.heldElsewhere("other", "team@example.org", false)).toBe(false);
    expect(live.instance.heldElsewhere("main", "example.net", true)).toBe(true);
    expect(live.instance.heldElsewhere("main", "any@example.net", false)).toBe(false);
    const signedOut = '{"message":"invalid session","code":"invalid_credentials"}\n';
    for (const [path, onInstance] of [
      ["/api/instance/inbox/summary", signedOut],
      ["/api/instance/push/key", signedOut],
      ["/api/instance/inbox/projects/main/threads", signedOut],
    ] as const) {
      const onHost = (host: string) =>
        live.instance.dispatch(
          new Request("http://" + host + path, { headers: { host } }),
          "127.0.0.1",
        );
      expect(await (await onHost("127.0.0.1")).text()).toBe(onInstance);
      expect(await (await onHost("other.example.com")).text()).toContain("unknown endpoint");
    }
    await other.deliver(Buffer.from("Subject: test\r\n\r\nhello"), { mailbox });
    expect(main.unread(1).threads).toHaveLength(0);
    expect(other.unread(1).threads).toHaveLength(1);
    const held = Promise.withResolvers<ArrayBuffer>();
    class Paused extends Blob {
      override arrayBuffer() {
        return held.promise;
      }
    }
    const result = other.deliver(new Paused(), { mailbox });
    const removal = deleteProject(live, "other");
    await waitWall(() => !live.instance.projects().some((p) => p.slug === "other"));
    expect(
      await other.deliver(new Blob(), { mailbox }).catch((error: unknown) => error),
    ).toMatchObject({ status: 503 });
    clock.advance(5000);
    expect((await removal).status).toBe(200);
    held.resolve(new TextEncoder().encode("Subject: late\r\n\r\nbody").buffer);
    expect(await result.catch((error: unknown) => error)).toMatchObject({ status: 503 });
    expect(
      await other.deliver(new Blob(), { mailbox }).catch((error: unknown) => error),
    ).toMatchObject({
      status: 503,
    });
    expect(existsSync(dir)).toBe(false);
  } finally {
    await live.close();
  }
});

test("a role named Super Admin without the reserved id gains no permissions", async () => {
  const clock = new TestClock();
  const f = await openLifecycle(clock);
  await f.close(true);
  const dir = projectDirectory(f.dataDir, "main");
  const db = openDatabase(dir);
  try {
    const lists = createListReferences(db);
    const roles = createRoles(db, lists);
    db.run("UPDATE roles SET name='Original' WHERE id=1");
    const id = roles.createUserRole("Super Admin", ["lists:get_all"], clock.now().toISOString());
    db.run("PRAGMA user_version=41");
    runMigrations(db, dir, clock, productionMigrations);
    expect(roles.userRole(id)?.permissions).toEqual(["lists:get_all"]);
    roles.close();
    lists.close();
  } finally {
    db.close();
    await f.close();
  }
});

test("one parser serves all projects, waiting live mail precedes queued imports", async () => {
  const clock = new TestClock();
  const f = await openLifecycle(clock);
  await createProject(f, { slug: "other", name: "Other", hostname: "other.example.com" });
  await f.close(true);
  const mailbox = (slug: string) => {
    const dir = projectDirectory(f.dataDir, slug);
    const db = openDatabase(dir);
    try {
      return new InboxStore(db, dir, clock).saveMailbox({ address: slug + "@example.org" }).uuid;
    } finally {
      db.close();
    }
  };
  const mainBox = mailbox("main");
  const otherBox = mailbox("other");
  const live = await openLifecycle(clock, { dataDir: f.dataDir });
  try {
    const main = live.instance.inboxes().find((p) => p.slug === "main")!;
    const other = live.instance.inboxes().find((p) => p.slug === "other")!;
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const order: Array<string> = [];
    class Input extends Blob {
      constructor(private readonly label: string) {
        super(["Subject: " + label + "\r\n\r\nText"]);
      }
      override async arrayBuffer() {
        order.push(this.label);
        if (this.label === "first") {
          started.resolve();
          await gate.promise;
        }
        return super.arrayBuffer();
      }
    }
    const first = main.deliver(new Input("first"), { mailbox: mainBox, imported: true });
    await started.promise;
    const pending = Promise.all([
      first,
      other.deliver(new Input("import"), { mailbox: otherBox, imported: true }),
      main.deliver(new Input("live"), { mailbox: mainBox }),
      other.deliver(new Input("next"), { mailbox: otherBox }),
    ]);
    const active = order.slice();
    gate.resolve();
    await pending;
    expect(active).toEqual(["first"]);
    expect(order).toEqual(["first", "live", "next", "import"]);
    expect(main.unread(0).unread).toBe(2);
    expect(other.unread(0).unread).toBe(2);
  } finally {
    await live.close();
  }
});
