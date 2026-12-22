import type { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  copyFileSync,
  chmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { inboxFilename } from "@/inbox/files";
import { MAX_RAW } from "@/inbox/mime";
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
    bytes += (lstatSync(pathFor(dir, row), { throwIfNoEntry: false })?.size ?? 0) + 32;
  }
  return bytes;
}

function verifySource(fd: number, row: InboxFileRow, size: number) {
  // A single zstd frame written by InboxFiles.put has bounded overhead.
  // Never allocate according to an unchecked file or frame header.
  if (size > MAX_RAW * 2 || row.size > BigInt(MAX_RAW)) {
    throw new Error(`Invalid size for message ${row.id}`);
  }
  const compressed = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const n = readSync(fd, compressed, offset, size - offset, offset);
    if (!n) {
      throw new Error(`Truncated message ${row.id}`);
    }
    offset += n;
  }
  let raw: Buffer;
  try {
    raw = zstdDecompressSync(compressed, { maxOutputLength: MAX_RAW });
  } catch {
    throw new Error(`Corrupt message ${row.id}`);
  }
  if (
    BigInt(raw.length) !== row.size ||
    (row.hash && "sha256:" + Bun.SHA256.hash(raw, "hex") !== row.hash)
  ) {
    throw new Error(`Corrupt message ${row.id}`);
  }
  return new Bun.CryptoHasher("sha256").update(compressed).digest();
}

function digest(path: string, row: InboxFileRow, buffer: Buffer, writing: boolean) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (writing) {
      fsyncSync(fd);
    } else {
      const { size } = fstatSync(fd);
      if (row.kind === "message") {
        return verifySource(fd, row, size);
      }
      if (BigInt(size) !== row.size) {
        throw new Error(`Wrong size for attachment ${row.id}`);
      }
    }
    const hash = new Bun.CryptoHasher("sha256");
    for (let n = readSync(fd, buffer); n; n = readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, n));
    }
    return hash.digest();
  } finally {
    closeSync(fd);
  }
}

// The index is one SHA-256 per immutable file in store order. Many messages
// have only a Message-ID as dedupe key, and attachments only have sizes.
export function checkInbox(db: Database, target: string, source?: { db: Database; data: string }) {
  const dir = join(target, "inbox"),
    index = join(dir, ".sha256");
  const buffer = Buffer.alloc(64 * 1024),
    expected = Buffer.alloc(32);
  let fd: number | undefined;
  let complete = true;
  if (source) {
    checkDirectory(join(source.data, "inbox"));
    if (lstatSync(dir, { throwIfNoEntry: false })) {
      for (const entry of entries(dir)) {
        if (!referencesInboxFile(db, entry.name)) {
          rmSync(join(dir, entry.name));
        }
      }
    }
  }
  try {
    for (const row of inboxFiles(db)) {
      const path = pathFor(dir, row);
      const label = `${row.kind} ${row.id}`;
      if (source && !lstatSync(path, { throwIfNoEntry: false })) {
        const live = pathFor(join(source.data, "inbox"), row);
        const stat = lstatSync(live, { throwIfNoEntry: false });
        if (stat && !stat.isFile()) {
          throw new Error(`Invalid file for ${label}`);
        }
        if (fd === undefined) {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        try {
          copyFileSync(live, path, constants.COPYFILE_EXCL);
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
        chmodSync(path, 0o600);
      }
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Missing file for ${label}`);
      }
      fd ??= openSync(index, source ? "wx" : "r", 0o600);
      const hash = digest(path, row, buffer, !!source);
      if (source) {
        writeFileSync(fd, hash);
      } else if (readSync(fd, expected) !== 32 || !hash.equals(expected)) {
        throw new Error(`Checksum mismatch for ${label}`);
      }
    }
    if (fd !== undefined) {
      if (source) {
        fsyncSync(fd);
      } else if (readSync(fd, expected)) {
        throw new Error("Unexpected inbox checksums");
      }
    }
    return complete;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}
