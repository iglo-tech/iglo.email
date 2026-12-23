// For a test whose program may only ever reach stand-ins: it runs in a network namespace that has
// nothing but loopback, so a connection that misses its stand-in fails inside this machine.
import { readFileSync } from "node:fs";

/** Whether this process has no network interface but loopback. */
function loopbackOnly(): boolean {
  const names = readFileSync("/proc/net/dev", "utf-8")
    .split("\n")
    .flatMap((line) => /^\s*([^\s:|]+):/.exec(line)?.[1] ?? []);
  return names.length === 1 && names[0] === "lo";
}

const CHILD = "IGLO_TEST_LOOPBACK_ONLY";

/**
 * True inside the namespace. Outside, runs `file` again inside one and returns false once it has
 * passed there. Throws when that is impossible, so the caller never runs with a network.
 */
export async function inLoopbackOnly(file: string): Promise<boolean> {
  if (loopbackOnly()) {
    return true;
  }
  if (process.env[CHILD]) {
    throw new Error("The network namespace has more than loopback");
  }
  const bwrap = Bun.which("bwrap");
  if (!bwrap) {
    throw new Error("Network isolation requires Linux bwrap");
  }
  const child = Bun.spawn(
    [
      bwrap,
      "--dev-bind",
      "/",
      "/",
      "--unshare-net",
      "--die-with-parent",
      process.execPath,
      "test",
      "--timeout",
      "180000",
      file,
    ],
    {
      env: { ...process.env, [CHILD]: "1", IGLO_TEST_PREBUILT: "1" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0 || !/^ *[1-9]\d* pass$/m.test(stderr)) {
    throw new Error(`Without a network: exit ${code}\n${stdout}${stderr}`);
  }
  return false;
}
