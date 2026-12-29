import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createMigrationCopy } from "@/inbox/migration-copy";
import { projectDirectory, INSTANCE_DATABASE, PROJECT_DATABASE } from "@/projects/layout";
import { migrationFixture } from "@/test/inbox/migration-fixture";

function bytes(dir: string) {
  return readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
}
const { root, input, evidence } = await migrationFixture(250);
try {
  const { original, staged, plan, progress } = input;
  const legacy = plan.projects.map((p) => projectDirectory(original, p.slug));
  const files = legacy.reduce((n, dir) => n + bytes(join(dir, "inbox")), 0);
  const projectDatabases = legacy.reduce(
    (n, dir) => n + statSync(join(dir, PROJECT_DATABASE)).size,
    0,
  );
  const before = statSync(join(original, INSTANCE_DATABASE)).size;
  const empty = statSync(join(staged, INSTANCE_DATABASE)).size;
  const { copy, verify } = createMigrationCopy(evidence);
  const start = performance.now();
  copy(input);
  const copied = performance.now();
  verify(input);
  const verified = performance.now();
  console.log({
    before,
    projectDatabases,
    files,
    empty,
    after: statSync(join(staged, INSTANCE_DATABASE)).size,
    stagedFiles: bytes(join(staged, "inbox")),
    journal: statSync(progress).size,
    copyMs: copied - start,
    verifyMs: verified - copied,
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
