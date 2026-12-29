// Native (docs/design/16-inbox.md, sections 3.3 and 8): the push tables of instance.db.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import type { OwnerNotification } from "@/intake/loop";
import type { Clock } from "@/clock";
import { writeTransaction } from "@/db/transaction";
import type { PushPayload, PushSubscriptionInput, PushSubscriptionRecord } from "@/inbox/types";
import { must } from "@/invariant";
import { HttpError } from "@/server/response";

export const MAX_SUBSCRIPTIONS = 20;
export const OTHER_KEY =
  "This device was set up with another server key: turn notifications on again";

export function enqueuePush(db: Database, project: string, payload: PushPayload, now: Date) {
  if (!db.inTransaction) {
    throw new Error("Push enqueue requires a transaction");
  }
  return db.run(
    `INSERT INTO push_outbox(subscription_id,project,dedupe,payload_json,next_attempt_at,expires_at)
SELECT id,?,?,?,?,? FROM push_subscriptions WHERE true ON CONFLICT(subscription_id,dedupe) DO NOTHING`,
    [
      project,
      payload.id,
      JSON.stringify(payload),
      now.toISOString(),
      new Date(now.getTime() + 86_400_000).toISOString(),
    ],
  ).changes;
}

export function createOwnerPush(db: Database) {
  const owner = new ScopedInboxReads(db, { kind: "owner" });
  return ({ message, thread, push }: OwnerNotification, now: Date) => {
    if (!db.inTransaction) {
      throw new Error("Push enqueue requires a transaction");
    }
    if (!db.query("SELECT 1 FROM push_subscriptions LIMIT 1").get()) {
      return 0;
    }
    // The existing outbox requires text. An empty origin denotes a copy with no former project.
    return enqueuePush(
      db,
      "",
      {
        id: message,
        tag: message,
        title: push.from.name || push.from.address,
        body: [push.subject, push.snippet].filter(Boolean).join(" — ").slice(0, 300),
        url: `/_/inbox/_/t/${thread}`,
        badge: owner.unread(0).unread,
      },
      now,
    );
  };
}

/** Forgets everything queued, for every device. Runs in the caller's transaction. */
export function removeQueued(db: Database) {
  if (!db.inTransaction) {
    throw new Error("Removing the queue requires a transaction");
  }
  db.run("DELETE FROM push_outbox");
}

/** Forgets every device, with what waits for it. Runs in the caller's transaction. */
export function removeDevices(db: Database) {
  if (!db.inTransaction) {
    throw new Error("Removing the devices requires a transaction");
  }
  // Both by name: the CLI's connection does not enforce foreign keys.
  removeQueued(db);
  db.run("DELETE FROM push_subscriptions");
}

/** Forgets one device, with what waits for it. Runs in the caller's transaction. */
export function removeDevice(db: Database, uuid: string) {
  if (!db.inTransaction) {
    throw new Error("Removing a device requires a transaction");
  }
  db.run("DELETE FROM push_subscriptions WHERE uuid=?", [uuid]);
}

