import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  copyFileSync,
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createBackup, inspectBackup, readWholeBackup, releaseHold } from "@/backup/snapshot";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import { readEvidence } from "@/inbox/evidence";
import { parseMime } from "@/inbox/mime";
import { InboxStore } from "@/inbox/store";
import { projectDirectory, PROJECT_DATABASE } from "@/projects/layout";
import { createRegistry } from "@/projects/registry";
import { sendingHeld } from "@/settings/hold";
import { temporaryDirectory, removeDirectory, runBackup } from "@/test/backup/fixture";
import { TestClock } from "@/test/server/fixture";

const exe = join(process.cwd(), "dist/iglo.email");
const supportedVersion = productionMigrations.length;
const raw = Buffer.from(
  "From: a@example.org\r\nSubject: Private subject\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=a.txt\r\n\r\nprivate part\r\n--b--",
);
const digest = Bun.SHA256.hash(raw, "hex");
let base: string,
  dataDir: string,
  output: string,
  store: InboxStore,
  message: string,
  mailbox: string,
  clock: TestClock;
const options = () => ({ dataDir, output, clock, supportedVersion, warn() {} });
const verify = () => inspectBackup(output, clock, supportedVersion);

beforeEach(async () => {
  base = temporaryDirectory();
  dataDir = join(base, "live");
  output = join(base, "backup");
  clock = new TestClock();
  const db = openDatabase(dataDir, "instance.db");
  runMigrations(db, dataDir, clock, instanceMigrations);
  db.run("INSERT INTO inbox_generation VALUES(1,'synthetic')");
  store = new InboxStore(db, dataDir, clock);
  await store.prepare();
  mailbox = store.saveMailbox({ address: "team@local.test" }).uuid;
  message = (
    await createDelivery(store)(raw, {
      mailbox,
      evidence: {
        state: "complete",
        origin: "ses",
        reason: "signed",
        source: "receipt",
        digest,
        matches: [{ recipient: "team@local.test" }],
      },
    })
  ).message;
});
afterEach(() => {
  store.db.close();
  removeDirectory(base);
});

function project(version = productionMigrations.length) {
  const registry = createRegistry(store.db, clock);
  registry.add({ slug: "main", name: "Main", hostname: "main.test", primary: true });
  registry.close();
  const dir = projectDirectory(dataDir, "main");
  const db = openDatabase(dir);
  runMigrations(db, dir, clock, productionMigrations.slice(0, version));
  db.close();
  return dir;
}

test("zero-project whole backup restores original mail and evidence under hold", async () => {
  const result = await runBackup(exe, ["--data-dir", dataDir, "--output", output]);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain("Mail: 2 files");
  const checked = await runBackup(exe, ["--verify", output]);
  expect(checked.exitCode, checked.stderr).toBe(0);
  expect(checked.stdout).toContain("Mail: 2 files");
  expect(() => inspectBackup(join(output, "instance.db"), clock, supportedVersion)).toThrow(
    "whole backup",
  );
  const restored = join(base, "restored");
  cpSync(output, restored, { recursive: true });
  const files = join(restored, "inbox");
  expect(statSync(files).mode & 0o777).toBe(0o700);
  for (const name of readdirSync(files)) {
    expect(statSync(join(files, name)).mode & 0o777).toBe(0o600);
  }
  const db = openDatabase(restored, "instance.db");
  try {
    const copy = new InboxStore(db, restored, clock);
    await copy.prepare();
    expect(sendingHeld(db)).toBe(true);
    expect(readEvidence(db, message)).toEqual(readEvidence(store.db, message));
    expect(await new Response(copy.raw(message)).bytes()).toEqual(new Uint8Array(raw));
    expect(
      await new Response(copy.attachment(store.attachments(message)[0]!.uuid).stream).text(),
    ).toBe("private part");
    const draft = await copy.createDraft({
      mailbox,
      from: "team@local.test",
      to: [],
      cc: [],
      bcc: [],
      subject: "test",
      html: "",
    });
    expect(
      await copy
        .beginSend(draft.uuid, { revision: draft.revision, attachments: [] }, "own@local.test", raw)
        .catch((error: unknown) => error),
    ).toMatchObject({ status: 503 });
  } finally {
    db.close();
  }
  expect(releaseHold({ dataDir: restored, clock, supportedVersion }).released?.releasedAt).toBe(
    clock.now().toISOString(),
  );
});

test("marked backups bind the registered project snapshot, project-only backups carry no shared mail", () => {
  project();
  const one = join(base, "one");
  createBackup({ ...options(), project: "main", output: one });
  expect(existsSync(join(one, "inbox"))).toBe(false);
  expect(existsSync(join(one, "instance.db"))).toBe(false);
  const isolated = join(base, "isolated");
  cpSync(one, isolated, { recursive: true });
  const db = openDatabase(isolated);
  try {
    expect(new InboxStore(db, isolated, clock).mailboxes()).toEqual([]);
  } finally {
    db.close();
  }
  clock.advance(1000);
  createBackup(options());
  expect(verify().map((item) => item.inspection.mailFiles)).toEqual([2, 0]);
  expect(
    readWholeBackup(
      output,
      clock,
      supportedVersion,
      (db) => readEvidence(db, message),
      (_db, slug) => slug,
    ).projects,
  ).toEqual(["main"]);
  copyFileSync(
    join(one, PROJECT_DATABASE),
    join(projectDirectory(output, "main"), PROJECT_DATABASE),
  );
  expect(verify).toThrow("Mismatched inbox database");
});

