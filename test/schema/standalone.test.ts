import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readJson } from "@/test/read-body";
import { firstOutput, stopChild } from "@/test/serve-port";
import { idleFetch } from "@/test/idle-fetch";

test("compiled schema fixture installs embedded production SQL with an empty PATH", async () => {
  const directory = await mkdtemp(join(tmpdir(), "iglo-embedded-schema-"));
  const binary = join(directory, "fixture");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const build = Bun.spawn(
      [process.execPath, "build", "--compile", "test/schema/standalone.ts", "--outfile", binary],
      { cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
    );
    const [code, stderr] = await Promise.all([build.exited, new Response(build.stderr).text()]);
    if (code) {
      throw new Error(`Fixture build failed: ${stderr}`);
    }
    const started = Bun.spawn([binary, join(directory, "data")], {
      cwd: directory,
      env: { PATH: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    child = started;
    const origin = await firstOutput(started);
    const response = await idleFetch(3000)(origin, {
      method: "POST",
      body: JSON.stringify({ action: "migrate" }),
    });
    const { result } = await readJson<{
      result: { version: string; integrity: string; shapes: Record<string, Array<string>> };
    }>(response);
    expect(response.status).toBe(200);
    expect(result.version).toBe("43");
    expect(result.integrity).toBe("ok");
    expect(result.shapes.enrollments).toContain("claimed_until");
  } finally {
    if (child) {
      await stopChild(child);
    }
    await rm(directory, { recursive: true, force: true });
  }
});
