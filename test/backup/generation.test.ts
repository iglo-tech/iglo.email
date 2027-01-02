import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { migrateGeneration, recoverGeneration, rollbackGeneration } from "@/backup/generation";
import { instanceMigrations, productionMigrations } from "@/db/migrations";
import { holdDataDirectory } from "@/db/instance-lock";
import { generationSha256 } from "@/projects/generation";
import { generationFixture } from "@/test/backup/generation-fixture";
import { must } from "@/invariant";

function interrupt(stop: string, original?: string) {
  return (phase: string) => {
    if (phase === stop) {
      if (original && ["cleaning", "prepared", "publishing", "exchanged"].includes(phase)) {
        const probe = Bun.spawnSync([
          process.execPath,
          "-e",
          `
          import {Database} from "bun:sqlite";
          for (const dir of process.argv.slice(1)) {
            const db=new Database(dir+"/iglo-email.lock",{readwrite:true});
            try {db.run("BEGIN EXCLUSIVE"); process.exit(1);}
            catch(error){if(error.code!=="SQLITE_BUSY"){throw error;}}
            finally{db.close(true);}
          }
        `,
          original,
          original + ".inbox-generation",
          original + ".inbox-migration",
        ]);
        expect(probe.exitCode, probe.stderr.toString()).toBe(0);
      }
      throw new Error("interrupted " + stop);
    }
  };
}

test("dry run is read-only and refuses stale media, mismatched databases and missing projects", async () => {
  using f = await generationFixture();
  const { options, root } = f;
  const paths = readdirSync(root);
  const before = generationSha256(root);
  const dry = migrateGeneration(options);
  expect(dry.phase).toBe("dryRun");
  expect(readdirSync(root)).toEqual(paths);
  expect(generationSha256(root)).toBe(before);
  expect(() => migrateGeneration({ ...options, plan: { ...options.plan, projects: [] } })).toThrow(
    "every project",
  );
  expect(() =>
    migrateGeneration({ ...options, plan: { ...options.plan, retirePrimary: true } }),
  ).toThrow("blocked");
  expect(() =>
    migrateGeneration({
      ...options,
      plan: {
        ...options.plan,
        mappings: [...options.plan.mappings, { domain: "xn--bcher-kva.test", project: null }],
      },
    }),
  ).toThrow("duplicate");
  const upload = join(options.backup, "projects/main/uploads/synthetic.txt");
  writeFileSync(upload, "stale");
  expect(() => migrateGeneration(options)).toThrow("checksum");
  writeFileSync(upload, "media");
  const db = new Database(join(options.backup, "instance.db"));
  db.run("UPDATE projects SET name='stale' WHERE slug='other'");
  db.close(true);
  expect(() => migrateGeneration(options)).toThrow("data mismatch");
});

