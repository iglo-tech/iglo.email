// Campaign runner persistence adapted from listmonk cmd/manager_store.go and
// queries/campaigns.sql (next-campaigns, update-campaign-counts, update-campaign-status) at
// 6fcd95f. Callers hold the write transaction where a step must be atomic.
import type { Database } from "bun:sqlite";
import { prepareNamedQueries } from "@/db/queries";
import sql from "@/campaigns/runner/store.sql" with { type: "text" };
import type { ContentType } from "@/campaigns/store";

export interface RunnableCampaign {
  id: bigint;
  uuid: string;
  type: "regular" | "optin";
  name: string;
  subject: string;
  from_email: string;
  body: string;
  altbody: string | null;
  content_type: ContentType;
  headers: string;
  attribs: string;
  messenger: string;
  template_id: bigint | null;
  status: string;
  last_subscriber_id: bigint;
  max_subscriber_id: bigint;
  runner_generation: bigint;
}
export type DeliveryStatus = "sent" | "failed" | "unknown" | "skipped";

/** The deliveries a stopped runner left unfinished for one campaign, and the range they span. */
export interface AbandonedDeliveries {
  count: number;
  first: bigint | null;
  last: bigint | null;
}
export function createRunnerStore(db: Database) {
  const q = prepareNamedQueries(db, [{ name: "campaigns/runner/store", sql }]);
  return {
    due(now: string): Array<bigint> {
      return (q.get("due-campaigns").all(now) as Array<{ id: bigint }>).map((r) => r.id);
    },
    /** Takes the lease when the campaign is due and no live lease holds it. */
    acquire(id: bigint, token: string, until: string, now: string): RunnableCampaign | null {
      return q.get("acquire-campaign").get(id, token, until, now) as RunnableCampaign | null;
    },
    listIds(id: bigint): Array<bigint> {
      return (q.get("campaign-list-ids").all(id) as Array<{ list_id: bigint }>).map(
        (r) => r.list_id,
      );
    },
    mediaIds(id: bigint): Array<bigint> {
      return (q.get("campaign-media-ids").all(id) as Array<{ media_id: bigint }>).map(
        (r) => r.media_id,
      );
    },
    /** Records to_send and max_subscriber_id and sets the campaign running. */
    start(id: bigint, token: string, toSend: bigint, max: bigint, now: string) {
      return q.get("start-campaign").get(id, toSend, max, now, token) as {
        last_subscriber_id: bigint;
        max_subscriber_id: bigint;
      } | null;
    },
    renew(id: bigint, token: string, until: string): boolean {
      return q.get("renew-lease").run(id, token, until).changes > 0;
    },
    release(id: bigint, token: string): void {
      q.get("release-lease").run(id, token);
    },
    state(id: bigint) {
      return q.get("campaign-run-state").get(id) as {
        status: string;
        runner_lease: string | null;
        runner_generation: bigint;
        last_subscriber_id: bigint;
        max_subscriber_id: bigint;
      } | null;
    },
    /** The writes below are false once the lease has passed to another holder. */
    advance(id: bigint, token: string, cursor: bigint, now: string): boolean {
      return q.get("advance-cursor").run(id, cursor, now, token).changes > 0;
    },
    /** Moves the cursor back to `cursor` while this runner still holds the lease. */
    rewind(id: bigint, token: string, cursor: bigint, now: string): void {
      q.get("rewind-cursor").run(id, token, cursor, now);
    },
    addSent(id: bigint, token: string, count: number, now: string): boolean {
      return count <= 0 || q.get("add-sent").run(id, count, now, token).changes > 0;
    },
    /** False when the subscriber already has a delivery for this campaign. */
    claim(id: bigint, subscriberId: bigint, now: string): boolean {
      return q.get("claim-delivery").run(id, subscriberId, now).changes > 0;
    },
    settle(
      id: bigint,
      token: string,
      subscriberId: bigint,
      status: DeliveryStatus,
      at: string,
      reason: string | null = null,
    ): boolean {
      return q.get("set-delivery").run(id, subscriberId, status, at, reason, token).changes > 0;
    },
    /** Releases a claim whose message was never handed to the emailer. */
    unclaim(id: bigint, token: string, subscriberId: bigint): boolean {
      return q.get("unclaim-delivery").run(id, subscriberId, token).changes > 0;
    },
    /** Marks claims left by a stopped runner as unknown and returns their range. */
    claimedCampaigns(): Array<{ id: bigint; name: string }> {
      return q.get("claimed-campaigns").all() as Array<{ id: bigint; name: string }>;
    },
    abandon(id: bigint, now: string): AbandonedDeliveries {
      const found = q.get("abandoned-deliveries").get(id) as {
        count: bigint;
        first: bigint | null;
        last: bigint | null;
      };
      if (found.count > 0n) {
        q.get("mark-abandoned").run(id, now);
      }
      return {
        count: Number(found.count),
        first: found.first,
        last: found.last,
      };
    },
    finish(id: bigint, now: string): boolean {
      return q.get("finish-campaign").run(id, now).changes > 0;
    },
    /** The runner's own pause of the run it opened at `generation`. */
    pause(id: bigint, token: string, generation: bigint, now: string): boolean {
      return q.get("pause-campaign").run(id, now, token, generation).changes > 0;
    },
    cancel(id: bigint, now: string): boolean {
      q.get("clear-wait-queue").run(id);
      return q.get("cancel-campaign").run(id, now).changes > 0;
    },
    /**
     * The latest campaign delivery counted by the marketing frequency cap, or null.
     * `outstanding` is set while a claim awaits its outcome: it holds the cap at any age.
     */
    lastDelivery(subscriberId: bigint): { at: string; outstanding: boolean } | null {
      const row = q.get("last-delivery").get(subscriberId) as {
        at: string | null;
        outstanding: bigint;
      } | null;
      return row?.at ? { at: row.at, outstanding: row.outstanding === 1n } : null;
    },
    counts(id: bigint) {
      return q.get("campaign-counts").get(id) as {
        id: bigint;
        name: string;
        status: string;
        sent: number;
        to_send: number;
        runner_generation: bigint;
      } | null;
    },
    dueWaitQueue(
      id: bigint,
      now: string,
      limit: number,
    ): Array<{ subscriber_id: bigint; attempts: number }> {
      return (
        q.get("due-wait-queue").all(id, now, limit) as Array<{
          subscriber_id: bigint;
          attempts: bigint;
        }>
      ).map((row) => ({ subscriber_id: row.subscriber_id, attempts: Number(row.attempts) }));
    },
    dequeueWait(id: bigint, subscriberId: bigint): void {
      q.get("dequeue-wait").run(id, subscriberId);
    },
    enqueueWait(id: bigint, subscriberId: bigint, attempts: number, nextAttemptAt: string): void {
      q.get("enqueue-wait").run(id, subscriberId, attempts, nextAttemptAt);
    },
    nextWaitAt(id: bigint): string | null {
      return (q.get("next-wait-at").get(id) as { at: string | null } | null)?.at ?? null;
    },
    isWaiting(id: bigint, subscriberId: bigint): boolean {
      return q.get("is-waiting").get(id, subscriberId) !== null;
    },
    clearWaitQueue(id: bigint): void {
      q.get("clear-wait-queue").run(id);
    },
    close: () => q.close(),
  };
}
export type RunnerStore = ReturnType<typeof createRunnerStore>;
