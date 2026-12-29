import { expect, test } from "bun:test";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { createMigrationCopy } from "@/inbox/migration-copy";
import { InboxStore } from "@/inbox/store";
import { INSTANCE_DATABASE, projectDirectory } from "@/projects/layout";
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
      db.run("UPDATE inbox_imap_retry SET skipped=1");
    } finally {
      db.close();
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
