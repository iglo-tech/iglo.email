import { Database } from "bun:sqlite";
import { instanceMailGeneration } from "@/inbox/store";
import { INSTANCE_DATABASE } from "@/projects/layout";
import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { checkedDirectory, generationSha256 } from "@/projects/generation";
import type { InstanceLock } from "@/db/instance-lock";

export type Phase =
  | "rehearsing"
  | "copying"
  | "cleaning"
  | "prepared"
  | "retiring"
  | "publishing"
  | "completed"
  | "opened"
  | "reverting"
  | "rolledBack";
export interface Binding {
  sourceSha256: string;
  backupSha256: string;
  planSha256: string;
}
export interface Journal extends Binding {
  version: 1;
  root: string;
  controlId: string;
  generation: string;
  previousBinarySha256: string;
  phase: Phase;
  mappingsSha256?: string;
  stagedSha256?: string;
  publishedSha256?: string;
}

export function syncPath(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function locations(original: string) {
  const root = resolve(original);
  const control = root + ".inbox-migration";
  return {
    root,
    control,
    stage: root + ".inbox-generation",
    record: join(control, "journal.json"),
  };
}
export type Locations = ReturnType<typeof locations>;

export function controlId(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isDirectory() ||
    stat.uid !== BigInt(process.geteuid?.() ?? -1) ||
    (stat.mode & 0o777n) !== 0o700n
  ) {
    throw new Error("Unowned migration control directory");
  }
  return [stat.dev, stat.ino].join(":");
}

export function save(paths: Locations, journal: Journal) {
  if (controlId(paths.control) !== journal.controlId) {
    throw new Error("Replaced migration directory");
  }
  const temporary = paths.record + ".new";
  rmSync(temporary, { force: true });
  writeFileSync(temporary, JSON.stringify(journal), { mode: 0o600, flag: "wx" });
  syncPath(temporary);
  renameSync(temporary, paths.record);
  syncPath(paths.control);
}

export const sha256 = /^[0-9a-f]{64}$/;
export function loadJournal(paths: Locations): Journal | undefined {
  const stat = lstatSync(paths.record, { throwIfNoEntry: false });
  if (!stat) {
    return;
  }
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) {
    throw new Error("Invalid migration journal");
  }
  const value: unknown = JSON.parse(readFileSync(paths.record, "utf-8"));
  if (
    !validJournal(value) ||
    value.root !== paths.root ||
    value.controlId !== controlId(paths.control)
  ) {
    throw new Error("Invalid migration journal");
  }
  return value;
}

function validJournal(j: unknown): j is Journal {
  if (
    !j ||
    typeof j !== "object" ||
    !("version" in j) ||
    j.version !== 1 ||
    !("root" in j) ||
    typeof j.root !== "string" ||
    !("controlId" in j) ||
    typeof j.controlId !== "string" ||
    !("generation" in j) ||
    typeof j.generation !== "string" ||
    !j.generation ||
    !("phase" in j) ||
    typeof j.phase !== "string"
  ) {
    return false;
  }
  if (
    !("sourceSha256" in j) ||
    !("planSha256" in j) ||
    !("backupSha256" in j) ||
    !("previousBinarySha256" in j)
  ) {
    return false;
  }
  const fields: Array<unknown> = [
    j.sourceSha256,
    j.planSha256,
    j.backupSha256,
    j.previousBinarySha256,
  ];
  if (j.phase !== "rehearsing") {
    fields.push("mappingsSha256" in j && j.mappingsSha256);
  }
  if (
    [
      "prepared",
      "retiring",
      "publishing",
      "completed",
      "opened",
      "reverting",
      "rolledBack",
    ].includes(j.phase)
  ) {
    fields.push("stagedSha256" in j && j.stagedSha256);
  }
  if (["publishing", "completed", "opened", "reverting", "rolledBack"].includes(j.phase)) {
    fields.push("publishedSha256" in j && j.publishedSha256);
  }
  return (
    [
      "rehearsing",
      "copying",
      "cleaning",
      "prepared",
      "retiring",
      "publishing",
      "completed",
      "opened",
      "reverting",
      "rolledBack",
    ].includes(j.phase) &&
    fields.every((value) => {
      return typeof value === "string" && sha256.test(value);
    })
  );
}

