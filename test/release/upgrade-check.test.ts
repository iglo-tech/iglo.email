// The gate's upgrade check, with this build as both releases: it fails here, not first in a release
// gate, when the API it fills the data directory through has changed.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { endsWithParent } from "@/test/ends-with-parent";
import { ensureProductionBuild } from "@/test/production-build";

test("a populated install and its backup are taken over by the next executable", async () => {
  await ensureProductionBuild();
  const executable = resolve(import.meta.dir, "../../dist/iglo.email");
  const root = await mkdtemp(join(tmpdir(), "iglo-upgrade-check-"));
  try {
    const script = join(import.meta.dir, "upgrade-check.ts");
    const child = Bun.spawn(
      endsWithParent(process.execPath, script, executable, executable, join(root, "check")),
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, stdout + stderr).toBe(0);
    expect(stdout.trim().split("\n")).toHaveLength(3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
