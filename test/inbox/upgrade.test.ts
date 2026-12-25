import { expect, setDefaultTimeout, test } from "bun:test";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { createRoles, permissions } from "@/roles/roles";
import { createListReferences } from "@/lists/references";
import { createUserStore } from "@/users/store";
import { hashPassword } from "@/users/password";
import { projectDirectory, INSTANCE_DATABASE } from "@/projects/layout";
import { createRegistry } from "@/projects/registry";
import { defaults } from "@/settings/defaults";
import { encodePayload } from "@/messaging/payload";
import { openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
import { logIn, request, sessionHeaders, adminCredentials } from "@/test/projects/fixture";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { startSink } from "@/test/tx/sink";
import { waitWall } from "@/test/wait";

// As in `bun run test`: a wait that never gets there is told by name before that.
setDefaultTimeout(30_000);

const hosts = [
  { slug: "main", hostname: PRIMARY, primary: true },
  { slug: "other", hostname: "other.example.org", primary: false },
];
const grants = ["subscribers:get", "subscribers:get_all", "sends:get"];

for (const interrupted of [false, true]) {
  test(
    "a populated instance upgrades with its mail and users, interrupted=" + interrupted,
    async () => {
      const clock = new TestClock();
      const credentials = await adminCredentials();
      const password = await hashPassword(credentials.password);
      const token = crypto.randomUUID();
      const sink = await startSink();
      try {
        const f = await openLifecycle(clock, {
          before(root) {
            const instance = openDatabase(root, INSTANCE_DATABASE);
            runMigrations(instance, root, clock, instanceMigrations.slice(0, 6));
            const registry = createRegistry(instance, clock);
            for (const host of hosts) {
              registry.add({ ...host, name: host.slug });
            }
            registry.close();
            instance.run("INSERT INTO settings(key,value) VALUES ('smtp',?)", [
              JSON.stringify([
                {
                  ...defaults.smtp[0],
                  host: "127.0.0.1",
                  port: sink.port,
                  auth_protocol: "none",
                  tls_type: "none",
                  username: "",
                  password: "",
                },
              ]),
            ]);
            if (interrupted) {
              runMigrations(instance, root, clock, instanceMigrations);
            }
            instance.close();
            for (const { slug, primary } of hosts) {
              const dir = projectDirectory(root, slug);
              const db = openDatabase(dir);
              runMigrations(db, dir, clock, productionMigrations.slice(0, 41));
              const lists = createListReferences(db);
              const roles = createRoles(db, lists);
              roles.createUserRole(
                "Super Admin",
                permissions.filter((p) => !p.startsWith("inbox:")),
                clock.now().toISOString(),
              );
              const role = roles.createUserRole("Support", grants, clock.now().toISOString());
              const users = createUserStore(db, clock, roles);
              for (const type of ["user", "api"] as const) {
                users.create({
                  username: slug + type,
                  name: "Example",
                  email: slug + type + "@example.org",
                  passwordLogin: type === "user",
                  type,
                  userRoleId: role,
                  listRoleId: null,
                  status: "enabled",
                  password: type === "user" ? password : Bun.SHA256.hash(token, "hex"),
                });
              }
              users.close();
              roles.close();
              lists.close();
              const email = slug + "@example.org";
              db.run("INSERT INTO subscribers(uuid,name,email) VALUES(?,?,?)", [
                crypto.randomUUID(),
                slug,
                email,
              ]);
              for (const status of ["sent", "queued"]) {
                const payload = encodePayload(
                  {
                    from: "team@example.org",
                    to: [email],
                    subject: status,
                    contentType: "plain",
                    body: Buffer.from(slug),
                  },
                  null,
                );
                db.run(
                  "INSERT INTO sends(uuid,source,kind,to_email,status,payload,created_at,sent_at) VALUES(?,'tx','transactional',?,?,?,?,?)",
                  [
                    crypto.randomUUID(),
                    email,
                    status,
                    payload,
                    clock.now().toISOString(),
                    status === "sent" ? clock.now().toISOString() : null,
                  ],
                );
              }
              if (interrupted && primary) {
                runMigrations(db, dir, clock, productionMigrations);
              }
              db.close();
            }
          },
        });
        try {
          expect(f.instance.healthy()).toBe(true);
          const settings = await readJson<{ data: { "inbox.enabled": boolean } }>(
            await f.call("GET", "/api/instance/settings"),
          );
          expect(settings.data["inbox.enabled"]).toBe(false);
          for (const { slug, hostname } of hosts) {
            const session = await logIn(f.port, hostname, {
              user: slug + "user",
              password: credentials.password,
            });
            for (const headers of [
              sessionHeaders(session),
              { authorization: "token " + slug + "api:" + token },
            ]) {
              const profile = await request(f.port, hostname, "/api/profile", { headers });
              expect(profile.status).toBe(200);
              expect(
                (await readJson<{ data: { user_role: { permissions: Array<string> } } }>(profile))
                  .data.user_role.permissions,
              ).toEqual(grants);
              const response = await request(f.port, hostname, "/api/subscribers", { headers });
              expect(response.status).toBe(200);
              expect(await response.text()).toContain(slug + "@example.org");
            }
          }
          await waitWall(() => sink.messages.length >= 2, { advance: (ms) => clock.advance(ms) });
          for (const { slug, hostname } of hosts) {
            for (const id of [1, 2]) {
              await waitWall(
                async () => {
                  const response = await request(f.port, hostname, "/api/sends/" + id, {
                    headers: { authorization: "token " + slug + "api:" + token },
                  });
                  return (
                    (await readJson<{ data: { status: string } }>(response)).data.status === "sent"
                  );
                },
                { advance: (ms) => clock.advance(ms) },
              );
            }
          }
          expect(sink.messages.flatMap((m) => m.to).sort()).toEqual([
            "main@example.org",
            "other@example.org",
          ]);
          expect(f.failures).toEqual([]);
        } finally {
          await f.close();
        }
      } finally {
        await sink.close();
      }
    },
    30_000,
  );
}