test("a purge during repair retries the whole instance snapshot and prunes stale files", async () => {
  const mail = await parseMime(raw);
  const fresh = [
    await store.files.put(raw, true),
    await store.files.put(mail.attachments[0]!.bytes),
  ];
  let attempts = 0;
  createBackup({
    ...options(),
    beforeInstanceSeal() {
      if (++attempts !== 1) {
        return;
      }
      const { obsolete } = store.repair(
        message,
        { mailbox },
        mail,
        "sha256:" + digest,
        fresh,
        raw.length,
      );
      for (const name of obsolete) {
        rmSync(join(dataDir, "inbox", name));
      }
    },
  });
  expect(attempts).toBe(2);
  expect(readdirSync(join(output, "inbox")).sort()).toEqual(fresh.map((file) => file.name).sort());
  expect(verify()[0]?.inspection.mailFiles).toBe(2);
});

test("missing, extra, altered and under-budgeted instance files fail closed", () => {
  const dir = join(dataDir, "inbox");
  const name = readdirSync(dir)[0]!;
  const live = join(dir, name);
  const bytes = readFileSync(live);
  const pages = store.db
    .query<{ bytes: bigint }, []>(
      "SELECT (page_count-freelist_count)*page_size bytes FROM pragma_page_count,pragma_freelist_count,pragma_page_size",
    )
    .get()!;
  expect(() => createBackup({ ...options(), available: () => Number(pages.bytes) })).toThrow(
    "bytes",
  );
  createBackup(options());
  const copied = join(output, "inbox", name);
  writeFileSync(copied, Buffer.alloc(bytes.length));
  expect(verify).toThrow("Checksum mismatch");
  writeFileSync(copied, bytes);
  const extra = join(output, "inbox", crypto.randomUUID());
  writeFileSync(extra, "extra");
  expect(verify).toThrow("Unexpected");
  rmSync(extra);
  rmSync(live);
  expect(() => createBackup({ ...options(), force: true })).toThrow("Missing file");
  expect(verify()[0]?.inspection.mailFiles).toBe(2);
  rmSync(copied);
  expect(verify).toThrow("Missing file");
});

for (const sql of [
  "UPDATE inbox_messages SET raw_size=raw_size+1",
  "UPDATE inbox_attachments SET size=size+1",
]) {
  test("wrong stored size refuses publication: " + sql, () => {
    store.db.run(sql);
    expect(() => createBackup(options())).toThrow("Size mismatch");
    expect(existsSync(output)).toBe(false);
  });
}

test("marker, foreign keys and per-message state must agree before publication", () => {
  store.db.run("DELETE FROM inbox_generation");
  expect(() => createBackup(options())).toThrow("without an inbox generation");
  store.db.run("INSERT INTO inbox_generation VALUES(1,'synthetic')");
  store.db.run("PRAGMA foreign_keys=OFF");
  store.db.run("UPDATE inbox_attachments SET message_id=999");
  expect(() => createBackup(options())).toThrow();
  store.db.run("UPDATE inbox_attachments SET message_id=1");
  store.db.run("DELETE FROM inbox_message_state");
  expect(() => createBackup(options())).toThrow("Incomplete instance inbox");
  expect(existsSync(output)).toBe(false);
});

test("mixed legacy mail and a changed manifest are refused", () => {
  const dir = project();
  createBackup(options());
  const manifest = join(output, "iglo-email-backup.json");
  writeFileSync(manifest, readFileSync(manifest, "utf-8").replace("synthetic", "other"));
  expect(verify).toThrow("generation");
  const db = openDatabase(dir);
  try {
    new InboxStore(db, dir, clock).saveMailbox({ address: "other@local.test" });
  } finally {
    db.close();
  }
  expect(() => createBackup({ ...options(), force: true })).toThrow("Mixed");
  expect(() => createBackup({ ...options(), project: "main", force: true })).toThrow("Mixed");
});

test("marked generation cannot include stale legacy mail files or change while copying", () => {
  const dir = project();
  cpSync(join(dataDir, "inbox"), join(dir, "inbox"), { recursive: true });
  expect(() => createBackup(options())).toThrow("Mixed");
  rmSync(join(dir, "inbox"), { recursive: true });
  expect(() =>
    createBackup({
      ...options(),
      beforePublish() {
        store.db.run("UPDATE inbox_generation SET generation='other'");
      },
    }),
  ).toThrow("generation changed");
  expect(existsSync(output)).toBe(false);
  createBackup(options());
  cpSync(join(output, "inbox"), join(projectDirectory(output, "main"), "inbox"), {
    recursive: true,
  });
  expect(verify).toThrow("Mixed");
});

test("shared generation backup allows project schema 43 while refusing <43, >current and older instance schema", () => {
  project(43);
  createBackup(options());
  expect(verify().map((item) => item.inspection.schemaVersion)).toEqual([
    instanceMigrations.length,
    43,
  ]);
  const projectFile = join(projectDirectory(output, "main"), PROJECT_DATABASE);
  for (const bad of [42, productionMigrations.length + 1]) {
    const db = new Database(projectFile);
    db.run("PRAGMA user_version=" + bad);
    db.close(true);
    expect(verify).toThrow();
  }
  const restoreProject = new Database(projectFile);
  restoreProject.run("PRAGMA user_version=43");
  restoreProject.close(true);
  const instanceFile = join(output, "instance.db");
  const olderInstance = new Database(instanceFile);
  olderInstance.run("PRAGMA user_version=" + (instanceMigrations.length - 1));
  olderInstance.close(true);
  expect(verify).toThrow("Expected complete held inbox generation");
});
