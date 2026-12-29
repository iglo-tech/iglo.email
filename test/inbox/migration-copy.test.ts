import { expect, test } from "bun:test";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { createMigrationCopy } from "@/inbox/migration-copy";
import { InboxStore } from "@/inbox/store";
import { INSTANCE_DATABASE, projectDirectory } from "@/projects/layout";
import { createRegistry } from "@/projects/registry";
import { migrationFixture } from "@/test/inbox/migration-fixture";

test("multiple legacy stores survive interruption, resume, and offline verification", async () => {
  const { root, input, clock, evidence, drafts } = await migrationFixture(2);
  try {
    const { copy, verify } = createMigrationCopy(evidence);
    let count = 0;
    expect(() =>
      createMigrationCopy((slug, uuid) => {
        if (++count === 4) {
          throw new Error("interrupt");
        }
        return evidence(slug, uuid);
      }).copy(input),
    ).toThrow("copy failed");
    expect(count).toBe(4);
    copy(input);
    verify(input);
    copy(input);
    verify(input);
    const db = openDatabase(input.staged, INSTANCE_DATABASE);
    try {
      const store = new InboxStore(db, input.staged, clock);
      expect(store.threads({ q: "Findable" }).threads).toHaveLength(4);
      for (const uuid of drafts) {
        expect(store.draft(uuid).attachments).toHaveLength(1);
      }
      expect(createRegistry(db, clock).remove("beta")).toBe(true);
    } finally {
      db.close();
    }
    const before = readdirSync(input.staged);
    verify(input);
    expect(readdirSync(input.staged)).toEqual(before);
    const changed = openDatabase(input.staged, INSTANCE_DATABASE);
    try {
      changed.run("UPDATE inbox_imap_retry SET skipped=1");
    } finally {
      changed.close();
    }
    expect(() => verify(input)).toThrow("verification failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("reject damaged legacy files without revealing source details", async () => {
  const { root, input, evidence } = await migrationFixture(1);
  try {
    const dir = join(projectDirectory(input.original, "alpha"), "inbox");
    writeFileSync(join(dir, readdirSync(dir)[0]!), "damaged");
    expect(() => createMigrationCopy(evidence).copy(input)).toThrow(
      /^Inbox migration copy failed$/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("zero legacy stores still verify the instance delivery queue", async () => {
  const { root, input, evidence } = await migrationFixture(0, []);
  try {
    const { copy, verify } = createMigrationCopy(evidence);
    copy(input);
    verify(input);
    const db = openDatabase(input.staged, INSTANCE_DATABASE);
    try {
      db.run("DELETE FROM push_outbox");
    } finally {
      db.close();
    }
    expect(() => verify(input)).toThrow("verification failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reject reused public UUIDs before publication", async () => {
  const { root, input, evidence, drafts } = await migrationFixture(1);
  try {
    const db = openDatabase(projectDirectory(input.original, "beta"));
    try {
      db.run("UPDATE inbox_messages SET uuid=? WHERE status='draft'", [drafts[0]!]);
    } finally {
      db.close();
    }
    const { copy, verify } = createMigrationCopy(evidence);
    expect(() => copy(input)).toThrow("copy failed");
    expect(() => verify(input)).toThrow("verification failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resume rejects different search documents under unchanged message IDs", async () => {
  const { root, input, evidence } = await migrationFixture(2, ["alpha"]);
  try {
    const { copy, verify } = createMigrationCopy(evidence);
    copy(input);
    verify(input);
    const db = openDatabase(input.staged, INSTANCE_DATABASE);
    try {
      db.run(`DELETE FROM inbox_messages_fts WHERE rowid IN (1,2);
 INSERT INTO inbox_messages_fts(rowid,subject,sender,recipients,body)
 SELECT 3-id,subject,from_name||' '||from_address,
 (SELECT group_concat(value,' ') FROM json_tree(json_array(json(to_json),json(cc_json),json(bcc_json))) WHERE type='text'),text_body
 FROM inbox_messages WHERE id IN (1,2)`);
    } finally {
      db.close();
    }
    copy(input);
    expect(() => verify(input)).toThrow("verification failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
