import type { Database } from "bun:sqlite";
import type { PushPayload } from "@/inbox/types";

export function enqueuePush(db: Database, payload: PushPayload, now: Date) {
  if (!db.inTransaction) {
    throw new Error("Push enqueue requires a transaction");
  }
  return db.run(
    `INSERT INTO push_outbox(subscription_id,dedupe,payload_json,next_attempt_at,expires_at)
SELECT id,?,?,?,? FROM push_subscriptions WHERE true ON CONFLICT(subscription_id,dedupe) DO NOTHING`,
    [
      payload.id,
      JSON.stringify(payload),
      now.toISOString(),
      new Date(now.getTime() + 86_400_000).toISOString(),
    ],
  ).changes;
}