// Linux RENAME_EXCHANGE keeps both directory names occupied, even across a crash.
function exchange(paths: Locations) {
  const libc = dlopen("libc.so.6", {
    renameat2: {
      args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
  });
  try {
    if (
      libc.symbols.renameat2(
        -100,
        Buffer.from(paths.root + "\0"),
        -100,
        Buffer.from(paths.stage + "\0"),
        2,
      ) !== 0
    ) {
      throw new Error("Atomic generation exchange failed");
    }
  } finally {
    libc.close();
  }
}

export function settle(paths: Locations, j: Journal, exchanged?: () => void) {
  const root = generationSha256(paths.root),
    stage = generationSha256(paths.stage);
  const swapped = root === j.publishedSha256 && stage === j.sourceSha256;
  if (!swapped && (root !== j.sourceSha256 || stage !== j.publishedSha256)) {
    throw new Error("Generation changed since verification");
  }
  const forward = j.phase === "publishing";
  if (forward || j.phase === "reverting") {
    if (swapped !== forward) {
      exchange(paths);
      exchanged?.();
    }
    syncPath(dirname(paths.root));
    syncPath(paths.control);
    j.phase = forward ? "completed" : "rolledBack";
    save(paths, j);
  } else if (!swapped || j.phase !== "completed") {
    throw new Error("Offline migration is incomplete");
  }
}

type Acquire = (path: string) => InstanceLock;

export function lockExisting(path: string, acquire: Acquire) {
  checkedDirectory(path);
  const lock = join(path, "iglo-email.lock");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const stat = lstatSync(lock + suffix, { throwIfNoEntry: false });
    if (stat && (suffix || !stat.isFile() || stat.nlink !== 1)) {
      throw new Error("Invalid lock file");
    }
  }
  return acquire(path);
}

export function withControl<T>(paths: Locations, acquire: Acquire, create: boolean, work: () => T) {
  if (create) {
    mkdirSync(paths.control, { mode: 0o700 });
    syncPath(dirname(paths.root));
  } else if (!loadJournal(paths)) {
    throw new Error("Missing migration journal");
  }
  const control = lockExisting(paths.control, acquire);
  try {
    if (lstatSync(paths.root).dev !== lstatSync(paths.control).dev) {
      throw new Error("Generation must share a filesystem");
    }
    return work();
  } finally {
    control.release();
  }
}

export function writerLock(original: string, acquire: Acquire): InstanceLock {
  const paths = locations(original);
  if (
    original.endsWith(".inbox-generation") &&
    lstatSync(locations(original.slice(0, -".inbox-generation".length)).control, {
      throwIfNoEntry: false,
    })
  ) {
    throw new Error("Reserved offline generation");
  }
  if (!lstatSync(paths.control, { throwIfNoEntry: false })) {
    const lock = acquire(paths.root);
    if (!lstatSync(paths.control, { throwIfNoEntry: false })) {
      return lock;
    }
    lock.release();
  }
  return withControl(paths, acquire, false, () => {
    const j = loadJournal(paths);
    if (!j) {
      throw new Error("Missing migration journal");
    }
    if (j.phase === "opened") {
      const lock = lockExisting(paths.root, acquire);
      try {
        const db = new Database(join(paths.root, INSTANCE_DATABASE), {
          readonly: true,
          safeIntegers: true,
        });
        try {
          if (instanceMailGeneration(db) !== j.generation) {
            throw new Error("Mismatched active inbox generation");
          }
        } finally {
          db.close(true);
        }
        return lock;
      } catch (error) {
        lock.release();
        throw error;
      }
    }
    if (!["completed", "publishing", "reverting"].includes(j.phase)) {
      throw new Error("Offline migration requires operator recovery");
    }
    const active = lockExisting(paths.root, acquire);
    try {
      const other = lockExisting(paths.stage, acquire);
      try {
        settle(paths, j);
        if (j.phase !== "completed") {
          throw new Error("Restart with the matching previous binary");
        }
        j.phase = "opened";
        save(paths, j);
      } finally {
        other.release();
      }
    } finally {
      active.release();
    }
    return lockExisting(paths.root, acquire);
  });
}
