import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { inboxFilename } from "@/inbox/files";
import { MAX_RAW } from "@/inbox/mime";

export function check(value: unknown): asserts value {
  if (!value) {
    throw new Error("Inbox migration parity failure");
  }
}

export function directory(path: string) {
  check(lstatSync(path).isDirectory());
}

function flush(path: string) {
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function mailDirectory(root: string, verify: boolean) {
  const dir = join(root, "inbox");
  if (!verify) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) {
      mkdirSync(dir, { mode: 0o700 });
    }
    flush(root);
  }
  directory(dir);
  return dir;
}

function digest(path: string, buffer: Buffer, output?: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const hash = new Bun.SHA256();
    for (let n = readSync(fd, buffer); n; n = readSync(fd, buffer)) {
      const chunk = buffer.subarray(0, n);
      hash.update(chunk);
      if (output !== undefined) {
        writeFileSync(output, chunk);
      }
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

// Deterministic names let an interrupted batch verify and reuse files flushed before COMMIT.
export function transferFile(
  source: string,
  target: string,
  origin: string,
  kind: string,
  file: string,
  hash: string,
  size: bigint,
  verify: boolean,
  buffer: Buffer,
) {
  check(inboxFilename.test(file));
  directory(source);
  const path = join(source, file);
  const stat = lstatSync(path);
  check(stat.isFile() && (kind === "raw" || BigInt(stat.size) === size));
  const hex = Bun.SHA256.hash(JSON.stringify([origin, kind, file]), "hex");
  const name = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
  const dest = join(target, name);
  if (!verify && !lstatSync(dest, { throwIfNoEntry: false })) {
    const temp = dest + ".part";
    rmSync(temp, { force: true });
    const fd = openSync(temp, "wx", 0o600);
    try {
      check(digest(path, buffer, fd) === hash);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, dest);
  } else {
    check(digest(path, buffer) === hash);
  }
  const stored = lstatSync(dest);
  check(
    stored.isFile() &&
      stored.nlink === 1 &&
      stored.size === stat.size &&
      digest(dest, buffer) === hash,
  );
  if (!verify) {
    flush(target);
  }
  return name;
}

// A replay names MIME bytes, whereas the file checksum covers the zstd stream.
export function verifyMime(dir: string, name: string, size: bigint, digest: string) {
  const path = join(dir, name);
  check(inboxFilename.test(name) && size >= 0n && size <= MAX_RAW && lstatSync(path).isFile());
  const bytes = zstdDecompressSync(Bun.mmap(path, { shared: false }), { maxOutputLength: MAX_RAW });
  check(BigInt(bytes.length) === size && Bun.SHA256.hash(bytes, "hex") === digest);
}
