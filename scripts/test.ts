// `bun run test` (D205): checks the production build once, then runs `bun test` over test/ in
// parallel workers with a last-resort timeout per test, ordered by test/timings.json. Extra arguments
// are passed to `bun test` (for example `--changed=origin/main` or a path filter).
//
// - Workers: two thirds of the available CPU threads, rounded up, from 2 to 16 (8 on a 12-thread
//   host); IGLO_TEST_PARALLEL overrides. Many tests start servers and executables of their own, so a
//   worker per thread oversubscribed the host: at 12 workers on 12 threads the CPU-bound
//   compiled-executable tests timed out under other load, at 8 the run took as long and passed.
// - Temporary files: on Linux, when /dev/shm is writable, mounted without `noexec` (tests copy the
//   executable into TMPDIR and run it), and both it and the host's available memory have 4 GiB
//   free, TMPDIR is a fresh /dev/shm/iglo-email-test-<pid> (RAM, so SQLite's `synchronous = FULL`
//   fsyncs cost nothing; a full run peaked at 1.2 GB). It is removed when the run ends, also on
//   SIGINT/SIGTERM/SIGHUP; a run killed outright leaves it, so each run first removes those whose
//   process is gone. Elsewhere, or with IGLO_TEST_TMPDIR=system, the caller's TMPDIR stays.
//   Production code is unchanged: only where the tests put their data directories moves.
import { availableParallelism } from "node:os";
import { mkdirSync, readdirSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { join, resolve } from "node:path";

const repository = resolve(import.meta.dir, "..");
const minShmBytes = 4 * 1024 ** 3;
const prefix = "iglo-email-test-";
/**
 * The limit of a test that sets none, in ms, also in a bare `bun test` run (test/preload.ts). It is real
 * time, which a busy host makes long, so it is only the last resort: a wait that hangs or spins ends
 * by its own idle or CPU time and by name (test/progress.ts).
 */
export const TEST_TIMEOUT_MS = 600_000;

export function workerCount(env: Record<string, string | undefined>, threads: number): number {
  const override = Number(env.IGLO_TEST_PARALLEL);
  if (Number.isInteger(override) && override > 0) {
    return override;
  }
  return Math.min(16, Math.max(2, Math.ceil((threads * 2) / 3)));
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but is another user's.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/** Removes the directories of earlier runs that were killed before they could remove their own. */
function sweepStale(): void {
  for (const name of readdirSync("/dev/shm")) {
    const pid = Number(name.slice(prefix.length));
    if (name.startsWith(prefix) && Number.isInteger(pid) && pid > 0 && !alive(pid)) {
      try {
        rmSync(join("/dev/shm", name), { recursive: true, force: true });
      } catch {
        // Another user's directory, or one being removed: not this run's to clean.
      }
    }
  }
}

/** /proc/meminfo's MemAvailable in bytes, or 0 when it cannot be read. */
function availableMemory(): number {
  const kib = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf-8"))?.[1];
  return kib === undefined ? 0 : Number(kib) * 1024;
}

/** Whether /dev/shm is its own mount with `noexec` among its options. */
function noexec(): boolean {
  return readFileSync("/proc/mounts", "utf-8")
    .split("\n")
    .some((line) => {
      const [, mountPoint, , options = ""] = line.split(" ");
      return mountPoint === "/dev/shm" && options.split(",").includes("noexec");
    });
}

/** A per-run directory on /dev/shm, or undefined when the system temporary directory stays. */
function shmDirectory(env: Record<string, string | undefined>): string | undefined {
  if (process.platform !== "linux" || env.IGLO_TEST_TMPDIR === "system") {
    return undefined;
  }
  try {
    sweepStale();
    const fs = statfsSync("/dev/shm");
    if (fs.bavail * fs.bsize < minShmBytes || availableMemory() < minShmBytes || noexec()) {
      return undefined;
    }
    const directory = join("/dev/shm", `${prefix}${process.pid}`);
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
      `--timeout=${TEST_TIMEOUT_MS}`,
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
