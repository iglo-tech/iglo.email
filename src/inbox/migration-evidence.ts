import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { linkCopies } from "@/inbox/domain-copies";
import { localAddress } from "@/inbox/native-sender";
import { historicalNativeEvidence } from "@/inbox/evidence";
import type { Evidence } from "@/inbox/evidence";
import { originalDatabase } from "@/inbox/migration-copy";
import { check, directory } from "@/inbox/migration-files";
import { legacyReceipts } from "@/intake/domain-evidence";
import { must } from "@/invariant";
import { INSTANCE_DATABASE, PROJECT_DATABASE, PROJECTS, projectDirectory } from "@/projects/layout";
import { SLUG_PATTERN } from "@/projects/registry";

function unknown(reason: string): Evidence {
  return { state: "unknown", origin: "legacy", reason, digest: null, source: "", matches: [] };
}

function classify(
  db: Database,
  receipts: ReturnType<typeof legacyReceipts>,
  slug: string,
  uuid: string,
): Evidence {
  const message = must(
    db
      .query<{ direction: string; status: string }, [string]>(
        "SELECT direction,status FROM inbox_messages WHERE uuid=?",
      )
      .get(uuid),
    "legacy message",
  );
  if (message.direction === "outbound") {
    return historicalNativeEvidence(db, uuid) ?? unknown("unverified-outbound");
  }
  check(message.direction === "inbound" && message.status === "received");
  const recipients = new Set<string>();
  const sources = new Set<string>();
  let digest: string | null = null;
  let uncertain = false;
  let conflict = false;
  for (const { project, link, served, intact, reference } of receipts(uuid)) {
    if (project !== slug) {
      conflict = true;
      continue;
    }
    const { messages, intake } = linkCopies(db, [link]);
    // A semantic duplicate has its own replay and cannot attest to the stored bytes.
    if (intake.duplicateCopies) {
      continue;
    }
    const proof = messages.get(uuid);
    if (!proof?.exact || !link.digest) {
      conflict = true;
      continue;
    }
    if (
      !intact ||
      proof.sweep ||
      proof.upgraded ||
      proof.incomplete ||
      proof.unmatched ||
      !proof.signed.size ||
      !/^[0-9a-f]{64}$/.test(link.digest) ||
      served.some((address) => !localAddress(address))
    ) {
      uncertain = true;
      continue;
    }
    digest = link.digest;
    sources.add(reference);
    for (const recipient of served) {
      recipients.add(recipient);
    }
  }
  if (!digest) {
    return unknown(
      conflict ? "source-mismatch" : uncertain ? "incomplete-receipt" : "no-retained-copy",
    );
  }
  return {
    state: conflict ? "conflicting" : uncertain ? "unknown" : "complete",
    origin: "legacy-ses",
    reason: conflict ? "source-mismatch" : uncertain ? "incomplete-receipt" : "signed-envelope",
    source: JSON.stringify([...sources]),
    digest,
    matches: [...recipients].map((recipient) => ({ recipient })),
  };
}

export function withLegacyEvidence<T>(
  original: string,
  work: (evidence: (slug: string, uuid: string) => Evidence) => T,
): T {
  directory(original);
  const instance = originalDatabase(join(original, INSTANCE_DATABASE));
  let current: { slug: string; db: Database } | undefined;
  try {
    const receipts = legacyReceipts(instance);
    return work((slug, uuid) => {
      if (current?.slug !== slug) {
        check(SLUG_PATTERN.test(slug));
        directory(join(original, PROJECTS));
        const root = projectDirectory(original, slug);
        directory(root);
        current?.db.close();
        current = { slug, db: originalDatabase(join(root, PROJECT_DATABASE)) };
      }
      return classify(current.db, receipts, slug, uuid);
    });
  } finally {
    current?.db.close();
    instance.close();
  }
}
