import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startDbFixture } from "@/test/db/fixture";
import { readJson } from "@/test/read-body";
import { whileProgress } from "@/test/progress";
import { idleFetch } from "@/test/idle-fetch";

const bounded = <T>(operation: Promise<T>, label: string) => whileProgress(operation, { label });

test("BEGIN IMMEDIATE serializes writers in separate processes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "iglo-writers-"));
  const fixture = startDbFixture(directory);
  const children: Array<ReturnType<typeof Bun.spawn>> = [];
  try {
    await idleFetch(3000)(fixture.origin, {
      method: "POST",
      body: JSON.stringify({ action: "migrate", catalog: "first" }),
    });
    function spawn(mode: string) {
      return Bun.spawn([process.execPath, "run", "test/db/writer.ts", directory, mode], {
        cwd: resolve(import.meta.dir, "../.."),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    }
    const locker = spawn("lock");
    children.push(locker);
    const locked = locker.stdout.getReader();
    const first = await bounded(locked.read(), "Lock readiness");
    expect(new TextDecoder().decode(first.value)).toContain("locked");
    const writer = spawn("write");
    children.push(writer);
    const output = writer.stdout.getReader();
    const attempt = await bounded(output.read(), "Writer readiness");
    expect(new TextDecoder().decode(attempt.value)).toContain("attempt");
    // This bounded delay coordinates test processes; domain time remains injected.
    expect(
      await Promise.race([
        writer.exited.then(() => "exited"),
        Bun.sleep(100).then(() => "waiting"),
      ]),
    ).toBe("waiting");
    await locker.stdin.write("x");
    await locker.stdin.end();
    expect(await bounded(locker.exited, "Lock release")).toBe(0);
    expect(await bounded(writer.exited, "Writer completion")).toBe(0);
    locked.releaseLock();
    output.releaseLock();
    const response = await idleFetch(3000)(fixture.origin, {
      method: "POST",
      body: JSON.stringify({ action: "get", id: "20" }),
    });
    expect((await readJson<{ result: { value: string } }>(response)).result.value).toBe("second");
  } finally {
    for (const child of children) {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    }
    await Promise.allSettled(children.map((child) => child.exited));
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
});
