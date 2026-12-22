import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createBackup } from "@/backup/snapshot";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, runMigrations, productionMigrations } from "@/db/migrations";
import { InboxStore } from "@/inbox/store";
import { createDelivery } from "@/inbox/deliver";
import { parseMime } from "@/inbox/mime";
import { archiveDeleted } from "@/projects/deleted";
import { projectDirectory } from "@/projects/layout";
import { TestClock } from "@/test/server/fixture";
import { createRegistry } from "@/projects/registry";
import { temporaryDirectory, removeDirectory, runBackup, startServer } from "@/test/backup/fixture";

const exe = join(process.cwd(), "dist/iglo.email");
let base: string, data: string, out: string, clock: TestClock;
const stores: Array<InboxStore> = [];
beforeEach(() => {
  base = temporaryDirectory();
  data = join(base, "live");
  out = join(base, "copy");
  clock = new TestClock();
  const instance = openDatabase(data, "instance.db");
  runMigrations(instance, data, clock, instanceMigrations.slice(0, 6));
  const registry = createRegistry(instance, clock);
  for (const project of [
    { slug: "main", name: "Main", hostname: "127.0.0.1", primary: true },
    { slug: "other", name: "Other", hostname: "other.example.org" },
  ]) {
    registry.add(project);
  }
  registry.close();
  instance.close();
});
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.db.close();
  }
  removeDirectory(base);
});
function open(root: string, slug = "main", version = productionMigrations.length) {
  const dir = projectDirectory(root, slug),
    db = openDatabase(dir);
  runMigrations(db, dir, clock, productionMigrations.slice(0, version));
  const store = new InboxStore(db, dir, clock);
  stores.push(store);
  return store;
}
const raw = (text: string) =>
  Buffer.from(
    "From: a@example.org\r\nSubject: Private subject\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=a.txt\r\n\r\n" +
      text +
      "\r\n--b--",
  );
async function seed(slug = "main") {
  const store = open(data, slug);
  await store.prepare();
  const mailbox = store.saveMailbox({ address: slug + "@example.org" }).uuid;
  const result = await createDelivery(store)(raw(slug), { mailbox });
  const part = store.attachments(result.message)[0]!;
  return { store, mailbox, part, ...result };
}
const backup = () => runBackup(exe, ["--data-dir", data, "--output", out]);
const verify = (path = out) => runBackup(exe, ["--verify", path]);
const files = (root: string) => join(projectDirectory(root, "main"), "inbox");

test("two mailboxes restore under hold, an incomplete restore fails verification", async () => {
  const one = await seed(),
    two = await seed("other");
  const result = await backup();
  expect(result.exitCode, result.stderr).toBe(0);
  expect((await verify()).exitCode).toBe(0);
  const restored = join(base, "restored");
  cpSync(out, restored, { recursive: true });
  rmSync(files(restored), { recursive: true });
  expect((await verify(restored)).exitCode).toBe(1);
  cpSync(files(out), files(restored), { recursive: true });
  expect((await verify(restored)).exitCode).toBe(0);
  const server = await startServer(exe, restored);
  try {
    expect((await fetch(server.health)).headers.has("x-iglo-email-hold")).toBe(true);
  } finally {
    await server.stop();
  }
  for (const [slug, item] of [
    ["main", one],
    ["other", two],
  ] as const) {
    const store = open(restored, slug);
    expect(await new Response(store.attachment(item.part.uuid).stream).text()).toBe(slug);
    expect(await new Response(store.raw(item.message)).bytes()).toEqual(new Uint8Array(raw(slug)));
    expect(() => store.attachment(slug === "main" ? two.part.uuid : one.part.uuid)).toThrow();
  }
  expect(statSync(files(restored)).mode & 0o777).toBe(0o700);
  for (const name of readdirSync(files(restored))) {
    expect(statSync(join(files(restored), name)).mode & 0o777).toBe(0o600);
  }
});

test("a large inbox flushes multi-chunk files independently of the live copies", async () => {
  const { store, mailbox } = await seed();
  open(data, "other", 41);
  const large = "A".repeat(150_000) + "end";
  const parts = Array.from(
    { length: 35 },
    (_, i) =>
      "--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=part" +
      i +
      ".txt\r\n\r\n" +
      (i === 0 ? large : String(i)) +
      "\r\n",
  );
  const message = await createDelivery(store)(
    Buffer.from(
      "From: a@example.org\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n" +
        parts.join("") +
        "--b--",
    ),
    { mailbox },
  );
  const part = store.attachments(message.message)[0]!;
  const result = await backup();
  expect(result.exitCode, result.stderr).toBe(0);
  const file = readdirSync(files(data)).find(
    (name) => statSync(join(files(data), name)).size === large.length,
  )!;
  writeFileSync(join(files(data), file), "changed");
  expect((await verify()).exitCode).toBe(0);
  expect(await new Response(open(out).attachment(part.uuid).stream).text()).toBe(large);
});

