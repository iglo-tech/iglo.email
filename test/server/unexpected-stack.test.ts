// B110: an unexpected handler error keeps its stack on stderr, through a handler on a compiled
// process with the production logger. The response stays the hidden 500 envelope.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { firstOutput, stopChild } from "@/test/serve-port";
import { idleFetch } from "@/test/idle-fetch";

test("an unexpected handler error prints its stack to stderr and answers a hidden 500", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "iglo-email-stack-"));
  const executable = join(temporaryDirectory, "stack-fixture");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const build = Bun.spawn(
      [
        process.execPath,
        "build",
        "--compile",
        "test/server/stack-standalone.ts",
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

    const response = await idleFetch(2000)(`${origin}/fixture/unexpected`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toBe('{"message":"Internal Server Error","code":"internal_error"}\n');
    expect(body).not.toContain("private");

    // The stderr copy is read once the child has exited, so every line it wrote is there. A child
    // that ignores SIGTERM is killed after 8 s of idle time, above the product's 5 s shutdown drain
    // (D104), and fails by name (B118j item 2).
    await stopChild(started, "SIGTERM", 8000);
    expect(started.signalCode, "the fixture ignored SIGTERM and was killed").not.toBe("SIGKILL");
    const stderr = await new Response(started.stderr).text();
    expect(stderr).toContain("Unexpected request error:");
    expect(stderr).toContain("private detail private-password");
    // A stack frame: an indented `at` line below the error, as Bun prints a thrown Error.
    expect(stderr).toMatch(/\n\s+at \S/);
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