test("checkpoint resume requires identical inputs and a second approval, then rollback requires the previous binary", async () => {
  using f = await generationFixture();
  const { options, binary } = f;
  const { original } = options;
  const dry = migrateGeneration(options);
  const prepare = { ...options, approval: { ...dry, prepare: true as const } };
  const control = original + ".inbox-migration";
  mkdirSync(control, { mode: 0o700 });
  for (const name of ["restore", "building", "smoke", "held-backup"]) {
    writeFileSync(join(control, name), "unrelated");
  }
  const before = generationSha256(control);
  expect(() => migrateGeneration(prepare)).toThrow("journal");
  expect(generationSha256(control)).toBe(before);
  rmSync(control, { recursive: true });
  const lock = holdDataDirectory(original);
  try {
    expect(() => migrateGeneration(prepare)).toThrow("in use");
  } finally {
    lock.release();
  }
  for (const phase of ["rehearsing", "copying", "cleaning", "prepared"]) {
    expect(() => migrateGeneration({ ...prepare, checkpoint: interrupt(phase, original) })).toThrow(
      "interrupted " + phase,
    );
    expect(() => holdDataDirectory(original)).toThrow("recovery");
    expect(generationSha256(original)).toEqual(dry.sourceSha256);
    if (phase === "cleaning") {
      const file = join(original + ".inbox-generation", "instance.db");
      const killed = Bun.spawnSync([
        process.execPath,
        "-e",
        `
        import {Database} from "bun:sqlite";
        const db=new Database(process.argv[1]);
        db.run("BEGIN IMMEDIATE; INSERT INTO inbox_generation VALUES(1,'incomplete')");
        process.kill(process.pid,"SIGKILL");
      `,
        file,
      ]);
      expect(killed.signalCode).toBe("SIGKILL");
      expect(existsSync(file + "-journal")).toBe(true);
    }
  }
  expect(() => migrateGeneration({ ...prepare, plan: { ...options.plan, mappings: [] } })).toThrow(
    "inputs",
  );
  const media = join(original, "projects/main/uploads/synthetic.txt");
  writeFileSync(media, "changed");
  expect(() => migrateGeneration(prepare)).toThrow();
  writeFileSync(media, "media");
  const prepared = migrateGeneration(prepare);
  if (!("disclosure" in prepared)) {
    throw new Error("Missing prepared digest");
  }
  const publish = {
    ...options,
    approval: {
      ...dry,
      disclosure: must(prepared.disclosure, "disclosure"),
      publish: true as const,
      stagedSha256: must(prepared.stagedSha256, "stage"),
    },
  };
  expect(() =>
    migrateGeneration({ ...publish, approval: { ...publish.approval, stagedSha256: "wrong" } }),
  ).toThrow("approval");
  expect(() =>
    migrateGeneration({
      ...publish,
      steps: {
        ...options.steps,
        smoke() {
          throw new Error("offline smoke failed");
        },
      },
    }),
  ).toThrow("offline smoke failed");
  expect(() =>
    migrateGeneration({ ...publish, checkpoint: interrupt("publishing", original) }),
  ).toThrow("interrupted publishing");
  expect(generationSha256(original)).toBe(dry.sourceSha256);
  expect(recoverGeneration(original)).toBe("completed");
  for (const _ of [1, 2]) {
    expect(migrateGeneration(publish).phase).toBe("completed");
  }
  expect(() => rollbackGeneration(original, media)).toThrow("matching binary");
  expect(() =>
    rollbackGeneration(original, binary, publish.approval, interrupt("reverting")),
  ).toThrow("interrupted reverting");
  expect(() => rollbackGeneration(original, media, publish.approval)).toThrow("matching binary");
  expect(rollbackGeneration(original, binary, publish.approval)).toBe("rolledBack");
  expect(generationSha256(original)).toBe(dry.sourceSha256);
  expect(() => holdDataDirectory(original)).toThrow();
});

test("explicit retirement and an interrupted exchange recover under the writer lock and close rollback", async () => {
  using f = await generationFixture(true);
  const { options, binary } = f;
  const { original } = options;
  const dry = migrateGeneration(options);
  const prepared = migrateGeneration({ ...options, approval: { ...dry, prepare: true } });
  if (!("disclosure" in prepared)) {
    throw new Error("Missing prepared digest");
  }
  const stagedSha256 = must(prepared.stagedSha256, "stage");
  const approval = {
    ...dry,
    disclosure: must(prepared.disclosure, "disclosure"),
    publish: true as const,
    stagedSha256,
  };
  expect(() => migrateGeneration({ ...options, approval })).toThrow("retirement approval");
  const retirement = {
    action: "retire-primary-main",
    generationSha256: dry.sourceSha256,
    stagedSha256,
    nonMailArchiveVerified: true,
    externalDependenciesReviewed: true,
  } as const;
  expect(() =>
    migrateGeneration({
      ...options,
      approval: { ...approval, retirement },
      checkpoint: interrupt("exchanged", original),
    }),
  ).toThrow("interrupted exchanged");
  const lock = holdDataDirectory(original);
  try {
    expect(existsSync(join(original, "projects/main"))).toBe(false);
    expect(existsSync(join(original, "projects/other/iglo-email.db"))).toBe(true);
    expect(generationSha256(original + ".inbox-generation")).toBe(dry.sourceSha256);
  } finally {
    lock.release();
  }
  expect(() => rollbackGeneration(original, binary)).toThrow("unopened");
  holdDataDirectory(original).release();
  const replaced = new Database(join(original, "instance.db"));
  replaced.run("UPDATE inbox_generation SET generation='other'");
  replaced.close(true);
  expect(() => holdDataDirectory(original)).toThrow("Mismatched active");
});

