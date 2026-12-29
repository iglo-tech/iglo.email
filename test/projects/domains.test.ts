import { expect, test } from "bun:test";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { domainRevision, resolveDomain } from "@/projects/domains";
import { INSTANCE_DATABASE } from "@/projects/layout";
import { createRegistry } from "@/projects/registry";
import { projectOnly, request, sessionHeaders } from "@/test/projects/fixture";
import {
  createProject,
  deleteProject,
  openLifecycle,
  PRIMARY,
  projectSession,
} from "@/test/projects/lifecycle-fixture";
import type { LifecycleFixture } from "@/test/projects/lifecycle-fixture";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";

const path = "/api/instance/domain-mappings";
const news = { slug: "news", name: "main", hostname: "news.example.test" };
interface Snapshot {
  staged: boolean;
  revision: number;
  projects: Array<{ slug: string; id: string }>;
  mappings: Array<{ domain: string; project_id: string }>;
}

async function snapshot(f: LifecycleFixture) {
  const response = await f.call("GET", path);
  expect(response.status).toBe(200);
  return (await readJson<{ data: Snapshot }>(response)).data;
}

test("only the instance admin can stage exact domains, with CSRF and atomic revision checks", async () => {
  const f = await openLifecycle(new TestClock());
  try {
    expect(await snapshot(f)).toMatchObject({ staged: true, projects: [], mappings: [] });
    await createProject(f, news);
    await createProject(f, { slug: "other", name: "Other", hostname: "other.example.test" });
    const initial = await snapshot(f);
    const [first, second] = initial.projects;
    expect(initial.projects.map((p) => p.slug)).toEqual(["news", "other"]);
    const id = first!.id;
    const project = projectOnly(await projectSession(f, PRIMARY));
    for (const method of ["GET", "PUT"]) {
      expect(
        (await request(f.port, PRIMARY, path, { method, headers: sessionHeaders(project) })).status,
      ).toBe(401);
    }
    expect(
      (
        await request(f.port, PRIMARY, path, {
          method: "PUT",
          headers: { cookie: f.operator.cookie },
        })
      ).status,
    ).toBe(403);
    const put = (revision: number, ...mappings: Array<unknown>) =>
      f.call("PUT", path, { revision, mappings });
    const assign = { domain: " BÜCHER.Example. ", project_id: id };
    const alias = { domain: "xn--bcher-kva.example", project_id: id };
    for (const domain of [
      "*.example.test",
      "@example.test",
      "a@b.test",
      "é.example/path",
      "bad:80",
      "localhost",
      "127.0.0.1",
      "bad..test",
      alias.domain,
    ]) {
      expect((await put(initial.revision, assign, { domain, project_id: null })).status).toBe(400);
    }
    expect(
      (await put(initial.revision, assign, { domain: "second.test", project_id: "main" })).status,
    ).toBe(409);
    expect(await snapshot(f)).toEqual(initial);
    const extra = { domain: "second.test", project_id: id };
    expect((await put(initial.revision, assign, extra)).status).toBe(200);
    const saved = await snapshot(f);
    expect(saved.mappings).toEqual([extra, alias]);
    expect(saved.revision).toBe(initial.revision + 1);
    expect((await put(initial.revision, { ...extra, project_id: null })).status).toBe(409);
    expect((await put(saved.revision, alias)).status).toBe(200);
    expect(await snapshot(f)).toEqual(saved);
    const moved = { ...extra, project_id: second!.id };
    expect((await put(saved.revision, moved, { ...alias, project_id: null })).status).toBe(200);
    expect((await snapshot(f)).mappings).toEqual([moved]);
  } finally {
    await f.close();
  }
});

test("upgrade and rewind keep exact assignments, deletion and same-clock recreation never inherit them", async () => {
  const clock = new TestClock();
  let f = await openLifecycle(clock, {
    before(dataDir) {
      const db = openDatabase(dataDir, INSTANCE_DATABASE);
      try {
        runMigrations(db, dataDir, clock, instanceMigrations.slice(0, 7));
        const registry = createRegistry(db, clock);
        registry.add({ slug: "legacy", name: "Old", hostname: PRIMARY, primary: true });
        registry.add(news);
        registry.close();
      } finally {
        db.close();
      }
    },
  });
  try {
    const initial = await snapshot(f);
    expect(initial.projects.map((p) => p.slug)).toEqual(["news"]);
    const project = initial.projects[0]!;
    const mapping = { domain: "bücher.example", project_id: project.id };
    const put = (revision: number) => f.call("PUT", path, { revision, mappings: [mapping] });
    expect((await put(initial.revision)).status).toBe(200);
    const saved = await snapshot(f);
    const { dataDir } = f;
    await f.close(true);
    const db = openDatabase(dataDir, INSTANCE_DATABASE);
    try {
      expect(domainRevision(db)).toBe(saved.revision);
      expect(resolveDomain(db, "BÜCHER.EXAMPLE")).toEqual(project);
      for (const value of [
        "child.bücher.example",
        "example",
        news.hostname,
        news.name,
        "user@bücher.example",
      ]) {
        expect(resolveDomain(db, value)).toBeNull();
      }
      db.run("PRAGMA user_version=7");
    } finally {
      db.close();
    }
    f = await openLifecycle(clock, { dataDir });
    expect(await snapshot(f)).toEqual(saved);
    expect((await deleteProject(f, "news")).status).toBe(200);
    const deleted = await snapshot(f);
    expect(deleted.revision).toBeGreaterThan(saved.revision);
    expect(deleted.mappings).toEqual([]);
    expect((await deleteProject(f, "legacy")).status).toBe(200);
    expect(await snapshot(f)).toMatchObject({ projects: [], mappings: [] });
    await createProject(f, news);
    await createProject(f, { slug: "main", name: "Real", hostname: "real.example.test" });
    const renewed = await snapshot(f);
    expect(renewed.projects.map((p) => p.slug)).toEqual(["main", "news"]);
    expect(renewed.projects[1]!.id).not.toBe(project.id);
    expect((await put(saved.revision)).status).toBe(409);
    expect((await put(renewed.revision)).status).toBe(409);
    expect(await snapshot(f)).toEqual(renewed);
  } finally {
    await f.close();
  }
});
