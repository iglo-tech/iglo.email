import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { migrateGeneration } from "@/backup/generation";
import { generationFixture } from "@/test/backup/generation-fixture";
import { must } from "@/invariant";

function bytes(path: string): number {
  const stat = lstatSync(path);
  return stat.isDirectory()
    ? readdirSync(path).reduce((sum, name) => sum + bytes(join(path, name)), 0)
    : stat.size;
}
using f = await generationFixture();
const { options } = f;
const before = bytes(options.original);
const dry = migrateGeneration(options);
const prepared = migrateGeneration({ ...options, approval: { ...dry, prepare: true } });
if (!("disclosure" in prepared)) {
  throw new Error("Not prepared");
}
const done = migrateGeneration({
  ...options,
  approval: {
    ...dry,
    stagedSha256: must(prepared.stagedSha256, "stage"),
    disclosure: must(prepared.disclosure, "disclosure"),
    publish: true,
  },
});
console.log({
  before,
  after: bytes(options.original),
  backup: bytes(options.backup),
  retained: bytes(options.original + ".inbox-generation"),
  control: bytes(options.original + ".inbox-migration"),
  phase: done.phase,
});
