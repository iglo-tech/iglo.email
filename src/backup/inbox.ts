import type { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  fsync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { promisify } from "node:util";
import { join } from "node:path";
import { inboxFilename } from "@/inbox/files";
import { inboxFiles, referencesInboxFile } from "@/inbox/store";
import type { InboxFileRow } from "@/inbox/store";

export function* entries(directory: string) {
  const dir = opendirSync(directory);
  try {
    for (let item = dir.readSync(); item; item = dir.readSync()) {
      yield item;
    }
  } finally {
    dir.closeSync();
  }
}

function pathFor(dir: string, row: InboxFileRow) {
  if (typeof row.id !== "bigint") {
    throw new Error("Invalid inbox id");
  }
  if (typeof row.file !== "string" || !inboxFilename.test(row.file)) {
    throw new Error(`Invalid inbox path for ${row.kind} ${row.id}`);
  }
  return join(dir, row.file);
}

function checkDirectory(dir: string) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new Error("Invalid inbox directory");
  }
}

export function inboxBytes(db: Database, data: string) {
  const dir = join(data, "inbox");
  checkDirectory(dir);
  let bytes = 0;
  for (const row of inboxFiles(db)) {
    bytes += lstatSync(pathFor(dir, row), { throwIfNoEntry: false })?.size ?? 0;
  }
  return bytes;
}

const flush = promisify(fsync);
const PARALLEL = 32;

// The parent waits synchronously for this helper before it can verify or publish.
export async function flushMail(directory: string, parent: number, expected: number) {
  let synced = 0;
  const files = entries(directory);
  async function worker() {
    for (let item = files.next(); !item.done && process.ppid === parent; item = files.next()) {
      const fd = openSync(
        join(directory, item.value.name),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        await flush(fd);
        synced++;
      } finally {
        closeSync(fd);
      }
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  if (synced !== expected) {
    throw new Error("Incomplete inbox flush");
  }
}

// Explicit reads and writes keep the backup independent even on filesystems
// where a native copy can clone extents.
function copyFile(live: string, path: string, buffer: Buffer) {
  const input = openSync(live, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const output = openSync(path, "wx", 0o600);
    try {
      for (let n = readSync(input, buffer); n; n = readSync(input, buffer)) {
        writeFileSync(output, buffer.subarray(0, n));
      }
    } finally {
      closeSync(output);
    }
  } finally {
    closeSync(input);
  }
}

export function copyInbox(
  db: Database,
  target: string,
  source: { db: Database; data: string },
  helper: string,
) {
  const dir = join(target, "inbox");
  const buffer = Buffer.alloc(128 * 1024);
  let count = 0;
  let complete = true;

  checkDirectory(join(source.data, "inbox"));
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    for (const entry of entries(dir)) {
      if (!referencesInboxFile(db, entry.name)) {
        rmSync(join(dir, entry.name));
      }
    }
  }
  for (const row of inboxFiles(db)) {
    const path = pathFor(dir, row);
    const label = `${row.kind} ${row.id}`;
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      const live = pathFor(join(source.data, "inbox"), row);
      const stat = lstatSync(live, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) {
        throw new Error(`Invalid file for ${label}`);
      }
      if (!count) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      try {
        copyFile(live, path, buffer);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
        if (referencesInboxFile(source.db, row.file)) {
          throw new Error(`Missing file for ${label}`, { cause: error });
        }
        complete = false;
        continue;
      }
    }

    count++;
  }
  if (!complete || !count) {
    return complete;
  }
  // Only a complete snapshot needs writeback and hashes. A retry reuses
  // completed copies without repeating either operation.
  if (count < PARALLEL) {
    for (const entry of entries(dir)) {
      const fd = openSync(join(dir, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  } else {
    const command = import.meta.path.startsWith("/$bunfs/")
      ? [process.execPath]
      : [process.execPath, join(import.meta.dir, "..", "main.ts")];
    const result = Bun.spawnSync(
      [...command, helper, dir, "mail", String(process.pid), String(count)],
      {
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    if (!result.success) {
      throw new Error("Could not sync inbox files");
    }
  }
  return true;
}

export function checkInbox(db: Database, target: string) {
  const dir = join(target, "inbox");
  const buffer = Buffer.alloc(128 * 1024);
  for (const row of inboxFiles(db)) {
    const path = pathFor(dir, row);
    const label = `${row.kind} ${row.id}`;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      throw new Error(`Missing file for ${label}`);
    }
    if (row.kind === "attachment" && BigInt(stat.size) !== row.size) {
      throw new Error(`Wrong size for ${label}`);
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const digest = new Bun.SHA256();
      for (let n = readSync(fd, buffer); n; n = readSync(fd, buffer)) {
        digest.update(buffer.subarray(0, n));
      }
      if (digest.digest("hex") !== row.hash) {
        throw new Error(`Checksum mismatch for ${label}`);
      }
    } finally {
      closeSync(fd);
    }
  }
}
