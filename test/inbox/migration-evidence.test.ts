import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { openDatabase } from "@/db/connection";
import { readEvidence } from "@/inbox/evidence";
import { createMigrationCopy } from "@/inbox/migration-copy";
import { withLegacyEvidence } from "@/inbox/migration-evidence";
import { must } from "@/invariant";
import { INSTANCE_DATABASE, projectDirectory } from "@/projects/layout";
import { migrationFixture } from "@/test/inbox/migration-fixture";

test("only exact, complete legacy SES evidence and independently validated native identities survive", async () => {
  const { root, input, facts, drafts } = await migrationFixture(10, ["alpha"]);
  try {
    const project = openDatabase(projectDirectory(input.original, "alpha"));
    const mailbox = must(
      project.query<{ uuid: string }, []>("SELECT uuid FROM inbox_mailboxes").get(),
      "mailbox",
    ).uuid;
    const ids = [...facts.keys()];
    const id = (i: number) => must(ids[i], "message");
    const alternate = Bun.SHA256.hash("other bytes", "hex");
    project.run(
      "INSERT INTO inbox_replays(mailbox_id,source_key,message_id) SELECT mailbox_id,?,id FROM inbox_messages WHERE uuid=?",
      ["sha256:" + alternate, id(0)],
    );
    project.run("UPDATE inbox_messages SET source_message_id=NULL WHERE status='draft'");
    project.close();
    const source = openDatabase(input.original, INSTANCE_DATABASE);
    const staged = openDatabase(input.staged, INSTANCE_DATABASE);
    const at = "2026-01-01T00:00:00.000Z";
    let n = 0;
    function add(i: number, served: Array<string>, changes: Record<string, unknown> = {}) {
      const message = id(i);
      const route = {
        envelope: served,
        remaining: [],
        review: [],
        sweptAt: null,
        unknownReceipt: false,
        scanPending: false,
        hash: facts.get(message)?.digest,
        copies: [{ project: "alpha", message, mailbox, served }],
        ...changes,
      };
      const name = "ses-" + ++n;
      for (const instance of [source, staged]) {
        instance.run(
          `INSERT INTO inbox_intake(ses_id,bucket,object_key,recipients_json,source,state,next_attempt_at,received_at,created_at,updated_at)
 VALUES(?,'bucket',?,?,'sns','kept',?,?,?,?)`,
          [name, name, JSON.stringify(route), at, at, at, at],
        );
      }
    }
    const local = ["team+tag@alpha.test"];
    add(0, local);
    add(0, ["alias@other.test"]);
    add(0, ["never@duplicate.test"], { hash: alternate });
    add(1, local, { sweptAt: at });
    add(2, local, { unknownReceipt: true });
    add(3, local, { review: local });
    add(4, local, { scanPending: true });
    add(5, local, { envelope: [...local, "unserved@else.test"] });
    add(6, local, { hash: alternate });
    add(7, local, { unknownReceipt: undefined });
    add(8, local);
    add(8, local, {
      copies: [{ project: "alpha", mailbox: crypto.randomUUID(), message: id(8), served: local }],
    });
    source.close();
    staged.close();
    withLegacyEvidence(input.original, (evidence) => createMigrationCopy(evidence).copy(input));
    withLegacyEvidence(input.original, (evidence) => createMigrationCopy(evidence).verify(input));
    const db = openDatabase(input.staged, INSTANCE_DATABASE);
    try {
      // The original is instance schema 7, the staged copy migrated to the latest:
      // intake rows copied across the 0011 column carry its empty default.
      expect(db.query("SELECT DISTINCT envelope_from FROM inbox_intake").all()).toEqual([
        { envelope_from: "" },
      ]);
      const first = readEvidence(db, id(0));
      expect(first.state).toBe("complete");
      expect(first.sources[0]?.matches).toEqual([
        { recipient: local[0]! },
        { recipient: "alias@other.test" },
      ]);
      for (const index of [1, 2, 3, 4, 5, 6, 7, 9]) {
        expect(readEvidence(db, id(index)).state).toBe("unknown");
      }
      expect(readEvidence(db, id(8)).state).toBe("conflicting");
      expect(readEvidence(db, drafts[0]!).sources[0]?.origin).toBe("native");
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
