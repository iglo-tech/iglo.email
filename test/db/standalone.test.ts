import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readJson } from "@/test/read-body";
import { firstOutput, stopChild } from "@/test/serve-port";
import { idleFetch } from "@/test/idle-fetch";

test("compiled fixture embeds migration and named SQL outside the checkout with empty PATH", async () => {
  const directory = await mkdtemp(join(tmpdir(), "iglo-embedded-db-"));
  const binary = join(directory, "fixture");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const build = Bun.spawn(
      [process.execPath, "build", "--compile", "test/db/standalone.ts", "--outfile", binary],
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
    async function request(input: unknown) {
      const response = await idleFetch(3000)(origin, {
        method: "POST",
        body: JSON.stringify(input),
      });
      return { status: response.status, ...(await readJson<{ result?: any }>(response)) };
    }
    expect((await request({ action: "migrate", catalog: "both" })).status).toBe(200);
    expect(
      (await request({ action: "insert", id: "9223372036854775807", value: "embedded" })).result
        .value,
    ).toBe("embedded");
    expect((await request({ action: "named", literal: true })).result.literal.value).toBe(
      "; -- name: not-a-header",
    );
  } finally {
    if (child) {
      await stopChild(child);
    }
    await rm(directory, { recursive: true, force: true });
  }
});
