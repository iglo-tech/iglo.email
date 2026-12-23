import { join } from "node:path";
import { lstat, mkdir, open, opendir, rename, rm } from "node:fs/promises";
import { constants, lstatSync } from "node:fs";
import { pipeline } from "node:stream";
import { createZstdCompress } from "node:zlib";

export const inboxFilename = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
async function syncDirectory(dir: string) {
  const file = await open(dir, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}
export interface StoredFile {
  name: string;
  sha256: string;
}

export class MailboxReadError extends Error {
  constructor() {
    super("Could not read the mailbox file. Check file permissions and storage.");
  }
}

function fingerprint(path: string) {
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return stat?.isFile() ? [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":") : null;
  } catch {
    throw new MailboxReadError();
  }
}

// Scope verified files to one intake attempt. Recheck the file synchronously after
// any asynchronous reads, including reads of other recipients' copies.
export class RawChecks {
  private readonly verified = new Map<string, string>();
  stored(path: string, hash: string) {
    const stamp = fingerprint(path);
    return stamp !== null && this.verified.get(path) === hash + ":" + stamp;
  }
  async verify(path: string, hash: string) {
    const stamp = fingerprint(path);
    if (!stamp) {
      return;
    }
    const digest = new Bun.SHA256();
    try {
      for await (const chunk of Bun.file(path).stream()) {
        digest.update(chunk);
      }
    } catch {
      throw new MailboxReadError();
    }
    if (digest.digest("hex") === hash) {
      this.verified.set(path, hash + ":" + stamp);
    }
  }
}

export class InboxFiles {
  private readonly dir: string;
  private readonly stage: string;
  constructor(private readonly root: string) {
    this.dir = join(root, "inbox");
    this.stage = join(root, "stage");
  }
  private path(name: string) {
    if (!inboxFilename.test(name)) {
      throw new Error("Invalid inbox file");
    }
    return join(this.dir, name);
  }
  async prepare(known: (name: string) => boolean) {
    for (const dir of [this.dir, this.stage]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!(await lstat(dir)).isDirectory()) {
        throw new Error("Invalid inbox directory");
      }
      for await (const item of await opendir(dir)) {
        if (
          dir === this.stage
            ? item.name.startsWith("inbox-")
            : inboxFilename.test(item.name) && !known(item.name)
        ) {
          await rm(join(dir, item.name), { force: true });
        }
      }
    }
    await syncDirectory(this.root);
  }
  private async *chunks(
    source: Uint8Array | AsyncIterable<Uint8Array>,
    raw: boolean,
  ): AsyncGenerator<Uint8Array> {
    if (!("byteLength" in source)) {
      // The reader of the last stream gets the error of any of them.
      const compressed: AsyncIterable<Uint8Array> = raw
        ? pipeline(source, createZstdCompress(), () => {})
        : source;
      yield* compressed;
      return;
    }
    const data = raw ? await Bun.zstdCompress(source) : source;
    let offset = 0;
    while (offset < data.length) {
      yield data.subarray(offset, (offset += 1024 * 1024));
    }
  }
  async put(source: Uint8Array | AsyncIterable<Uint8Array>, raw = false): Promise<StoredFile> {
    const name = crypto.randomUUID();
    const path = join(this.stage, "inbox-" + name);
    const digest = new Bun.SHA256();
    const file = await open(path, "wx", 0o600);
    try {
      try {
        for await (const chunk of this.chunks(source, raw)) {
          let offset = 0;
          while (offset < chunk.length) {
            const { bytesWritten } = await file.write(chunk, offset);
            if (!bytesWritten) {
              throw new Error("Incomplete inbox write");
            }
            offset += bytesWritten;
          }
          digest.update(chunk);
        }
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(path, this.path(name));
      await syncDirectory(this.dir);
      return { name, sha256: digest.digest("hex") };
    } catch (error) {
      await rm(path, { force: true });
      await this.remove(name);
      throw error;
    }
  }
  rawCheck(name: string | null, hash: string | null, checks: RawChecks) {
    if (!name || !hash) {
      return { stored: false };
    }
    const path = this.path(name);
    if (checks.stored(path, hash)) {
      return { stored: true };
    }
    return { stored: false, verify: () => checks.verify(path, hash) };
  }
  exists(name: string) {
    return Bun.file(this.path(name)).exists();
  }
  present(name: string) {
    return fingerprint(this.path(name)) !== null;
  }
  read(name: string, raw = false) {
    const stream = Bun.file(this.path(name)).stream();
    // @ts-expect-error Bun 1.5 supports zstd here but the DOM constructor lists only gzip and deflate.
    return raw ? stream.pipeThrough(new DecompressionStream("zstd")) : stream;
  }
  async remove(name: string) {
    await rm(this.path(name), { force: true });
  }
  async discard(names: Iterable<string>) {
    for (const name of names) {
      await this.remove(name);
    }
  }
}
