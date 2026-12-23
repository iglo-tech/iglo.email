// The gate's upgrade check, with this build as both releases: it fails here, not first in a release
// gate, when the API it fills the data directory through has changed.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureProductionBuild } from "@/test/production-build";
import { checkUpgrade } from "@/test/release/upgrade-check";

test("a populated install and its backup are taken over by the next executable", async () => {
  await ensureProductionBuild();
  const executable = resolve(import.meta.dir, "../../dist/iglo.email");
  const root = await mkdtemp(join(tmpdir(), "iglo-upgrade-check-"));
  const lines: Array<string> = [];
  try {
    await checkUpgrade({
      previous: executable,
      current: executable,
      directory: join(root, "check"),
      log: (line) => lines.push(line),
    });
    expect(lines).toHaveLength(3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 300_000);
