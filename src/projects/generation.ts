// Offline only. The caller holds the instance lock and has closed every SQLite connection.
import { closeSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { INSTANCE_DATABASE, PROJECT_DATABASE, PROJECTS } from "@/projects/layout";

export function checkedDirectory(path: string): string {
  const root = resolve(path);
  if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) {
    throw new Error("Expected an unlinked generation directory");
  }
  return root;
}

export function fileSha256(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error("Expected a private regular file");
  }
  const hash = new Bun.CryptoHasher("sha256");
  const buffer = Buffer.allocUnsafe(128 * 1024);
  const fd = openSync(path, "r");
  try {
    let count = readSync(fd, buffer);
    while (count > 0) {
      hash.update(buffer.subarray(0, count));
      count = readSync(fd, buffer);
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** Never open or remove these files. A read-only backup can create both even with no WAL frames. */
function requireCheckpointedPair(path: string, db: string, device: number) {
  const file = join(path, db);
  const wal = lstatSync(file + "-wal", { throwIfNoEntry: false });
  const shm = lstatSync(file + "-shm", { throwIfNoEntry: false });
  if (
    !wal ||
    wal.size !== 0 ||
    !shm ||
    [wal, shm, lstatSync(file)].some(
      (stat) => !stat.isFile() || stat.nlink !== 1 || stat.dev !== device,
    )
  ) {
    throw new Error("Close and checkpoint generation databases before retirement");
  }
}

/** Private plan material. The root lock and checkpointed SQLite indexes are volatile. */
export function generationSha256(root: string): string {
  return treeSha256(root);
}

/** Reconstruct the prepared fingerprint after either of the two staged renames. */
export function treeSha256(root: string, before?: { instance: string; main: string }): string {
  const directory = checkedDirectory(root);
  const device = lstatSync(directory).dev;
  function digest(path: string): string {
    const stat = lstatSync(path);
    if (stat.dev !== device) {
      throw new Error("Generation spans filesystems");
    }
    if (!stat.isDirectory()) {
      return fileSha256(path);
    }
    const hash = new Bun.CryptoHasher("sha256");
    const names = readdirSync(path);
    const projects = path === join(directory, PROJECTS);
    const db =
      path === directory
        ? INSTANCE_DATABASE
        : dirname(path) === join(directory, PROJECTS) || path === before?.main
          ? PROJECT_DATABASE
          : null;
    if (before && projects && !names.includes("main")) {
      names.push("main");
    }
    for (const name of names.sort()) {
      let child = join(path, name);
      if (before && projects && name === "main") {
        child = before.main;
      }
      if (before && path === directory && name === INSTANCE_DATABASE) {
        child = before.instance;
      }
      const entry = lstatSync(child);
      if (path === directory && name === "iglo-email.lock") {
        if (!entry.isFile() || entry.nlink !== 1) {
          throw new Error("Invalid generation lock");
        }
        continue;
      }
      const companion = [INSTANCE_DATABASE, PROJECT_DATABASE].find(
        (base) => name === base + "-wal" || name === base + "-shm" || name === base + "-journal",
      );
      if (companion) {
        if (name === companion + "-journal") {
          throw new Error("Close and checkpoint generation databases before retirement");
        }
        requireCheckpointedPair(path, companion, device);
        if (companion === db) {
          continue;
        }
      }
      hash.update(
        JSON.stringify([name, entry.isDirectory() ? "directory" : "file", digest(child)]),
      );
    }
    return hash.digest("hex");
  }
  return digest(directory);
}
