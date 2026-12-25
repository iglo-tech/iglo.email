import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { firstOutput, stopChild } from "@/test/serve-port";
import { idleFetch } from "@/test/idle-fetch";

// Compile actual TSX and observe only its loopback HTTP surface.
test("compiled TSX escapes by default and rejects malformed values", async () => {
  const directory = await mkdtemp(join(tmpdir(), "iglo-jsx-"));
  const executable = join(directory, "fixture");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const build = Bun.spawn(
      [process.execPath, "build", "--compile", "test/jsx/fixture.tsx", "--outfile", executable],
      { cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
    );
    const [code, error] = await Promise.all([build.exited, new Response(build.stderr).text()]);
    if (code !== 0) {
      throw new Error(`TSX fixture build failed: ${error}`);
    }
    const started = Bun.spawn([executable], {
      cwd: directory,
      env: { PATH: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    child = started;
    const origin = await firstOutput(started);
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:[0-9]+$/);
    const request = (path: string) => idleFetch(2000)(`${origin}/${path}`);
    const response = await request("document");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(
      '<section><p title="&lt;tag attr=&quot;x&quot;&gt;&amp;&#39;">&lt;tag attr=&quot;x&quot;&gt;&amp;&#39;</p>&lt;img src=x onerror=alert(1)&gt;one2<b>three</b><input disabled data-active="false" aria-checked="false"><br></section><em>trusted</em>',
    );
    for (const path of [
      "tag",
      "attribute",
      "object-child",
      "forged-raw",
      "forged-node",
      "object-attribute",
      "raw-attribute",
      "event-handler",
      "void-child",
    ]) {
      const invalid = await request(path);
      expect(invalid.status).toBe(400);
      expect(await invalid.text()).toBe("rejected");
    }
  } finally {
    if (child) {
      await stopChild(child);
    }
    await rm(directory, { recursive: true, force: true });
  }
});
