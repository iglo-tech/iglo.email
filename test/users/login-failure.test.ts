// A login the server cannot check is its own failure: logged and answered 500, never as a wrong
// password, and the same for a name with an account and one without. On both login forms, the
// instance's and a project's, through one instance in process.
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInstance } from "@/projects/instance";
import { serveRouted } from "@/server/server";
import { adminCredentials, request } from "@/test/projects/fixture";
import { TestClock } from "@/test/server/fixture";
import { instanceClient } from "@/test/settings/instance-client";

const HOST = "127.0.0.1";
const forms = [
  {
    name: "instance",
    path: "/_/admin/instance/login",
    database: "instance.db",
    table: "admin_account",
  },
  {
    name: "project",
    path: "/_/admin/login",
    database: "projects/main/iglo-email.db",
    table: "users",
  },
];

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) {
    await step();
  }
});

async function start() {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  cleanup.push(() => errors.mockRestore());
  const admin = await adminCredentials();
  const dataDir = await mkdtemp(join(tmpdir(), "iglo-email-login-failure-"));
  registerLegacyPrimary(dataDir);
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const instance = await openInstance(
    {
      dataDir,
      rootUrl: `http://${HOST}`,
      listen: { host: HOST, port: 0 },
      seed: { admin: { user: admin.user, password: admin.password } },
    },
    new TestClock(),
  );
  const server = serveRouted({ host: HOST, port: 0 }, (incoming, peer) =>
    instance.dispatch(incoming, peer),
  );
  instance.attach(server);
  cleanup.push(async () => {
    await Promise.allSettled(instance.stop());
    await server.stop(true);
    await instance.close();
  });
  const port = server.port!;
  const logIn = async (path: string, username: string) => {
    const page = await request(port, HOST, path);
    const cookie = page.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    const nonce = /name="nonce" value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
    const response = await request(port, HOST, path, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ nonce, username, password: admin.password }),
    });
    const body = await response.text();
    return {
      status: response.status,
      message: /<span class="error">([^<]*)/.exec(body)?.[1],
      body,
    };
  };
  const logged = () => errors.mock.calls.map((line) => line.map(String).join(" "));
  return { admin, dataDir, origin: `http://${HOST}:${port}`, logIn, logged };
}

/** What Bun.password.verify throws when it cannot allocate the hash's memory. */
const outOfMemory = () =>
  Object.assign(new Error('Password verification failed with error "OutOfMemory"'), {
    code: "PASSWORD_OUT_OF_MEMORY",
  });

for (const { name, path, database, table } of forms) {
  test(`the ${name} login answers a failed password check as a server error, for any name`, async () => {
    const f = await start();
    const verify = spyOn(Bun.password, "verify");
    cleanup.push(() => verify.mockRestore());
    // One check fails and the next would not: a login must not hide it behind a second check.
    const failOnce = () => verify.mockImplementationOnce(() => Promise.reject(outOfMemory()));
    failOnce();
    const known = await f.logIn(path, f.admin.user);
    expect(known.status).toBe(500);
    expect(f.logged().filter((line) => line.includes("OutOfMemory"))).toHaveLength(1);
    failOnce();
    expect(await f.logIn(path, "nobody-here")).toEqual(known);
    expect(f.logged().filter((line) => line.includes("OutOfMemory"))).toHaveLength(2);
    expect((await f.logIn(path, f.admin.user)).status).toBe(302);
  });

  for (const { what, stored, error } of [
    { what: "it cannot read", stored: "$argon2id$unreadable", error: "InvalidEncoding" },
    { what: "that is not Argon2id", stored: "unprefixed-value", error: "is not Argon2id" },
  ]) {
    test(`the ${name} login logs a stored hash ${what} and answers as for an unknown name`, async () => {
      const f = await start();
      const db = new Database(join(f.dataDir, database));
      db.run("PRAGMA busy_timeout = 5000");
      db.run(`UPDATE ${table} SET password = ? WHERE username = ?`, [stored, f.admin.user]);
      db.close();
      const unknown = await f.logIn(path, "nobody-here");
      expect(unknown).toMatchObject({ status: 200, message: "Invalid login or password" });
      expect(f.logged()).toEqual([]);
      const known = await f.logIn(path, f.admin.user);
      expect(known).toMatchObject({ status: 200, message: unknown.message });
      expect(f.logged()).toHaveLength(1);
      expect(f.logged()[0]).toContain(error);
      expect(f.logged()[0]).not.toContain(stored);
      expect(f.logged()[0]).not.toContain(f.admin.user);
    });
  }
}

test("a project account without a password login is refused and nothing is logged", async () => {
  const f = await start();
  const db = new Database(join(f.dataDir, "projects/main/iglo-email.db"));
  db.run("PRAGMA busy_timeout = 5000");
  const add = db.prepare(
    `INSERT INTO users(username, email, name, type, password_login, password, status, user_role_id)
     VALUES (?1, ?1 || '@example.test', ?1, ?2, 0, ?3, 'enabled', 1)`,
  );
  add.run("api-user", "api", "a-token-digest");
  add.run("no-password", "user", null);
  add.finalize();
  db.close();
  for (const name of ["api-user", "no-password"]) {
    expect(await f.logIn("/_/admin/login", name)).toMatchObject({
      status: 200,
      message: "Invalid login or password",
    });
  }
  expect(f.logged()).toEqual([]);
});

test("a test's login that is refused says what the page said", async () => {
  const f = await start();
  const refusal = await instanceClient(f.origin, {
    user: f.admin.user,
    password: "not-the-password",
  }).then(() => "logged in", String);
  expect(refusal).toContain("instance login failed: 200 Invalid login or password");
});
