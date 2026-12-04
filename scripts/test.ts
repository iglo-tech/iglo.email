// `bun run test` (D205): checks the production build once, then runs `bun test` over test/ in
// parallel workers with a 30 s per-test timeout, ordered by test/timings.json. Extra arguments are
// passed to `bun test` (for example `--changed=origin/main` or a path filter).
//
// - Workers: two thirds of the available CPU threads, rounded up, from 2 to 16 (8 on a 12-thread
//   host); IGLO_TEST_PARALLEL overrides. Many tests start servers and executables of their own, so a
//   worker per thread oversubscribed the host: at 12 workers on 12 threads the CPU-bound
//   compiled-executable tests timed out under other load, at 8 the run took as long and passed.
// - Temporary files: on Linux with a writable /dev/shm that has room, TMPDIR is a fresh directory
//   there (RAM, so SQLite's `synchronous = FULL` fsyncs cost nothing), removed when the run ends,
//   also on SIGINT/SIGTERM. Elsewhere, or with IGLO_TEST_TMPDIR=system, the caller's TMPDIR stays.
//   Production code is unchanged: only where the tests put their data directories moves.
import { availableParallelism } from "node:os";
import { mkdirSync, rmSync, statfsSync } from "node:fs";
import { join, resolve } from "node:path";

const repository = resolve(import.meta.dir, "..");
const minShmBytes = 4 * 1024 ** 3;

export function workerCount(env: Record<string, string | undefined>, threads: number): number {
  const override = Number(env.IGLO_TEST_PARALLEL);
  if (Number.isInteger(override) && override > 0) {
    return override;
  }
  return Math.min(16, Math.max(2, Math.ceil((threads * 2) / 3)));
}

/** A per-run directory on /dev/shm, or undefined when the system temporary directory stays. */
function shmDirectory(env: Record<string, string | undefined>): string | undefined {
  if (process.platform !== "linux" || env.IGLO_TEST_TMPDIR === "system") {
    return undefined;
  }
  try {
    const fs = statfsSync("/dev/shm");
    if (fs.bavail * fs.bsize < minShmBytes) {
      return undefined;
    }
    const directory = join("/dev/shm", `iglo-email-test-${process.pid}`);
    mkdirSync(directory, { mode: 0o700 });
    return directory;
  } catch {
    return undefined;
  }
}

if (import.meta.main) {
  const build = Bun.spawnSync([process.execPath, "test/production-build.ts"], {
    cwd: repository,
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (build.exitCode !== 0) {
    process.exit(build.exitCode ?? 1);
  }
  const tmp = shmDirectory(process.env);
  const cleanup = () => {
    if (tmp) {
      rmSync(tmp, { recursive: true, force: true });
    }
  };
  const workers = workerCount(process.env, availableParallelism());
  const env = { ...process.env, IGLO_TEST_PREBUILT: "1", TMPDIR: tmp ?? process.env.TMPDIR };
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      `--parallel=${workers}`,
      "--timeout=30000",
      "--timings=test/timings.json",
      ...process.argv.slice(2),
    ],
    {
      cwd: repository,
      env,
      stdio: ["inherit", "inherit", "inherit"],
    },
  );
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => child.kill(signal));
  }
  const code = await child.exited;
  cleanup();
  process.exit(code);
}
