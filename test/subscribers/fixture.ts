// In-process production owners for the subscriber query, export and query-selected actions.
import { fixturePageSite } from "@/test/public/site";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "@/app";
import { createCampaignListReferences } from "@/campaigns/list-references";
import { openDatabase } from "@/db/connection";
import { productionMigrations, runMigrations } from "@/db/migrations";
import { createTranslation } from "@/i18n/i18n";
import { createListReferences } from "@/lists/references";
import { registerListRoutes } from "@/lists/routes";
import { createListStore } from "@/lists/store";
import { createRoles } from "@/roles/roles";
import { createRouter } from "@/server/server";
import { createListCounts } from "@/subscribers/list-counts";
import { createSubscriberQuery } from "@/subscribers/query";
import { registerSubscriberQueryRoutes } from "@/subscribers/query-routes";
import { createQueryRunner, openReadOnly } from "@/subscribers/query-runner";
import { registerSubscriberRoutes } from "@/subscribers/routes";
import { createSubscriberStore } from "@/subscribers/store";
import { TestClock } from "@/test/server/fixture";
import { createAuthentication, defaultAuthPolicy } from "@/users/auth";
import { bootstrapAdmin } from "@/users/bootstrap";
import { registerUserRoutes } from "@/users/routes";
import { createUserStore } from "@/users/store";
import { NO_TIME_LIMIT_MS } from "@/test/swapped-memory";
import { endsWithParent } from "@/test/ends-with-parent";

const history = () => [];

/** The runner's own child, for a query that ends only when it is killed. */
export const boundQueryChild = endsWithParent(
  process.execPath,
  resolve(import.meta.dir, "../../src/subscribers/query-child.ts"),
);

export const admin = { user: "fixture-admin", password: "fixture-admin-password" };

export async function queryFixture(
  options: { timeoutMs?: number; admissionMs?: number; command?: Array<string> } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "iglo-query-"));
  const clock = new TestClock();
  const errors: Array<unknown> = [];
  const db = openDatabase(directory);
  runMigrations(db, directory, clock, productionMigrations);
  const app = createApp({
    bootstrap: {
      host: "127.0.0.1",
      port: 0,
      dataDir: directory,
      rootUrl: "http://fixture.test",
      initialAdmin: admin,
    },
    db,
    clock,
    i18n: createTranslation(),
    logger: {
      error: (error) => errors.push(error),
      attention: (message) => errors.push(new Error(message)),
    },
  });
  const lists = createListReferences(db),
    roles = createRoles(db, lists),
    users = createUserStore(db, clock, roles),
    subscribers = createSubscriberStore(db, clock, lists),
    counts = createListCounts(db),
    campaigns = createCampaignListReferences(db),
    listStore = createListStore(db, clock, counts, campaigns),
    readonly = openReadOnly(db.filename),
    runner = createQueryRunner({
      path: db.filename,
      timeoutMs: options.timeoutMs ?? NO_TIME_LIMIT_MS,
      concurrency: 2,
      ...(options.admissionMs === undefined ? {} : { admissionMs: options.admissionMs }),
      ...(options.command === undefined ? {} : { command: options.command }),
    }),
    query = createSubscriberQuery({ db, readonly, clock, runner });
  const auth = await createAuthentication(
    users,
    roles,
    clock,
    "http://fixture.test",
    defaultAuthPolicy,
  );
  await bootstrapAdmin(users, auth, admin);
  const router = createRouter();
  registerUserRoutes(router, users, roles, auth, fixturePageSite);
  registerListRoutes(router, listStore, roles, auth);
  // The activity and export owners stand in for the mail and tracking modules: these fixtures
  // check the routes' own answers (permissions, the missing-subscriber refusal), not the sections.
  // The per-subscriber history pages (B123): empty here, served by their routes' own checks.
  registerSubscriberRoutes(
    router,
    subscribers,
    roles,
    auth,
    undefined,
    undefined,
    { events: history, enrollments: history, sends: history },
    {
      activity: () => ({ events: [], enrollments: [], sends: [] }),
      clearActivity: () => true,
      exportSections: (row) => ({ profile: { email: row.email } }),
    },
  );
  registerSubscriberQueryRoutes(router, query, subscribers, roles, auth);
  const session = await auth.login(admin.user, admin.password);
  if (!session || !("id" in session)) {
    throw new Error("fixture login failed");
  }
  const sessionHeaders = { cookie: `session=${session.id}`, "x-csrf-token": session.csrf };
  const request = (path: string, init: RequestInit = {}) =>
    router.handle(app, new Request(`http://fixture.test${path}`, init));
  const json = async (
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = sessionHeaders,
  ) => {
    const response = await request(path, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  /** An API user with exactly these user permissions and optional per-list permissions. */
  const apiUser = async (
    name: string,
    permissions: Array<string>,
    listPermissions?: Array<{ id: number; permissions: Array<string> }>,
  ) => {
    const role = await json("/api/roles/users", "POST", { name, permissions });
    if (role.status !== 200) {
      throw new Error(`role ${role.status}`);
    }
    let listRole: number | undefined;
    if (listPermissions) {
      const created = await json("/api/roles/lists", "POST", {
        name: `${name}-lists`,
        lists: listPermissions,
      });
      if (created.status !== 200) {
        throw new Error(`list role ${created.status}`);
      }
      listRole = created.body.data.id;
    }
    const user = await json("/api/users", "POST", {
      username: name,
      type: "api",
      status: "enabled",
      user_role_id: role.body.data.id,
      ...(listRole === undefined ? {} : { list_role_id: listRole }),
    });
    if (user.status !== 200) {
      throw new Error(`user ${user.status}`);
    }
    return { authorization: `Basic ${btoa(`${name}:${user.body.data.password}`)}` };
  };
  return {
    db,
    clock,
    errors,
    runner,
    sessionHeaders,
    request,
    json,
    apiUser,
    async close() {
      await runner.close();
      query.close();
      readonly.close();
      listStore.close();
      campaigns.close();
      counts.close();
      subscribers.close();
      users.close();
      roles.close();
      lists.close();
      db.close(true);
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
export type QueryFixture = Awaited<ReturnType<typeof queryFixture>>;