export interface PushTarget {
  readonly id: bigint;
  /** 1 when the subscription was made with the server's present key. */
  readonly current: bigint;
  readonly uuid: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

export interface PushClaim {
  readonly id: bigint;
  /** This claim's lease: a row claimed again since is not this attempt's to settle. */
  readonly lease: string;
  readonly target: PushTarget;
  /** The slug whose mail this announces. */
  readonly project: string;
  readonly payload: string;
  readonly attempts: number;
  readonly expiresAt: string;
}

const SERVER_KEY = "(SELECT public_key FROM push_vapid_key WHERE id=1)";
const TARGET = `id,uuid,endpoint,p256dh,auth,vapid_key IS ${SERVER_KEY} current`;
/** The app shows `last_error` after "The last notification failed: ". */
const RECORD = `uuid,label,created_at,last_success_at,CASE
WHEN vapid_key IS NOT ${SERVER_KEY} THEN '${OTHER_KEY}'
WHEN expired>0 THEN expired||iif(expired=1,' notification',' notifications')||' expired unsent'||coalesce('. '||last_error,'')
ELSE last_error END last_error`;

export function createPushStore(db: Database, clock: Clock) {
  const one = <T>(sql: string, ...values: Array<SQLQueryBindings>) =>
    db.query<T, Array<SQLQueryBindings>>(sql).get(...values);
  const all = <T>(sql: string, ...values: Array<SQLQueryBindings>) =>
    db.query<T, Array<SQLQueryBindings>>(sql).all(...values);
  const now = () => clock.now().toISOString();

  /** An endpoint the browser replaced meanwhile is not this attempt's to judge. */
  const failed = (target: PushTarget, error: string) =>
    db.run(
      "UPDATE push_subscriptions SET failures=failures+1,last_error=? WHERE uuid=? AND endpoint=?",
      [error, target.uuid, target.endpoint],
    );
  const succeeded = (target: PushTarget) =>
    db.run(
      "UPDATE push_subscriptions SET failures=0,last_error=NULL,expired=0,last_success_at=? WHERE uuid=? AND endpoint=?",
      [now(), target.uuid, target.endpoint],
    );
  const gone = (target: PushTarget) =>
    db.run("DELETE FROM push_subscriptions WHERE uuid=? AND endpoint=?", [
      target.uuid,
      target.endpoint,
    ]);
  const unbind = (target: PushTarget) =>
    db.run("UPDATE push_subscriptions SET vapid_key='' WHERE uuid=? AND endpoint=?", [
      target.uuid,
      target.endpoint,
    ]);
  const remove = (claim: PushClaim) =>
    db.run("DELETE FROM push_outbox WHERE id=? AND lease_until=?", [claim.id, claim.lease]);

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
    /**
     * An upsert by endpoint; `old_endpoint` moves that record. `refresh` never adds one, and does
     * not revive a subscription made with another key than `serverKey`. `permit` runs first in
     * the same transaction and throws when the caller may no longer write.
     */
    save(
      input: PushSubscriptionInput,
      serverKey: string,
      permit: () => void,
    ): PushSubscriptionRecord {
      return writeTransaction(db, () => {
        permit();
        const find = (endpoint: string) =>
          one<{ id: bigint; vapid_key: string }>(
            "SELECT id,vapid_key FROM push_subscriptions WHERE endpoint=?",
            endpoint,
          );
        const existing = find(input.endpoint);
        const replaced =
          input.old_endpoint && input.old_endpoint !== input.endpoint
            ? find(input.old_endpoint)
            : null;
        // Neither record a refresh touches may be another key's: a new endpoint keeps its key.
        if (
          input.refresh &&
          [existing, replaced].some((record) => record && record.vapid_key !== serverKey)
        ) {
          throw new HttpError(404);
        }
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
              `INSERT INTO push_subscriptions(uuid,endpoint,p256dh,auth,label,created_at,vapid_key)
VALUES(?,?,?,?,?,?,?) RETURNING ${RECORD}`,
              crypto.randomUUID(),
              input.endpoint,
              input.keys.p256dh,
              input.keys.auth,
              input.label,
              now(),
              serverKey,
            ),
            "subscription",
          );
        }
        return must(
          one<PushSubscriptionRecord>(
            `UPDATE push_subscriptions SET endpoint=?,p256dh=?,auth=?,label=?,vapid_key=?,
failures=iif(endpoint=?,failures,0),last_error=iif(endpoint=?,last_error,NULL),
expired=iif(endpoint=?,expired,0) WHERE id=? RETURNING ${RECORD}`,
            input.endpoint,
            input.keys.p256dh,
            input.keys.auth,
            input.label,
            serverKey,
            input.endpoint,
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
    /** Runs in the loop's transaction. `free` is how many more a device may have in flight. */
    claim(at: Date, leaseUntil: Date, free: (device: string) => number): Array<PushClaim> {
      const time = at.toISOString();
      const lease = leaseUntil.toISOString();
      for (const row of all<{ subscription_id: bigint }>(
        `DELETE FROM push_outbox WHERE expires_at<=? AND (lease_until IS NULL OR lease_until<=?)
RETURNING subscription_id`,
        time,
        time,
      )) {
        db.run("UPDATE push_subscriptions SET expired=expired+1 WHERE id=?", [row.subscription_id]);
      }
      const claims: Array<PushClaim> = [];
      for (const target of all<PushTarget>(
        `SELECT ${TARGET} FROM push_subscriptions WHERE vapid_key=${SERVER_KEY} ORDER BY id`,
      )) {
        const slots = free(target.uuid);
        if (slots < 1) {
          continue;
        }
        for (const row of all<{
          id: bigint;
          project: string;
          payload_json: string;
          attempts: bigint;
          expires_at: string;
        }>(
          `SELECT id,project,payload_json,attempts,expires_at FROM push_outbox
WHERE subscription_id=? AND next_attempt_at<=? AND (lease_until IS NULL OR lease_until<=?)
ORDER BY next_attempt_at,id LIMIT ?`,
          target.id,
          time,
          time,
          slots,
        )) {
          db.run("UPDATE push_outbox SET lease_until=? WHERE id=?", [lease, row.id]);
          claims.push({
            id: row.id,
            lease,
            target,
            project: row.project,
            payload: row.payload_json,
            attempts: Number(row.attempts) + 1,
            expiresAt: row.expires_at,
          });
        }
      }
      return claims;
    },
    /** Whether a claimed row is still queued, and still this claim's. */
    holds: (claim: PushClaim) =>
      !!one("SELECT 1 FROM push_outbox WHERE id=? AND lease_until=?", claim.id, claim.lease),
    defer(claim: PushClaim, at: Date) {
      db.run(
        "UPDATE push_outbox SET lease_until=NULL,next_attempt_at=? WHERE id=? AND lease_until=?",
        [at.toISOString(), claim.id, claim.lease],
      );
    },
    discard: (claim: PushClaim) => writeTransaction(db, () => void remove(claim)),
    /** Forgets what is queued for one project. */
    forgetProject: (project: string) =>
      writeTransaction(db, () => void db.run("DELETE FROM push_outbox WHERE project=?", [project])),
    delivered(claim: PushClaim) {
      writeTransaction(db, () => {
        remove(claim);
        succeeded(claim.target);
      });
    },
    retry(claim: PushClaim, error: string, at: Date) {
      writeTransaction(db, () => {
        db.run(
          "UPDATE push_outbox SET attempts=?,next_attempt_at=?,lease_until=NULL WHERE id=? AND lease_until=?",
          [claim.attempts, at.toISOString(), claim.id, claim.lease],
        );
        failed(claim.target, error);
      });
    },
    drop(claim: PushClaim, error: string) {
      writeTransaction(db, () => {
        remove(claim);
        failed(claim.target, error);
      });
    },
    /** Its rows wait: they go with the record when the device is set up again. */
    unbind(target: PushTarget, claim?: PushClaim) {
      writeTransaction(db, () => {
        unbind(target);
        failed(target, OTHER_KEY);
        if (claim) {
          db.run("UPDATE push_outbox SET lease_until=NULL WHERE id=? AND lease_until=?", [
            claim.id,
            claim.lease,
          ]);
        }
      });
    },
    gone: (target: PushTarget) => writeTransaction(db, () => void gone(target)),
    succeeded: (target: PushTarget) => writeTransaction(db, () => void succeeded(target)),
    failed: (target: PushTarget, error: string) =>
      writeTransaction(db, () => void failed(target, error)),
  };
}
export type PushStore = ReturnType<typeof createPushStore>;
