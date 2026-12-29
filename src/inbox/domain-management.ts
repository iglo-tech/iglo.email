import type { Database } from "bun:sqlite";
import type { Clock } from "@/clock";
import { domainSnapshot, updateDomains } from "@/projects/domains";
import { sendingHeld } from "@/settings/hold";
import { HttpError } from "@/server/response";

export function assertNoInboxHandoff(db: Database): void {
  if (db.query("SELECT 1 FROM inbox_messages WHERE status='sending' LIMIT 1").get()) {
    throw new HttpError(409, "An Inbox send is in progress. Try again after it finishes.");
  }
}

export type DomainManagement = ReturnType<typeof createDomainManagement>;

/** Only the explicitly activated instance runtime supplies this capability. */
export function createDomainManagement(
  db: Database,
  inbox: { assertWritable(): void; held(): boolean },
  served: (slug: string) => Database | undefined,
) {
  function assertPublication() {
    assertNoInboxHandoff(db);
  }
  function writable() {
    inbox.assertWritable();
    if (sendingHeld(db)) {
      throw new HttpError(409, "Domain assignments are held during instance restore.");
    }
    assertPublication();
  }
  function project(slug: string) {
    const current = served(slug);
    if (!current || sendingHeld(current)) {
      throw new HttpError(409, "Project unavailable or held. Reload before saving.");
    }
  }
  return {
    assertPublication,
    assertDeletion(slug: string) {
      if (inbox.held() || sendingHeld(db)) {
        throw new HttpError(409, "Project deletion is held during Inbox restore.");
      }
      assertPublication();
      project(slug);
    },
    snapshot() {
      return { ...domainSnapshot(db), staged: false };
    },
    update(
      revision: number,
      mappings: Parameters<typeof updateDomains>[2],
      clock: Clock,
      revalidate: () => void,
    ) {
      const snapshot = updateDomains(db, revision, mappings, clock, {
        publication() {
          revalidate();
          writable();
        },
        project,
      });
      return { ...snapshot, staged: false };
    },
  };
}
