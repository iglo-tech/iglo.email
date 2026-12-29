import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_DATABASE, projectDirectory } from "@/projects/layout";

export function removeStagedMail(staged: string, slugs: ReadonlyArray<string>) {
  for (const slug of slugs) {
    const directory = projectDirectory(staged, slug);
    const db = new Database(join(directory, PROJECT_DATABASE), { readwrite: true });
    try {
      db.run("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL");
      db.transaction(() => {
        db.run(
          "DELETE FROM inbox_mailboxes; DELETE FROM inbox_address_changes; DELETE FROM inbox_state",
        );
      })();
    } finally {
      db.close(true);
    }
    rmSync(join(directory, "inbox"), { recursive: true, force: true });
  }
}