test("the watched brands migrate in a cutover that also retires the primary project", async () => {
  using f = await generationFixture(true, false, { instanceVersion: 17 });
  const { options } = f;
  const seeded = '[{"name":"PayPal","domains":["paypal.com"]}]';
  for (const root of [options.original, options.backup]) {
    const db = new Database(join(root, "instance.db"));
    db.run(
      "INSERT INTO settings(key,value) VALUES('inbox.filter.brands',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [seeded],
    );
    db.run("UPDATE settings SET updated_at='2026-01-01' WHERE key='inbox.filter.brands'");
    db.close(true);
  }
  const dry = migrateGeneration(options);
  const prepared = migrateGeneration({ ...options, approval: { ...dry, prepare: true } });
  if (!("disclosure" in prepared)) {
    throw new Error("Missing prepared digest");
  }
  const stagedSha256 = must(prepared.stagedSha256, "stage");
  const published = migrateGeneration({
    ...options,
    approval: {
      ...dry,
      disclosure: must(prepared.disclosure, "disclosure"),
      publish: true,
      stagedSha256,
      retirement: {
        action: "retire-primary-main",
        generationSha256: dry.sourceSha256,
        stagedSha256,
        nonMailArchiveVerified: true,
        externalDependenciesReviewed: true,
      },
    },
  });
  expect(published.phase).toBe("completed");
  const db = new Database(join(options.original, "instance.db"), { readonly: true });
  try {
    const stored = db
      .query<{ value: string }, []>("SELECT value FROM settings WHERE key='inbox.filter.brands'")
      .get();
    expect(stored?.value).toContain("paypal.de");
  } finally {
    db.close(true);
  }
});

test("same-ID search index substitution during cleanup stops preparation", async () => {
  using f = await generationFixture();
  const { options } = f;
  const dry = migrateGeneration(options);
  const prepare = { ...options, approval: { ...dry, prepare: true as const } };
  expect(() => migrateGeneration({ ...prepare, checkpoint: interrupt("cleaning") })).toThrow(
    "interrupted cleaning",
  );
  const db = new Database(join(options.original + ".inbox-generation", "instance.db"));
  try {
    db.run(
      "DELETE FROM inbox_messages_fts WHERE rowid=1; INSERT INTO inbox_messages_fts(rowid,subject,sender,recipients,body) VALUES(1,'unrelated','','','')",
    );
  } finally {
    db.close(true);
  }
  expect(() => migrateGeneration(prepare)).toThrow("verification failed");
  expect(generationSha256(options.original)).toBe(dry.sourceSha256);
});

test("legacy instance v9 with project schema 43 completes dry-run, prepare, publish and post-cutover backup", async () => {
  using f = await generationFixture(false, false, { instanceVersion: 9, projectVersion: 43 });
  const { options } = f;
  const dry = migrateGeneration(options);
  expect(dry.phase).toBe("dryRun");
  const prepared = migrateGeneration({ ...options, approval: { ...dry, prepare: true } });
  if (!("disclosure" in prepared)) {
    throw new Error("Missing prepared digest");
  }
  const published = migrateGeneration({
    ...options,
    approval: {
      ...dry,
      disclosure: must(prepared.disclosure, "disclosure"),
      publish: true,
      stagedSha256: must(prepared.stagedSha256, "stage"),
    },
  });
  expect(published.phase).toBe("completed");
  const instance = new Database(join(options.original, "instance.db"), { readonly: true });
  try {
    expect(
      instance.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version,
    ).toBe(instanceMigrations.length);
  } finally {
    instance.close(true);
  }
  const project = new Database(join(options.original, "projects/main/iglo-email.db"), {
    readonly: true,
  });
  try {
    expect(
      project.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version,
    ).toBe(43);
  } finally {
    project.close(true);
  }
});

test("offline migration refuses pre-inbox (<43) and ahead (>current) project schemas", async () => {
  for (const bad of [42, productionMigrations.length + 1]) {
    using f = await generationFixture(false, false, { instanceVersion: 9, projectVersion: 43 });
    const { options } = f;
    for (const root of [options.original, options.backup]) {
      const db = new Database(join(root, "projects/other/iglo-email.db"));
      db.run("PRAGMA user_version=" + bad);
      db.close(true);
    }
    expect(() => migrateGeneration(options)).toThrow();
  }
});
