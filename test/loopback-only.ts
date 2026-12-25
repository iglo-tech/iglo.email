// Runs tests in a network namespace that has nothing but loopback. A connection that misses its
// stand-in fails inside this machine, and what happens to the host's interfaces isn't seen inside.
import { readFileSync } from "node:fs";

/**
 * Whether /proc/net/dev lists loopback and nothing else: two header lines, then one line for each
 * interface, whose name can hold neither ":" nor a space, but any other character.
 */
export function onlyLoopback(devices: string): boolean {
  const rows = devices
    .split("\n")
    .slice(2)
    .filter((line) => line.trim() !== "");
  return rows.length === 1 && /^ *lo:/.test(rows[0] ?? "");
}

/** Why this host gives no such namespace; empty when it does. */
export function whyNoLoopbackOnly(): string {
  if (!Bun.which("bwrap")) {
    return "bwrap (the package bubblewrap) isn't installed.";
  }
  const { command, env } = loopbackOnly([process.execPath, "--version"]);
  const { exitCode, stderr } = Bun.spawnSync(command, { env });
  return exitCode === 0 ? "" : `bwrap was refused: ${stderr.toString().trim()}`;
}

const CHILD = "IGLO_TEST_LOOPBACK_ONLY";

/** Whether this process already has loopback and nothing else. */
export function isLoopbackOnly(): boolean {
  const is = onlyLoopback(readFileSync("/proc/net/dev", "utf-8"));
  if (!is && process.env[CHILD]) {
    throw new Error("The network namespace has more than loopback");
  }
  return is;
}

/** How to run `command` in a namespace with nothing but loopback. It needs no extra rights. */
export function loopbackOnly(command: ReadonlyArray<string>) {
  const bwrap = Bun.which("bwrap");
  if (!bwrap) {
    throw new Error("Network isolation requires Linux bwrap");
  }
  return {
    command: [bwrap, "--dev-bind", "/", "/", "--unshare-net", "--die-with-parent", ...command],
    env: { ...process.env, [CHILD]: "1" },
  };
}

/**
 * True inside the namespace. Outside, runs `file` again inside one and returns false once it has
 * passed there. Throws when that is impossible, so the caller never runs with a network.
 */
export async function inLoopbackOnly(file: string): Promise<boolean> {
  if (isLoopbackOnly()) {
    return true;
  }
  const { command, env } = loopbackOnly([process.execPath, "test", "--timeout", "180000", file]);
  const child = Bun.spawn(command, {
    env: { ...env, IGLO_TEST_PREBUILT: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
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
