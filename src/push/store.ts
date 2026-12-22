// Native (docs/design/16-inbox.md, sections 3.3 and 8): the push tables of instance.db.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { Clock } from "@/clock";
import { writeTransaction } from "@/db/transaction";
import type { PushPayload, PushSubscriptionInput, PushSubscriptionRecord } from "@/inbox/types";
import { must } from "@/invariant";
import { HttpError } from "@/server/response";

export const MAX_SUBSCRIPTIONS = 20;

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

export interface PushTarget {
  readonly id: bigint;
  readonly uuid: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

export interface PushClaim {
  readonly id: bigint;
  readonly target: PushTarget;
  readonly payload: string;
  readonly attempts: number;
  readonly expiresAt: string;
}

const TARGET = "id,uuid,endpoint,p256dh,auth";
const RECORD = "uuid,label,created_at,last_success_at,last_error";

export function createPushStore(db: Database, clock: Clock) {
  const one = <T>(sql: string, ...values: Array<SQLQueryBindings>) =>
    db.query<T, Array<SQLQueryBindings>>(sql).get(...values);
  const all = <T>(sql: string, ...values: Array<SQLQueryBindings>) =>
    db.query<T, Array<SQLQueryBindings>>(sql).all(...values);
  const now = () => clock.now().toISOString();

  /** An endpoint the browser replaced meanwhile is not this attempt's to judge. */
  const failed = (target: PushTarget, error: string) =>
    db.run(
      "UPDATE push_subscriptions SET failures=failures+1,last_error=? WHERE id=? AND endpoint=?",
      [error, target.id, target.endpoint],
    );
  const succeeded = (target: PushTarget) =>
    db.run(
      "UPDATE push_subscriptions SET failures=0,last_error=NULL,last_success_at=? WHERE id=? AND endpoint=?",
      [now(), target.id, target.endpoint],
    );
  const gone = (target: PushTarget) =>
    db.run("DELETE FROM push_subscriptions WHERE id=? AND endpoint=?", [
      target.id,
      target.endpoint,
    ]);

  return {
    vapidKey: () =>
      one<{ public_key: string; private_key_jwk: string }>(
        "SELECT public_key,private_key_jwk FROM push_vapid_key WHERE id=1",
      ),
    /** The first key stored stays. */
    createVapidKey(publicKey: string, privateJwk: string) {
      db.run("INSERT OR IGNORE INTO push_vapid_key(id,public_key,private_key_jwk) VALUES(1,?,?)", [
        publicKey,
        privateJwk,
      ]);
    },
    list: () => all<PushSubscriptionRecord>(`SELECT ${RECORD} FROM push_subscriptions ORDER BY id`),
    target: (uuid: string) =>
      one<PushTarget>(`SELECT ${TARGET} FROM push_subscriptions WHERE uuid=?`, uuid),
    /** An upsert by endpoint; `old_endpoint` moves that record, `refresh` never adds one. */
    save(input: PushSubscriptionInput): PushSubscriptionRecord {
      return writeTransaction(db, () => {
        const find = (endpoint: string) =>
          one<{ id: bigint }>("SELECT id FROM push_subscriptions WHERE endpoint=?", endpoint);
        const existing = find(input.endpoint);
        const replaced =
          input.old_endpoint && input.old_endpoint !== input.endpoint
            ? find(input.old_endpoint)
            : null;
        if (replaced && existing) {
          db.run("DELETE FROM push_subscriptions WHERE id=?", [replaced.id]);
        }
        const id = existing?.id ?? replaced?.id;
        if (id === undefined) {
          if (input.refresh) {
            throw new HttpError(404);
          }
          const count = must(
            one<{ n: bigint }>("SELECT count(*) n FROM push_subscriptions"),
            "subscription count",
          );
          if (count.n >= MAX_SUBSCRIPTIONS) {
            throw new HttpError(
              409,
              `At most ${MAX_SUBSCRIPTIONS} devices: remove one you no longer use`,
            );
          }
          return must(
            one<PushSubscriptionRecord>(
              `INSERT INTO push_subscriptions(uuid,endpoint,p256dh,auth,label,created_at)
VALUES(?,?,?,?,?,?) RETURNING ${RECORD}`,
              crypto.randomUUID(),
              input.endpoint,
              input.keys.p256dh,
              input.keys.auth,
              input.label,
              now(),
            ),
            "subscription",
          );
        }
        return must(
          one<PushSubscriptionRecord>(
            `UPDATE push_subscriptions SET endpoint=?,p256dh=?,auth=?,label=?,
failures=iif(endpoint=?,failures,0),last_error=iif(endpoint=?,last_error,NULL) WHERE id=? RETURNING ${RECORD}`,
            input.endpoint,
            input.keys.p256dh,
            input.keys.auth,
            input.label,
            input.endpoint,
            input.endpoint,
            id,
          ),
          "subscription",
        );
      });
    },
    remove: (uuid: string) =>
      writeTransaction(
        db,
        () => !!one("DELETE FROM push_subscriptions WHERE uuid=? RETURNING id", uuid),
      ),
    /** A previous process left its claims: this one is the only sender. */
    recover() {
      db.run("UPDATE push_outbox SET lease_until=NULL WHERE lease_until IS NOT NULL");
    },
    /** Runs in the loop's transaction. `free` is how many more a subscription may have in flight. */
    claim(at: Date, leaseUntil: Date, free: (subscription: bigint) => number): Array<PushClaim> {
      const time = at.toISOString();
      db.run("DELETE FROM push_outbox WHERE expires_at<=?", [time]);
      const claims: Array<PushClaim> = [];
      for (const target of all<PushTarget>(
        `SELECT ${TARGET} FROM push_subscriptions ORDER BY id`,
      )) {
        const slots = free(target.id);
        if (slots < 1) {
          continue;
        }
        for (const row of all<{
          id: bigint;
          payload_json: string;
          attempts: bigint;
          expires_at: string;
        }>(
          `SELECT id,payload_json,attempts,expires_at FROM push_outbox
WHERE subscription_id=? AND next_attempt_at<=? AND (lease_until IS NULL OR lease_until<=?)
ORDER BY next_attempt_at,id LIMIT ?`,
          target.id,
          time,
          time,
          slots,
        )) {
          db.run("UPDATE push_outbox SET lease_until=? WHERE id=?", [
            leaseUntil.toISOString(),
            row.id,
          ]);
          claims.push({
            id: row.id,
            target,
            payload: row.payload_json,
            attempts: Number(row.attempts) + 1,
            expiresAt: row.expires_at,
          });
        }
      }
      return claims;
    },
    delivered(claim: PushClaim) {
      writeTransaction(db, () => {
        db.run("DELETE FROM push_outbox WHERE id=?", [claim.id]);
        succeeded(claim.target);
      });
    },
    retry(claim: PushClaim, error: string, at: Date) {
      writeTransaction(db, () => {
        db.run("UPDATE push_outbox SET attempts=?,next_attempt_at=?,lease_until=NULL WHERE id=?", [
          claim.attempts,
          at.toISOString(),
          claim.id,
        ]);
        failed(claim.target, error);
      });
    },
    drop(claim: PushClaim, error: string) {
      writeTransaction(db, () => {
        db.run("DELETE FROM push_outbox WHERE id=?", [claim.id]);
        failed(claim.target, error);
      });
    },
    gone: (target: PushTarget) => writeTransaction(db, () => void gone(target)),
    succeeded: (target: PushTarget) => writeTransaction(db, () => void succeeded(target)),
    failed: (target: PushTarget, error: string) =>
      writeTransaction(db, () => void failed(target, error)),
  };
}
export type PushStore = ReturnType<typeof createPushStore>;