test("missing, short, altered and unsafe mail fail by id", async () => {
  await seed();
  open(data, "other", 41);
  expect((await backup()).exitCode).toBe(0);
  const source = readdirSync(files(out)).find((n) => statSync(join(files(out), n)).size > 64)!;
  const sourcePath = join(files(out), source);
  const bytes = readFileSync(sourcePath);
  writeFileSync(sourcePath, bytes.subarray(0, 8));
  expect((await verify()).stderr).toContain("message 1");
  writeFileSync(sourcePath, bytes);
  const name = readdirSync(files(out)).find((n) => statSync(join(files(out), n)).size === 4)!;
  const path = join(files(out), name);
  for (const value of ["mai", "xxxx", null]) {
    if (value === null) {
      rmSync(path);
    } else {
      writeFileSync(path, value);
    }
    const result = await verify();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("attachment 1");
    expect(result.stderr).not.toMatch(/example.org|Private subject/);
  }
  symlinkSync(join(files(data), name), path);
  expect((await verify()).stderr).toContain("symlink");
  rmSync(path);
  writeFileSync(path, "main");
  const db = openDatabase(projectDirectory(out, "main"));
  db.run("UPDATE inbox_attachments SET file='../outside'");
  db.close();
  expect((await verify()).stderr).toContain("Invalid inbox path");
  rmSync(join(files(data), name));
  rmSync(out, { recursive: true });
  expect((await backup()).stderr).toContain("Missing file for attachment 1");
  expect(existsSync(out)).toBe(false);
});

test("backup checks stored source hashes even on the live files", async () => {
  await seed();
  open(data, "other", 41);
  const dir = files(data);
  const source = readdirSync(dir).find((name) => statSync(join(dir, name)).size > 4)!;
  writeFileSync(join(dir, source), Bun.zstdCompressSync(raw("edit")));
  const result = await backup();
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Checksum mismatch for message 1");
  expect(existsSync(out)).toBe(false);
});

test("a purge between snapshot and copy advances the snapshot to include concurrent delivery", async () => {
  const { store, mailbox, thread } = await seed();
  const stable = await createDelivery(store)(raw("stable"), { mailbox });
  let old = thread;
  const deliveries: Array<() => ReturnType<InboxStore["receive"]>> = [];
  for (let i = 0; i < 4; i++) {
    const bytes = raw("new" + i),
      mail = await parseMime(bytes);
    const hash = "sha256:" + Bun.SHA256.hash(bytes, "hex");
    const names = [
      await store.files.put(bytes, true),
      await store.files.put(mail.attachments[0]!.bytes),
    ];
    deliveries.push(() => store.receive(mail, { mailbox }, hash, hash, names, bytes.length));
  }
  let latest = "";
  createBackup({
    dataDir: data,
    project: "main",
    output: out,
    clock,
    supportedVersion: productionMigrations.length,
    warn() {},
    beforeSeal() {
      const deliver = deliveries.shift();
      if (!deliver) {
        return;
      }
      store.patch({ uuids: [old], folder: "trash" });
      clock.advance(32 * 86_400_000);
      const expired = store.db.transaction(() => store.claimExpired(clock.now(), 25))();
      for (const file of expired.flat()) {
        rmSync(join(files(data), file));
      }
      const result = deliver();
      old = result.thread;
      latest = result.message;
    },
  });
  expect((await verify()).exitCode).toBe(0);
  const db = openDatabase(out);
  try {
    const restored = new InboxStore(db, out, clock);
    expect(await new Response(restored.raw(latest)).bytes()).toEqual(new Uint8Array(raw("new3")));
    expect(await new Response(restored.raw(stable.message)).bytes()).toEqual(
      new Uint8Array(raw("stable")),
    );
    expect(readdirSync(join(out, "inbox"))).toHaveLength(4);
  } finally {
    db.close();
  }
});

test("a v2.5.2-shaped backup verifies and upgrades without mail files", async () => {
  for (const slug of ["main", "other"]) {
    open(data, slug, 41);
  }
  expect((await backup()).exitCode).toBe(0);
  expect(existsSync(files(out))).toBe(false);
  expect((await verify()).exitCode).toBe(0);
  const server = await startServer(exe, out);
  await server.stop();
});

test("deletion keeps the message source and attachment in the project archive", async () => {
  await seed();
  const names = readdirSync(files(data)).sort();
  stores.pop()!.db.close();
  const saved = await archiveDeleted(data, "main", clock);
  expect(existsSync(files(data))).toBe(false);
  const tar = join(data, saved.files!);
  const extracted = Bun.spawnSync(["tar", "-xf", tar, "-C", base]);
  expect(extracted.exitCode).toBe(0);
  expect(readdirSync(join(base, "inbox")).sort()).toEqual(names);
  expect(names.some((name) => readFileSync(join(base, "inbox", name)).toString() === "main")).toBe(
    true,
  );
});
