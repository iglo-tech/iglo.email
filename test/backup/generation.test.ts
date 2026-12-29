import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrateGeneration, recoverGeneration, rollbackGeneration } from "@/backup/generation";
import { holdDataDirectory } from "@/db/instance-lock";
import { generationSha256 } from "@/projects/generation";
import { generationFixture } from "@/test/backup/generation-fixture";
import { must } from "@/invariant";

function interrupt(stop: string) {
  return (phase: string) => {
    if (phase === stop) {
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
  const lock = holdDataDirectory(original);
  try {
    expect(() => migrateGeneration(prepare)).toThrow("in use");
  } finally {
    lock.release();
  }
  for (const phase of ["rehearsing", "copying", "cleaning", "prepared"]) {
    expect(() => migrateGeneration({ ...prepare, checkpoint: interrupt(phase) })).toThrow(
      "interrupted " + phase,
    );
    expect(() => holdDataDirectory(original)).toThrow("recovery");
    expect(generationSha256(original)).toEqual(dry.sourceSha256);
  }
  expect(() => migrateGeneration({ ...prepare, plan: { ...options.plan, mappings: [] } })).toThrow(
    "inputs",
  );
  const media = join(original, "projects/main/uploads/synthetic.txt");
  writeFileSync(media, "changed");
  expect(() => migrateGeneration(prepare)).toThrow();
  writeFileSync(media, "media");
  const prepared = migrateGeneration(prepare);
  if (!("stagedSha256" in prepared)) {
    throw new Error("Missing prepared digest");
  }
  const publish = {
    ...options,
    approval: {
      ...dry,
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
  expect(() => migrateGeneration({ ...publish, checkpoint: interrupt("publishing") })).toThrow(
    "interrupted publishing",
  );
  expect(generationSha256(original)).toBe(dry.sourceSha256);
  expect(recoverGeneration(original)).toBe("completed");
  for (const _ of [1, 2]) {
    expect(migrateGeneration(publish).phase).toBe("completed");
  }
  expect(() => rollbackGeneration(original, media)).toThrow("matching binary");
  expect(rollbackGeneration(original, binary)).toBe("rolledBack");
  expect(generationSha256(original)).toBe(dry.sourceSha256);
  expect(() => holdDataDirectory(original)).toThrow();
});

test("explicit retirement and an interrupted exchange recover under the writer lock and close rollback", async () => {
  using f = await generationFixture(true);
  const { options, binary } = f;
  const { original } = options;
  const dry = migrateGeneration(options);
  const prepared = migrateGeneration({ ...options, approval: { ...dry, prepare: true } });
  if (!("stagedSha256" in prepared)) {
    throw new Error("Missing prepared digest");
  }
  const stagedSha256 = must(prepared.stagedSha256, "stage");
  const approval = { ...dry, publish: true as const, stagedSha256 };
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
      checkpoint: interrupt("exchanged"),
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
});
