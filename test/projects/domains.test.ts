import { Database } from "bun:sqlite";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { domainRevision, resolveDomain, domainSnapshot, updateDomains } from "@/projects/domains";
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

test("instance admin reads the staged registry but cannot change assignments before cutover", async () => {
  const f = await openLifecycle(new TestClock());
  try {
    await createProject(f, news);

    const initial = await snapshot(f);
    expect(initial.staged).toBe(true);
    expect(initial.mappings).toEqual([]);
    const id = initial.projects.find((p) => p.slug === "news")!.id;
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
    const response = await f.call("PUT", path, {
      revision: initial.revision,
      mappings: [{ domain: "news.example.test", project_id: id }],
    });
    expect(response.status).toBe(409);
    expect(await snapshot(f)).toEqual(initial);
  } finally {
    await f.close();
  }
});

test("offline batches validate exact keys and project identities atomically", () => {
  const db = new Database(":memory:", { strict: true, safeIntegers: true });
  try {
    db.run("PRAGMA foreign_keys=ON");
    const clock = new TestClock();
    runMigrations(db, tmpdir(), clock, instanceMigrations);
    const registry = createRegistry(db, clock);
    registry.add(news);
    registry.add({ slug: "other", name: "Other", hostname: PRIMARY, primary: true });
    const initial = domainSnapshot(db);
    const [first, second] = initial.projects;
    const id = first!.id;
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
      expect(() =>
        updateDomains(db, initial.revision, [assign, { domain, project_id: null }]),
      ).toThrow("Invalid or duplicate");
    }
    expect(() =>
      updateDomains(db, initial.revision, [assign, { domain: "second.test", project_id: "main" }]),
    ).toThrow("unavailable");
    expect(domainSnapshot(db)).toEqual(initial);
    const extra = { domain: "second.test", project_id: id };
    const saved = updateDomains(db, initial.revision, [assign, extra]);
    expect(saved.mappings).toEqual([extra, alias]);
    expect(saved.revision).toBe(initial.revision + 1);
    expect(() => updateDomains(db, initial.revision, [{ ...extra, project_id: null }])).toThrow(
      "changed",
    );
    expect(updateDomains(db, saved.revision, [alias])).toEqual(saved);
    const moved = { ...extra, project_id: second!.id };
    expect(
      updateDomains(db, saved.revision, [moved, { ...alias, project_id: null }]).mappings,
    ).toEqual([moved]);
    registry.remove("news");
    registry.add(news);
    expect(() => updateDomains(db, domainRevision(db), [alias])).toThrow("unavailable");
    registry.close();
  } finally {
    db.close();
  }
});

test("upgrade and rewind keep exact assignments, deletion and same-clock recreation never inherit them", async () => {
  const clock = new TestClock();
  let f = await openLifecycle(clock, {
    dataDir: await mkdtemp(join(tmpdir(), "domain-upgrade-")),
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
    expect(initial.projects.map((p) => p.slug)).toEqual(["legacy", "news"]);
    expect(initial.mappings).toEqual([]);
    const project = initial.projects[1]!;
    const mapping = { domain: "bücher.example", project_id: project.id };
    let saved: Snapshot;
    const { dataDir } = f;
    await f.close(true);
    const db = openDatabase(dataDir, INSTANCE_DATABASE);
    try {
      saved = updateDomains(db, initial.revision, [mapping]);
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
      // Schema 7 has no envelope_from (migration 11 adds it; rerunning it would fail on its column).
      db.run("ALTER TABLE inbox_intake DROP COLUMN envelope_from");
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
    expect(renewed.mappings).toEqual([]);
  } finally {
    await f.close();
  }
});
