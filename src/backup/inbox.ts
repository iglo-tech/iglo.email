import type { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  fsync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { promisify } from "node:util";
import { join } from "node:path";
import { InboxFiles, inboxFilename } from "@/inbox/files";
import { inboxFiles, referencesInboxFile } from "@/inbox/store";
import { MAX_RAW } from "@/inbox/mime";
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

function describe(slug: string | null | undefined, row: InboxFileRow) {
  if (
    slug === undefined ||
    typeof row.id !== "bigint" ||
    typeof row.thread !== "string" ||
    !inboxFilename.test(row.thread)
  ) {
    throw new Error("Invalid inbox project or conversation id");
  }
  const route = `/_/inbox${slug === null ? "" : "/" + slug}/t/${row.thread}`;
  const place = slug === null ? "instance" : "projects/" + slug;
  if (typeof row.file !== "string" || !inboxFilename.test(row.file)) {
    throw new Error(`Invalid inbox path for ${row.kind} ${row.id} in ${place} (${route})`);
  }
  return `${row.kind} ${row.id} in ${place}/inbox/${row.file} (${route})`;
}

function checkDirectory(dir: string, slug: string | null) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new Error(
      `Invalid inbox directory for ${slug === null ? "instance" : "projects/" + slug}`,
    );
  }
}

export function requireEmptyInbox(data: string, slug: string | null) {
  const dir = join(data, "inbox");
  checkDirectory(dir, slug);
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    for (const entry of entries(dir)) {
      if (inboxFilename.test(entry.name)) {
        throw new Error("Mixed instance and project inbox files");
      }
    }
  }
}

export function inboxBytes(db: Database, data: string, slug: string | null) {
  const dir = join(data, "inbox");
  checkDirectory(dir, slug);
  let bytes = 0;
  for (const row of inboxFiles(db, slug === null)) {
    describe(slug, row);
    const stat = lstatSync(join(dir, row.file), { throwIfNoEntry: false });
    if (stat) {
      bytes += Math.max(stat.size, stat.blocks * 512);
    }
  }
  return bytes;
}

const flush = promisify(fsync);
const PARALLEL = 32;

// The parent waits synchronously for this helper before it can verify or publish.
export async function flushMail(directory: string, parent: number, expected: number) {
  let synced = 0;
  let failed = false;
  const files = entries(directory);
  async function worker() {
    for (let item = files.next(); !item.done && process.ppid === parent; item = files.next()) {
      const name = item.value.name;
      try {
        const fd = openSync(
          join(directory, name),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          await flush(fd);
          synced++;
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        // The parent has the snapshot and can name the affected conversation.
        if (!failed) {
          failed = true;
          writeSync(1, name);
        }
        throw error;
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
  slug: string | null,
) {
  const dir = join(target, "inbox");
  const buffer = Buffer.alloc(128 * 1024);
  let count = 0;
  let complete = true;

  checkDirectory(join(source.data, "inbox"), slug);
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    for (const entry of entries(dir)) {
      if (!referencesInboxFile(db, entry.name)) {
        rmSync(join(dir, entry.name));
      }
    }
  }
  for (const row of inboxFiles(db, slug === null)) {
    const label = describe(slug, row);
    const path = join(dir, row.file);
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      const live = join(source.data, "inbox", row.file);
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
          throw new Error(
            `Could not copy ${label}: ${error instanceof Error ? error.message : "I/O error"}`,
            { cause: error },
          );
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
  // A retry only copies new files. Sync once the snapshot has a complete set.
  const command = helperCommand();
  const result = Bun.spawnSync(
    [...command, helper, dir, "mail", String(process.pid), String(count)],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (!result.success) {
    const detail = result.stderr.toString().trim() || result.signalCode || result.exitCode;
    const failed = result.stdout.toString();
    if (inboxFilename.test(failed)) {
      for (const row of inboxFiles(db, slug === null)) {
        if (row.file === failed) {
          throw new Error(`Could not sync ${describe(slug, row)}: ${detail}`);
        }
      }
    }
    throw new Error(
      `Could not sync inbox files for ${slug === null ? "instance" : "projects/" + slug}: ${detail}`,
    );
  }
  return true;
}

function helperCommand() {
  return import.meta.path.startsWith("/$bunfs/")
    ? [process.execPath]
    : [process.execPath, join(import.meta.dir, "..", "main.ts")];
}

// raw_size is the original RFC message length. Count decompressed bytes in a
// helper so the synchronous verifier never materializes a mailbox in memory.
export async function checkRawSizes(db: Database, root: string) {
  const files = new InboxFiles(root);
  for (const row of inboxFiles(db, true)) {
    if (row.kind !== "message") {
      continue;
    }
    const label = describe(null, row);
    let bytes = 0n;
    for await (const chunk of files.read(row.file, true)) {
      bytes += BigInt(chunk.length);
      if (bytes > row.size || bytes > MAX_RAW) {
        break;
      }
    }
    if (bytes !== row.size || bytes > MAX_RAW) {
      throw new Error(`Size mismatch for ${label}`);
    }
  }
}

export function checkInbox(
  db: Database,
  target: string,
  slug: string | null | undefined,
  helper: string,
) {
  let count = 0;
  const dir = join(target, "inbox");
  const buffer = Buffer.alloc(128 * 1024);
  for (const row of inboxFiles(db, slug === null)) {
    const label = describe(slug, row);
    const path = join(dir, row.file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      throw new Error(`Missing file for ${label}`);
    }
    count++;
    let actual: string;
    try {
      actual = digestFile(path, buffer);
    } catch (error) {
      throw new Error(
        `Could not read ${label}: ${error instanceof Error ? error.message : "I/O error"}`,
        { cause: error },
      );
    }
    if (actual !== row.hash) {
      throw new Error(`Checksum mismatch for ${label}`);
    }
    if (
      slug === null &&
      (typeof row.size !== "bigint" ||
        row.size < 0n ||
        (row.kind === "attachment" && BigInt(stat.size) !== row.size))
    ) {
      throw new Error(`Size mismatch for ${label}`);
    }
  }
  if (slug === null) {
    let found = 0;
    checkDirectory(dir, slug);
    if (lstatSync(dir, { throwIfNoEntry: false })) {
      for (const entry of entries(dir)) {
        if (!entry.isFile() || !referencesInboxFile(db, entry.name)) {
          throw new Error("Unexpected instance inbox file");
        }
        found++;
      }
    }
    if (found !== count) {
      throw new Error("Duplicate instance inbox file");
    }
    if (count) {
      const result = Bun.spawnSync([...helperCommand(), helper, target, "raw-sizes"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (!result.success) {
        throw new Error(
          "Could not verify instance message sizes: " + result.stderr.toString().trim(),
        );
      }
    }
  }
  return count;
}

export function digestFile(path: string, buffer: Buffer) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const digest = new Bun.SHA256();
    for (let n = readSync(fd, buffer); n; n = readSync(fd, buffer)) {
      digest.update(buffer.subarray(0, n));
    }
    return digest.digest("hex");
  } finally {
    closeSync(fd);
  }
}
