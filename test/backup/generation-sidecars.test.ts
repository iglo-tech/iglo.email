import { expect, test } from "bun:test";
import { linkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrateGeneration, recoverGeneration, rollbackGeneration } from "@/backup/generation";
import { createBackup } from "@/backup/snapshot";
import { holdDataDirectory } from "@/db/instance-lock";
import { productionMigrations } from "@/db/migrations";
import { must } from "@/invariant";
import { generationSha256 } from "@/projects/generation";
import { generationFixture } from "@/test/backup/generation-fixture";

for (const action of ["restart", "rollback"]) {
  test("whole backup after publication still permits " + action, async () => {
    using f = await generationFixture();
    const { options, root, binary } = f;
    const { original, clock } = options;
    const dry = migrateGeneration(options);
    const prepared = migrateGeneration({ ...options, approval: { ...dry, prepare: true } });
    if (!("disclosure" in prepared)) {
      throw new Error("Missing staged generation");
    }
    const approval = {
      ...dry,
      disclosure: must(prepared.disclosure, "disclosure"),
      publish: true as const,
      stagedSha256: must(prepared.stagedSha256, "stage"),
    };
    expect(migrateGeneration({ ...options, approval }).phase).toBe("completed");
    const digest = generationSha256(original);
    createBackup({
      dataDir: original,
      output: join(root, "after"),
      clock,
      supportedVersion: productionMigrations.length,
      warn(message) {
        throw new Error(message);
      },
    });
    expect(statSync(join(original, "projects/main/iglo-email.db-wal")).size).toBe(0);
    expect(generationSha256(original)).toBe(digest);
    expect(recoverGeneration(original)).toBe("completed");
    if (action === "restart") {
      holdDataDirectory(original).release();
      holdDataDirectory(original).release();
    } else {
      expect(rollbackGeneration(original, binary)).toBe("rolledBack");
      expect(generationSha256(original)).toBe(dry.sourceSha256);
    }
  });
}

test("only private checkpointed database companions are volatile", async () => {
  using f = await generationFixture();
  const { original } = f.options;
  const db = join(original, "projects/main/iglo-email.db");
  const wal = db + "-wal",
    shm = db + "-shm";
  const digest = generationSha256(original);
  writeFileSync(wal, "pending");
  expect(() => generationSha256(original)).toThrow();
  writeFileSync(wal, "");
  rmSync(shm, { force: true });
  expect(() => generationSha256(original)).toThrow();
  symlinkSync(db, shm);
  expect(() => generationSha256(original)).toThrow();
  rmSync(shm);
  linkSync(wal, shm);
  expect(() => generationSha256(original)).toThrow();
  rmSync(shm);
  writeFileSync(shm, Buffer.alloc(32_768));
  expect(generationSha256(original)).toBe(digest);
  const upload = join(original, "projects/main/uploads/iglo-email.db");
  writeFileSync(upload, "media");
  const media = generationSha256(original);
  writeFileSync(upload + "-wal", "");
  writeFileSync(upload + "-shm", Buffer.alloc(32_768));
  expect(generationSha256(original)).not.toBe(media);
});
