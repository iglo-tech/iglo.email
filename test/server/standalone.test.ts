import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { firstOutput, stopChild } from "@/test/serve-port";
import { idleFetch } from "@/test/idle-fetch";

// Verify a non-English pack in a compiled program from outside the checkout too.
test("compiled translation fixture embeds its selected pack", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "iglo-email-translations-"));
  const executable = join(temporaryDirectory, "fixture");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const build = Bun.spawn(
      [
        process.execPath,
        "build",
        "--compile",
        "test/server/standalone.ts",
        "--outfile",
        executable,
      ],
      {
        cwd: resolve(import.meta.dir, "../.."),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [buildCode, buildError] = await Promise.all([
      build.exited,
      new Response(build.stderr).text(),
    ]);
    if (buildCode !== 0) {
      throw new Error(`Fixture build failed: ${buildError}`);
    }
    const started = Bun.spawn([executable], {
      cwd: temporaryDirectory,
      env: { PATH: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    child = started;
    const origin = await firstOutput(started);
    const response = await idleFetch(2000)(`${origin}/fixture/locale`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(
      '{"data":{"code":"fr","name":"Français (fr)","message":"Le nom entré présente une erreur."}}\n',
    );
  } finally {
    if (child) {
      await stopChild(child);
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
