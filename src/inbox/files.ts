import { join } from "node:path";
import { lstat, mkdir, open, opendir, rename, rm } from "node:fs/promises";
import { constants } from "node:fs";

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
  async put(bytes: Uint8Array, raw = false): Promise<StoredFile> {
    const name = crypto.randomUUID();
    const path = join(this.stage, "inbox-" + name);
    const data = raw ? await Bun.zstdCompress(bytes) : bytes;
    const digest = new Bun.SHA256();
    const file = await open(path, "wx", 0o600);
    try {
      try {
        let offset = 0;
        while (offset < data.length) {
          const chunk = data.subarray(offset, offset + 1024 * 1024);
          const { bytesWritten } = await file.write(chunk, 0, chunk.length, offset);
          if (!bytesWritten) {
            throw new Error("Incomplete inbox write");
          }
          digest.update(chunk.subarray(0, bytesWritten));
          offset += bytesWritten;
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
