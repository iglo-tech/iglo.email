// Offline only. The caller holds the instance lock and has closed every SQLite connection.
import { closeSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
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

/** Private plan material. Only the root process lock is volatile. */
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
      // A read-only whole backup can leave an empty WAL and its shared-memory index.
      // Both still participate in the fingerprint. No pending frames are admissible.
      if (
        [INSTANCE_DATABASE, PROJECT_DATABASE].some(
          (db) =>
            name === db + "-journal" ||
            ([db + "-wal", db + "-shm"].includes(name) &&
              !(
                lstatSync(join(path, db + "-wal"), { throwIfNoEntry: false })?.size === 0 &&
                lstatSync(join(path, db + "-shm"), { throwIfNoEntry: false })?.isFile() &&
                lstatSync(join(path, db), { throwIfNoEntry: false })?.isFile()
              )),
        )
      ) {
        throw new Error("Close and checkpoint generation databases before retirement");
      }
      hash.update(
        JSON.stringify([name, entry.isDirectory() ? "directory" : "file", digest(child)]),
      );
    }
    return hash.digest("hex");
  }
  return digest(directory);
}
