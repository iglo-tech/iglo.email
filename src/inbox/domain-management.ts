import type { Database } from "bun:sqlite";
import { HttpError } from "@/server/response";

export function assertNoInboxHandoff(db: Database): void {
  if (db.query("SELECT 1 FROM inbox_messages WHERE status='sending' LIMIT 1").get()) {
    throw new HttpError(409, "An Inbox send is in progress. Try again after it finishes.");
  }
}
