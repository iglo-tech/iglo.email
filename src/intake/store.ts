import type { Verdicts } from "@/inbox/deliver";
import type { App } from "@/app";
import { writeTransaction } from "@/db/transaction";
import type { Address, PushPayload, UnroutedMessage } from "@/inbox/types";
import type { Notice } from "@/intake/adapter";
import { enqueuePush } from "@/push/store";

export const minute = 60_000;
const day = 1440 * minute;
export interface Row {
  id: bigint;
  ses_id: string;
  bucket: string;
  object_key: string;
  recipients_json: string;
  verdicts_json: string;
  state: "pending" | "unrouted" | "delivered";
  source: "sweep" | "sns";
  attempts: bigint;
  received_at: string;
  from_name: string;
  from_address: string;
  subject: string;
}
interface Routing {
  remaining: Array<string>;
  mailboxes: Array<string>;
}

function strings(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
export function routing(row: Row): Routing {
  const value: unknown = JSON.parse(row.recipients_json);
  if (
    !value ||
    typeof value !== "object" ||
    !("remaining" in value) ||
    !("mailboxes" in value) ||
    !strings(value.remaining) ||
    !strings(value.mailboxes)
  ) {
    throw new Error("Invalid intake recipients");
  }
  return { remaining: value.remaining, mailboxes: value.mailboxes };
}
export function storedVerdicts(row: Row) {
  const value: unknown = JSON.parse(row.verdicts_json);
  if (!value || typeof value !== "object") {
    throw new Error("Invalid intake verdicts");
  }
  const checks: {
    spam?: unknown;
    virus?: unknown;
    dmarc?: unknown;
    dkim?: unknown;
    spf?: unknown;
    policy?: unknown;
  } = value;
  const result: Verdicts = {};
  for (const name of ["spam", "virus", "spf", "dkim", "dmarc", "policy"] as const) {
    const status: unknown = checks[name];
    if (typeof status === "string") {
      result[name] = status;
    }
  }
  return result;
}

export function intakeStore(
  { db, clock }: Pick<App, "db" | "clock">,
  attention: (line: string) => void,
) {
  const at = () => clock.now().toISOString();
  let nextReminder = 0;
  const counts = () => {
    const cutoff = new Date(clock.now().getTime() - 10 * minute).toISOString();
    const row = db
      .query<{ waiting: bigint; unrouted: bigint }, [string]>(`
      SELECT count(*) FILTER (WHERE state='failed' OR
        (state='pending' AND (received_at<=? OR error<>'' OR attempts>1))) AS waiting,
        count(*) FILTER (WHERE state='unrouted') AS unrouted
      FROM inbox_intake WHERE state IN ('pending','unrouted','failed')`)
      .get(cutoff);
    return { waiting: Number(row?.waiting ?? 0), unrouted: Number(row?.unrouted ?? 0) };
  };
  function retry(row: Row) {
    const attempts = Number(row.attempts);
    const due = new Date(clock.now().getTime() + minute * Math.min(60, 2 ** (attempts - 1)));
    if (attempts === 5) {
      attention(`SES ${row.ses_id} still needs processing after five attempts. Retrying.`);
    }
    db.run(
      "UPDATE inbox_intake SET error='Retrying',lease_until=NULL,next_attempt_at=?,updated_at=? WHERE id=?",
      [due.toISOString(), at(), row.id],
    );
  }
  return {
    counts,
    insert(notice: Notice, source: Row["source"]) {
      const now = at();
      db.run(
        `INSERT INTO inbox_intake(ses_id,bucket,object_key,recipients_json,verdicts_json,source,next_attempt_at,received_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(ses_id) DO UPDATE SET state='pending',next_attempt_at=excluded.next_attempt_at,updated_at=excluded.updated_at
        WHERE excluded.source='sweep' AND inbox_intake.state='failed'
          AND inbox_intake.bucket=excluded.bucket AND inbox_intake.object_key=excluded.object_key`,
        [
          notice.id,
          notice.bucket,
          notice.key,
          JSON.stringify({ remaining: notice.recipients, mailboxes: [] }),
          JSON.stringify(notice.verdicts),
          source,
          now,
          notice.received.toISOString(),
          now,
          now,
        ],
      );
    },
    due(now: string) {
      return db
        .query<
          { id: bigint },
          [string, string]
        >(`SELECT id FROM inbox_intake WHERE state IN ('pending','unrouted','delivered')
        AND next_attempt_at<=? AND (lease_until IS NULL OR lease_until<=?) ORDER BY next_attempt_at,id LIMIT 1`)
        .get(now, now);
    },
    deferClaim(id: bigint) {
      db.run(
        "UPDATE inbox_intake SET next_attempt_at=?,error='Retrying' WHERE id=? AND (lease_until IS NULL OR lease_until<=?)",
        [new Date(clock.now().getTime() + minute).toISOString(), id, at()],
      );
    },
    claim(id: bigint, manual: boolean) {
      const now = clock.now();
      return db
        .query<
          Row,
          [string, string, bigint, string]
        >(`UPDATE inbox_intake SET lease_until=?,next_attempt_at=?,attempts=attempts+1
        WHERE id=? AND (lease_until IS NULL OR lease_until<=?) AND ${manual ? "state='unrouted'" : "state IN ('pending','unrouted','delivered')"} RETURNING *`)
        .get(
          new Date(now.getTime() + 2 * minute).toISOString(),
          now.toISOString(),
          id,
          now.toISOString(),
        );
    },
    record(row: Row, route: Routing, push: PushPayload | null) {
      const now = clock.now();
      writeTransaction(db, () => {
        db.run(
          `UPDATE inbox_intake SET recipients_json=?,state=?,updated_at=?,error='' WHERE id=?`,
          [
            JSON.stringify(route),
            route.remaining.length ? "pending" : "delivered",
            now.toISOString(),
            row.id,
          ],
        );
        if (push) {
          enqueuePush(db, push, now);
        }
      });
    },
    hold(row: Row, route: Routing, from: Address, subject: string) {
      db.run(
        `UPDATE inbox_intake SET state='unrouted',recipients_json=?,from_address=?,from_name=?,subject=?,attempts=0,
        lease_until=NULL,error='',next_attempt_at='9999-12-31',updated_at=? WHERE id=?`,
        [JSON.stringify(route), from.address, from.name, subject, at(), row.id],
      );
      if (row.state !== "unrouted") {
        attention(`SES ${row.ses_id} has unrouted recipients.`);
      }
    },
    missing(row: Row) {
      db.run(
        "UPDATE inbox_intake SET state='failed',lease_until=NULL,error='Object missing',updated_at=? WHERE id=?",
        [at(), row.id],
      );
      attention(`SES ${row.ses_id} disappeared from S3 before delivery.`);
    },
    done(row: Row) {
      db.run(
        "UPDATE inbox_intake SET state='done',error='',recipients_json='[]',verdicts_json='{}',from_name='',from_address='',subject='',lease_until=NULL,updated_at=? WHERE id=?",
        [at(), row.id],
      );
    },
    retry,
    recover() {
      // The data-directory lock excludes a live claimant. An unfinished attempt may have
      // crashed the parser, so give other mail a turn even after a long outage.
      const interrupted = db
        .query<Row, []>("SELECT * FROM inbox_intake WHERE lease_until IS NOT NULL")
        .all();
      for (const row of interrupted) {
        attention(`SES ${row.ses_id} was interrupted. Retrying after backoff.`);
        retry(row);
      }
    },
    addressesChanged() {
      db.run("UPDATE inbox_intake SET next_attempt_at=? WHERE state='unrouted'", [at()]);
    },
    list(before: number): Array<UnroutedMessage> {
      return db
        .query<Row, [number, number]>(`SELECT * FROM inbox_intake WHERE state='unrouted' AND
        (?=0 OR (received_at,id)<(SELECT received_at,id FROM inbox_intake WHERE id=?))
        ORDER BY received_at DESC,id DESC LIMIT 100`)
        .all(before, before)
        .map((row) => ({
          id: Number(row.id),
          from: { name: row.from_name, address: row.from_address },
          subject: row.subject,
          recipients: routing(row).remaining,
          received_at: row.received_at,
        }));
    },
    discard(id: bigint) {
      const now = at();
      return db.run(
        `UPDATE inbox_intake SET state='delivered',attempts=0,lease_until=NULL,next_attempt_at=?,updated_at=?
        WHERE state='unrouted' AND id=? AND (lease_until IS NULL OR lease_until<=?)`,
        [now, now, id, now],
      ).changes;
    },
    maintain() {
      const now = clock.now().getTime();
      db.run("DELETE FROM inbox_intake WHERE state='done' AND updated_at<?", [
        new Date(now - 90 * day).toISOString(),
      ]);
      if (now >= nextReminder) {
        const old = db
          .query<{ ses_id: string }, [string]>(
            "SELECT ses_id FROM inbox_intake WHERE state IN ('pending','unrouted','delivered') AND received_at<?",
          )
          .iterate(new Date(now - 7 * day).toISOString());
        for (const row of old) {
          attention(`SES ${row.ses_id} has waited over seven days.`);
        }
        nextReminder = now + day;
      }
    },
  };
}
export type IntakeStore = ReturnType<typeof intakeStore>;
