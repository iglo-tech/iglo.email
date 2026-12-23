import type { ErrorLogger } from "@/app";
import { createLoop } from "@/loops/loop";
import { PURGE_INTERVAL_MS } from "@/loops/purge";
import type { InboxStore } from "@/inbox/store";

export function createInboxPurge(store: InboxStore, logger: Pick<ErrorLogger, "error">) {
  return createLoop<Array<string>>({
    db: store.db,
    clock: store.clock,
    logger,
    intervalMs: PURGE_INTERVAL_MS,
    leaseMs: 1,
    pauseMs: 250,
    batchSize: 25,
    claim: (now, _, limit) => store.claimExpired(now, limit),
    process: (files) => store.files.discard(files),
  });
}
