import { senderReport } from "@/inbox/sender";
import type { FilterBrand } from "@/inbox/brands";
import type { RoutedInbox } from "@/inbox/project";
import type { Verdicts } from "@/inbox/deliver";
import type { App } from "@/app";
import { writeTransaction } from "@/db/transaction";
import { ADDRESS_MOVED } from "@/inbox/types";
import type { Address, PushPayload, UnroutedMessage, WaitingMessage } from "@/inbox/types";
import { encryptionHint, noHeaders } from "@/intake/adapter";
import { senderBlockStore } from "@/intake/blocks";
import type { Notice, UnsafeObjectError } from "@/intake/adapter";
import { enqueuePush } from "@/push/store";

export const minute = 60_000;
const day = 1440 * minute;
export interface Row {
  id: bigint;
  lease_until: string | null;
  ses_id: string;
  bucket: string;
  object_key: string;
  recipients_json: string;
  verdicts_json: string;
  envelope_from: string;
  state: "pending" | "unrouted" | "delivered" | "kept" | "failed";
  discarded: bigint;
  created_at: string;
  updated_at: string;
  error: string;
  repair: string;
  source: "sweep" | "sns";
  attempts: bigint;
  received_at: string;
  from_name: string;
  from_address: string;
  subject: string;
}
interface Routing {
  sweptAt: string | null;
  unknownReceipt: boolean | undefined;
  scanPending: boolean;
  review: Array<string>;
  remaining: Array<string>;
  envelope: Array<string>;
  copies: Array<{
    mailbox: string;
    project?: string;
    message: string;
    served: Array<string>;
    repairFailed?: boolean;
  }>;
  hash: string | undefined;
}
type Review = (row: Row, route: Routing) => Set<string>;

function strings(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function isCopy(value: unknown): value is Routing["copies"][number] {
  return (
    !!value &&
    typeof value === "object" &&
    "mailbox" in value &&
    typeof value.mailbox === "string" &&
    (!("project" in value) || typeof value.project === "string") &&
    "message" in value &&
    typeof value.message === "string" &&
    (!("repairFailed" in value) || typeof value.repairFailed === "boolean") &&
    "served" in value &&
    strings(value.served)
  );
}
export function routing(row: Row): Routing {
  const value: unknown = JSON.parse(row.recipients_json);
  if (
    !value ||
    typeof value !== "object" ||
    !("sweptAt" in value) ||
    (typeof value.sweptAt !== "string" && (row.source === "sweep" || value.sweptAt !== null)) ||
    !("remaining" in value) ||
    !strings(value.remaining) ||
    !("envelope" in value) ||
    !strings(value.envelope) ||
    !("copies" in value) ||
    !Array.isArray(value.copies) ||
    !value.copies.every(isCopy)
  ) {
    throw new Error("Invalid intake recipients");
  }
  return {
    sweptAt: value.sweptAt,
    unknownReceipt:
      "unknownReceipt" in value && typeof value.unknownReceipt === "boolean"
        ? value.unknownReceipt
        : undefined,
    scanPending: "scanPending" in value && value.scanPending === true,
    review: "review" in value && strings(value.review) ? value.review : [],
    copies: value.copies,
    envelope: value.envelope,
    hash: "hash" in value && typeof value.hash === "string" ? value.hash : undefined,
    remaining: value.remaining,
  };
}
function signedEnvelope(route: Routing, addresses: Array<string>, unknownReceipt = false) {
  route.unknownReceipt ||= unknownReceipt;
  const served = new Set(route.copies.flatMap((copy) => copy.served));
  route.remaining = addresses.filter((address) => !served.has(address));
  route.envelope = addresses;
  route.scanPending = false;
  const wanted = new Set(route.remaining);
  route.review = route.review.filter((a) => wanted.has(a));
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

interface RepairReport {
  failed: number;
  reasons: Array<string>;
}

function repairResult(report: RepairReport) {
  return JSON.stringify({ status: report.failed ? "failed" : "complete", ...report });
}

function failedRepairReasons(repair: string) {
  if (!repair || repair === "queued") {
    return null;
  }
  const result: unknown = JSON.parse(repair);
  return result &&
    typeof result === "object" &&
    "status" in result &&
    result.status === "failed" &&
    "reasons" in result &&
    strings(result.reasons)
    ? result.reasons
    : null;
}

const missingOriginal = "The original is missing from S3 and a mailbox copy could not be verified.";

function waitingReason(error: string, repair: string, row?: Pick<Row, "discarded" | "state">) {
  switch (error) {
    case missingOriginal:
      if (row?.discarded) {
        return missingOriginal + " Restore the mailbox file from a backup.";
      }
      return (
        missingOriginal +
        " Restore the original under the same key, then choose Repair mail from S3."
      );
    case "encrypted":
      return encryptionHint;
    case "headerless":
      return noHeaders;
    case "repair": {
      if (repair === "queued") {
        return "Mailbox repair is queued.";
      }
      const details =
        failedRepairReasons(repair)?.join(" ") || "Check project holds, storage and S3 access.";
      const action =
        row?.discarded || row?.state === "delivered"
          ? "Recovery will retry automatically."
          : "After fixing the problem, choose Try again or Repair mail from S3.";
      return `Mailbox repair failed. ${details} ${action}`;
    }
    default:
      return error || "Waiting for delivery";
  }
}

export function intakeStore(
  { db, clock }: Pick<App, "db" | "clock">,
  attention: (line: string) => void,
) {
  const at = () => clock.now().toISOString();
  const blocks = senderBlockStore(db, clock);
  let scannedBefore: number | null = null;
  let nextReminder = 0;
  // A draining project has already left routing but can still be registered.
  const retiring = new Map<string, Array<{ digest: string; changed: string }>>();
  const cutoff = () => new Date(clock.now().getTime() - 10 * minute).toISOString();
  const keptFailure = "state='kept' AND error='repair'";
  const deliveryFailure = `(state='failed' OR (state='delivered' AND error='repair')
    OR (state='pending' AND (received_at<=? OR error<>'' OR attempts>1)))`;
  const waiting = `(${deliveryFailure} OR (${keptFailure}))`;
  const counts = () => {
    const row = db
      .query<{ waiting: bigint; unrouted: bigint; kept: bigint }, [string]>(`
      SELECT count(*) FILTER (WHERE ${deliveryFailure}) +
        (SELECT count(*) FROM inbox_intake WHERE ${keptFailure}) AS waiting,
        count(*) FILTER (WHERE state='unrouted') AS unrouted,
        (SELECT count(*) FROM inbox_intake WHERE state='kept') AS kept
      FROM inbox_intake WHERE state IN ('pending','unrouted','failed','delivered')`)
      .get(cutoff());
    return {
      kept: Number(row?.kept ?? 0),
      waiting: Number(row?.waiting ?? 0),
      unrouted: Number(row?.unrouted ?? 0),
    };
  };
  function retry(row: Row, immediate = false, reason = "Retrying", report?: RepairReport) {
    const attempts = Number(row.attempts);
    const due = new Date(clock.now().getTime() + minute * Math.min(60, 2 ** (attempts - 1)));
    if (attempts === 5) {
      attention(`SES ${row.ses_id} still needs processing after five attempts. Retrying.`);
    }
    db.run(
      `UPDATE inbox_intake SET error=?,repair=coalesce(?,repair),lease_until=NULL,next_attempt_at=?,
        updated_at=CASE WHEN state IN ('kept','delivered') THEN updated_at ELSE ? END WHERE id=?`,
      [
        reason,
        report ? repairResult(report) : null,
        immediate ? at() : due.toISOString(),
        at(),
        row.id,
      ],
    );
  }
  return {
    blocks,
    counts,
    retiring(this: void, slug: string, history: ReturnType<RoutedInbox["routingHistory"]>) {
      const now = at();
      retiring.set(
        slug,
        history.map(({ digest, assigned_at, released_at }) => ({
          digest,
          changed: assigned_at ? now : (released_at ?? now),
        })),
      );
    },
    retireAddresses(slug: string) {
      const digests = retiring.get(slug);
      if (!digests?.length) {
        retiring.delete(slug);
        return;
      }
      writeTransaction(db, () => {
        for (const { digest, changed } of digests) {
          db.run(
            `INSERT INTO inbox_retired_addresses(digest,changed_at) VALUES(?,?)
            ON CONFLICT(digest) DO UPDATE SET changed_at=max(changed_at,excluded.changed_at)`,
            [digest, changed],
          );
        }
      });
      retiring.delete(slug);
    },
    retiredSince(since: string, keys?: Array<string>) {
      const query = "SELECT digest FROM inbox_retired_addresses WHERE changed_at>=?";
      const rows = keys
        ? db
            .query<{ digest: string }, [string, string]>(
              query + " AND digest IN (SELECT value FROM json_each(?))",
            )
            .all(since, JSON.stringify(keys))
        : db.query<{ digest: string }, [string]>(query).all(since);
      const digests = rows.map((row) => row.digest);
      for (const pending of retiring.values()) {
        for (const { digest, changed } of pending) {
          if (changed >= since) {
            digests.push(digest);
          }
        }
      }
      return digests;
    },
    encrypted(bucket: string, prefix: string) {
      return !!db
        .query(
          "SELECT 1 FROM inbox_intake WHERE state='failed' AND error=? AND bucket=? AND instr(object_key,?)=1 LIMIT 1",
        )
        .get("encrypted", bucket, prefix);
    },
    insert(notice: Notice, source: Row["source"]) {
      const now = at();
      const result = db.run(
        `INSERT INTO inbox_intake(ses_id,bucket,object_key,recipients_json,verdicts_json,envelope_from,source,next_attempt_at,received_at,created_at,updated_at,state,error)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(ses_id) DO UPDATE SET state='pending',next_attempt_at=excluded.next_attempt_at,updated_at=excluded.updated_at
        WHERE excluded.source='sweep' AND inbox_intake.state='failed' AND inbox_intake.error='Object missing'
          AND inbox_intake.bucket=excluded.bucket AND inbox_intake.object_key=excluded.object_key`,
        [
          notice.id,
          notice.bucket,
          notice.key,
          JSON.stringify({
            sweptAt: source === "sweep" ? now : null,
            unknownReceipt: notice.unknownReceipt,
            remaining: notice.recipients,
            envelope: notice.recipients,
            copies: [],
          }),
          JSON.stringify(notice.verdicts),
          source === "sns" ? notice.envelopeFrom : "",
          source,
          now,
          notice.received.toISOString(),
          now,
          now,
          notice.encrypted ? "failed" : "pending",
          notice.encrypted ? "encrypted" : "",
        ],
      );
      if (source !== "sns") {
        return;
      }
      if (!result.changes) {
        const swept = db
          .query<Row, [string, string, string]>(
            `SELECT * FROM inbox_intake WHERE ses_id=? AND bucket=? AND object_key=?
             AND source='sweep' AND state!='done' AND discarded=0`,
          )
          .get(notice.id, notice.bucket, notice.key);
        if (swept) {
          const route = routing(swept);
          signedEnvelope(route, notice.recipients, notice.unknownReceipt);
          const finished = swept.state === "kept" || swept.state === "delivered";
          const resume = swept.state !== "failed" && (!finished || route.remaining.length > 0);
          db.run(
            `UPDATE inbox_intake SET source='sns',recipients_json=?,verdicts_json=?,envelope_from=?,received_at=min(received_at,?),
             state=?,next_attempt_at=?,lease_until=NULL WHERE id=?`,
            [
              JSON.stringify(route),
              JSON.stringify(notice.verdicts),
              notice.envelopeFrom,
              notice.received.toISOString(),
              resume ? "pending" : swept.state,
              now,
              swept.id,
            ],
          );
        }
      }
      if (notice.encrypted) {
        const updated = db.run(
          `UPDATE inbox_intake SET state='failed',error=?,lease_until=NULL,updated_at=?
          WHERE ses_id=? AND bucket=? AND object_key=? AND state!='done' AND discarded=0 AND error!=?`,
          ["encrypted", now, notice.id, notice.bucket, notice.key, "encrypted"],
        );
        if (result.changes || updated.changes) {
          attention(`SES ${notice.id} is encrypted. ${encryptionHint}`);
        }
      }
    },
    leased(row: Row) {
      return !!db
        .query("SELECT 1 FROM inbox_intake WHERE id=? AND lease_until IS NOT NULL")
        .get(row.id);
    },
    current(row: Row) {
      // The envelope can change only once, from sweep to signed.
      return !!db
        .query("SELECT 1 FROM inbox_intake WHERE id=? AND source=? AND lease_until IS NOT NULL")
        .get(row.id, row.source);
    },
    canCommit(row: Row) {
      return !!db
        .query(`SELECT 1 FROM inbox_intake WHERE id=? AND lease_until=? AND lease_until>?
        AND source=? AND ses_id=? AND bucket=? AND object_key=? AND received_at=?
        AND recipients_json=? AND verdicts_json=? AND envelope_from=? AND discarded=?`)
        .get(
          row.id,
          row.lease_until,
          at(),
          row.source,
          row.ses_id,
          row.bucket,
          row.object_key,
          row.received_at,
          row.recipients_json,
          row.verdicts_json,
          row.envelope_from,
          row.discarded,
        );
    },
    due(now: string, days: number) {
      // For a kept row updated_at is the final delivery commit. Retries and repairs leave it alone.
      const cutoff = new Date(Math.max(0, Date.parse(now) - days * day)).toISOString();
      // SQLite merges two ordered inbox_due scans. Only check the unrouted backlog when idle.
      const due = `SELECT id,next_attempt_at FROM inbox_intake WHERE next_attempt_at<=?1
        AND (lease_until IS NULL OR lease_until<=?1) AND state=`;
      const first = "ORDER BY next_attempt_at,id LIMIT 1";
      return (
        db
          .query<{ id: bigint }, [string]>(`${due}'pending' UNION ALL ${due}'delivered' ${first}`)
          .get(now) ??
        db
          .query<{ id: bigint }, [string]>(`SELECT id FROM inbox_intake INDEXED BY inbox_repair_due
         WHERE state='kept' AND repair='queued' AND next_attempt_at<=?1
         AND (lease_until IS NULL OR lease_until<=?1) ORDER BY next_attempt_at,id LIMIT 1`)
          .get(now) ??
        db
          .query<
            { id: bigint },
            [string, string]
          >(`SELECT id FROM inbox_intake INDEXED BY inbox_expire_kept
            WHERE state='kept' AND repair!='queued' AND updated_at<=? AND next_attempt_at<=?
            AND (lease_until IS NULL OR lease_until<=?2) ORDER BY updated_at,id LIMIT 1`)
          .get(cutoff, now) ??
        db.query<{ id: bigint }, [string]>(`${due}'unrouted' ${first}`).get(now)
      );
    },
    matched(row: Row) {
      if (row.state === "unrouted") {
        db.run(
          "UPDATE inbox_intake SET state='pending',next_attempt_at=?1,updated_at=?1 WHERE id=?2 AND state='unrouted'",
          [at(), row.id],
        );
        row.state = "pending";
      }
    },
    deferClaim(id: bigint) {
      db.run(
        "UPDATE inbox_intake SET next_attempt_at=?,error='Retrying' WHERE id=? AND (lease_until IS NULL OR lease_until<=?)",
        [new Date(clock.now().getTime() + minute).toISOString(), id, at()],
      );
    },
    forRetry(id: bigint) {
      return db
        .query<Row, [bigint, string]>(`SELECT * FROM inbox_intake WHERE id=? AND
        (state='unrouted' OR (state='pending' AND ${waiting}) OR (${keptFailure} AND repair!='queued'))`)
        .get(id, cutoff());
    },
    claim(id: bigint, manual: boolean) {
      const now = clock.now();
      return db
        .query<
          Row,
          [string, string, bigint, string]
        >(`UPDATE inbox_intake SET lease_until=?,next_attempt_at=?,attempts=attempts+1
        ${manual ? ",repair=CASE WHEN state='kept' THEN 'queued' ELSE repair END" : ""}
        WHERE id=? AND (lease_until IS NULL OR lease_until<=?) AND ${manual ? "state IN ('pending','unrouted','kept')" : "state IN ('pending','unrouted','delivered','kept')"} RETURNING *`)
        .get(
          new Date(now.getTime() + 2 * minute).toISOString(),
          now.toISOString(),
          id,
          now.toISOString(),
        );
    },
    record(
      row: Row,
      route: Routing,
      notification: { slug: string; push: PushPayload } | ((now: Date) => void) | null,
      regroup: boolean,
      keep: boolean,
      verdicts: Verdicts,
    ) {
      const now = clock.now();
      const result = writeTransaction(db, () => {
        // A signed envelope may have replaced the sweep during the project commit.
        // Preserve both the just-served address and the new envelope on that row.
        const current = this.current(row);
        if (!current) {
          const merged = db
            .query<Row, [bigint]>(
              "SELECT * FROM inbox_intake WHERE id=? AND source='sns' AND state='pending'",
            )
            .get(row.id);
          if (!merged || row.source !== "sweep") {
            return false;
          }
          const signed = routing(merged);
          signedEnvelope(route, signed.envelope, signed.unknownReceipt);
        }
        const recipients = JSON.stringify(route);
        const verdictJson = JSON.stringify(verdicts);
        const kept = (keep || row.repair === "queued") && !route.remaining.length;
        // Releasing the held recipients can leave an earlier mailbox repair unfinished.
        const resumeRepair = kept && !!failedRepairReasons(row.repair);
        db.run(
          `UPDATE inbox_intake SET recipients_json=?,state=?,updated_at=?,error='',
            repair=CASE WHEN ? THEN 'queued' ELSE repair END,
            verdicts_json=CASE WHEN ? THEN ? ELSE verdicts_json END,
            attempts=CASE WHEN ? THEN 0 ELSE attempts END,
            lease_until=CASE WHEN ? THEN NULL ELSE lease_until END WHERE id=?`,
          [
            recipients,
            route.remaining.length ? "pending" : kept ? "kept" : "delivered",
            now.toISOString(),
            resumeRepair,
            current,
            verdictJson,
            kept,
            regroup || kept,
            row.id,
          ],
        );
        if (typeof notification === "function") {
          notification(now);
        } else if (notification) {
          enqueuePush(db, notification.slug, notification.push, now);
        }
        return { kept, recipients, verdictJson, current: current && !regroup };
      });
      if (result) {
        row.recipients_json = result.recipients;
        row.verdicts_json = result.verdictJson;
        if (result.kept) {
          row.state = "kept";
        }
      }
      return result && result.current;
    },
    hold(
      row: Row,
      route: Routing,
      from: Address,
      subject: string,
      ready: boolean,
      repair?: RepairReport,
    ) {
      db.run(
        `UPDATE inbox_intake SET state=?,recipients_json=?,from_address=?,from_name=?,subject=?,attempts=0,
        lease_until=NULL,error='',repair=?,next_attempt_at=?,updated_at=? WHERE id=?`,
        [
          ready ? "pending" : "unrouted",
          JSON.stringify(route),
          from.address,
          from.name,
          subject,
          repair ? repairResult(repair) : row.repair,
          ready ? at() : "9999-12-31",
          at(),
          row.id,
        ],
      );
      if (repair?.failed) {
        attention(`SES ${row.ses_id} repair failed. ${repair.reasons.join(" ")}`);
      }
      if (!ready && row.state !== "unrouted") {
        attention(`SES ${row.ses_id} has unrouted recipients.`);
      }
    },
    park(row: Row) {
      db.run(
        "UPDATE inbox_intake SET attempts=0,lease_until=NULL,next_attempt_at='9999-12-31' WHERE id=?",
        [row.id],
      );
    },
    unsafe(row: Row, error: UnsafeObjectError) {
      db.run(
        "UPDATE inbox_intake SET state='failed',lease_until=NULL,error=?,updated_at=? WHERE id=?",
        [error.reason, at(), row.id],
      );
      attention(`SES ${row.ses_id} stays in S3. ${error.message}`);
    },
    missing(row: Row) {
      db.run(
        "UPDATE inbox_intake SET state='failed',lease_until=NULL,error='Object missing',updated_at=? WHERE id=?",
        [at(), row.id],
      );
      attention(`SES ${row.ses_id} disappeared from S3 before delivery.`);
    },
    missingOriginal(row: Row) {
      db.run(
        "UPDATE inbox_intake SET state='failed',lease_until=NULL,repair='',error=? WHERE id=?",
        [missingOriginal, row.id],
      );
      attention(`SES ${row.ses_id} repair failed. ${waitingReason(missingOriginal, "", row)}`);
    },
    finished(row: Row, days: number) {
      const current = db
        .query<Row, [bigint, string]>(
          `SELECT * FROM inbox_intake WHERE id=? AND source=? AND lease_until IS NOT NULL
         AND state IN ('delivered','kept') AND repair!='queued'`,
        )
        .get(row.id, row.source);
      if (!current || current.discarded) {
        return current;
      }
      const expires = Date.parse(current.updated_at) + days * day;
      if (!Number.isFinite(expires)) {
        throw new Error("Invalid retention time");
      }
      if (expires > clock.now().getTime()) {
        db.run("UPDATE inbox_intake SET state='kept',lease_until=NULL WHERE id=?", [row.id]);
        return null;
      }
      return current;
    },
    /**
     * Every copy of this row was dropped by a sender block (#399): discarded like an operator
     * discard, so the finished path deletes the S3 original at once whatever the keep period,
     * with no copy, push or filter hit. Only the lease holder may commit it.
     */
    blocked(row: Row) {
      return db.run(
        `UPDATE inbox_intake SET state='delivered',discarded=1,error='',repair='',attempts=0,
         recipients_json='[]',verdicts_json='{}',envelope_from='',from_name='',from_address='',subject='',
         next_attempt_at=?,updated_at=? WHERE id=? AND lease_until=?`,
        [at(), at(), row.id, row.lease_until],
      ).changes;
    },
    done(row: Row) {
      db.run(
        "UPDATE inbox_intake SET state='done',error='',repair='',recipients_json='[]',verdicts_json='{}',envelope_from='',from_name='',from_address='',subject='',lease_until=NULL,updated_at=? WHERE id=? AND state IN ('delivered','kept')",
        [at(), row.id],
      );
    },
    retry,
    configure() {
      db.run(
        "UPDATE inbox_intake SET next_attempt_at=? WHERE state IN ('pending','delivered','unrouted') AND lease_until IS NULL",
        [at()],
      );
    },
    recover() {
      // Older explicit repairs recorded failure only in the report, outside the waiting index.
      db.run(`UPDATE inbox_intake SET error='repair' WHERE state='kept' AND error!='repair'
        AND repair!='queued' AND (json_extract(nullif(repair,''),'$.status')='failed'
          OR json_array_length(recipients_json,'$.remaining')>0)`);
      // The data-directory lock excludes a live claimant. An unfinished attempt may have
      // crashed the parser, so give other mail a turn even after a long outage.
      const interrupted = db
        .query<Row, []>("SELECT * FROM inbox_intake WHERE lease_until IS NOT NULL")
        .all();
      for (const row of interrupted) {
        attention(`SES ${row.ses_id} was interrupted. Retrying after backoff.`);
        retry(row, false, row.error === "repair" ? "repair" : "Retrying");
      }
    },
    addressesChanged() {
      db.run("UPDATE inbox_intake SET next_attempt_at=? WHERE state='unrouted'", [at()]);
    },
    waiting(before: number, review: Review): Array<WaitingMessage> {
      return db
        .query<Row, [string, number, number]>(`SELECT * FROM inbox_intake WHERE ${waiting}
        AND (?=0 OR id<?) ORDER BY id DESC LIMIT 100`)
        .all(cutoff(), before, before)
        .map((row) => {
          const route = row.recipients_json === "[]" ? null : routing(row);
          const repair = row.state === "kept" && row.repair !== "queued";
          const retry = (row.state === "pending" || repair) && route && review(row, route).size > 0;
          const recipients = new Set(route?.remaining);
          if (repair && route) {
            for (const copy of route.copies) {
              if (copy.repairFailed) {
                for (const address of copy.served) {
                  recipients.add(address);
                }
              }
            }
          }
          const reason = waitingReason(row.error, row.repair, row);
          return {
            id: Number(row.id),
            ses_id: row.ses_id,
            recipients: [...recipients],
            retry_repair: repair,
            received_at: row.received_at,
            reason: retry ? ADDRESS_MOVED + " " + reason : reason,
            delete_from_s3: row.error === "headerless",
            dismiss_label: row.error === "headerless" ? "Delete original from S3" : "Dismiss",
          };
        });
    },
    dismiss(id: bigint) {
      // Only a confirmed non-mail object can be discarded here. Never delete
      // unreadable data or an object that reappears after a missing-key response.
      return db.run(
        `UPDATE inbox_intake SET state=CASE WHEN error=? THEN 'delivered' ELSE 'done' END,
        discarded=1,error=CASE WHEN error=? THEN '' ELSE 'Dismissed' END,attempts=0,next_attempt_at=?,updated_at=?,
        recipients_json='[]',verdicts_json='{}',envelope_from='',from_name='',from_address='',subject=''
        WHERE id=? AND lease_until IS NULL AND ${waiting}`,
        ["headerless", "headerless", at(), at(), id, cutoff()],
      ).changes;
    },
    /** The row of a message that "Mail without a mailbox" still lists, for reading its original. */
    original(id: bigint) {
      return (
        db
          .query<Row, [bigint]>("SELECT * FROM inbox_intake WHERE id=? AND state='unrouted'")
          .get(id) ?? null
      );
    },
    list(
      before: number,
      review: Review,
      brands?: ReadonlyArray<FilterBrand>,
    ): Array<UnroutedMessage> {
      return db
        .query<Row, [number, number]>(`SELECT * FROM inbox_intake WHERE state='unrouted' AND
        (?=0 OR (received_at,id)<(SELECT received_at,id FROM inbox_intake WHERE id=?))
        ORDER BY received_at DESC,id DESC LIMIT 100`)
        .all(before, before)
        .map((row) => {
          const route = routing(row);
          const { remaining, copies } = route;
          const from = { name: row.from_name, address: row.from_address };
          const item = {
            id: Number(row.id),
            from,
            sender: senderReport({ from, reply_to: [] }, storedVerdicts(row), brands),
            subject: row.subject,
            recipients: remaining,
            received_at: row.received_at,
          };
          const reasons = [];
          if (review(row, route).size) {
            reasons.push(ADDRESS_MOVED);
          }
          const failures = failedRepairReasons(row.repair);
          if (failures) {
            const projects = new Set(
              copies
                .filter((c) => c.repairFailed)
                .map((c) => c.project)
                .filter(Boolean),
            );
            const where = projects.size ? " in " + [...projects].join(", ") : "";
            reasons.push(`Mailbox repair failed${where}. ${failures.join(" ")}`);
          }
          return reasons.length ? { ...item, reason: reasons.join(" ") } : item;
        });
    },
    discard(id: bigint, matches: (addresses: Array<string>) => boolean) {
      const now = at();
      const row = db
        .query<Row, [bigint, string]>(
          "SELECT * FROM inbox_intake WHERE state='unrouted' AND id=? AND (lease_until IS NULL OR lease_until<=?)",
        )
        .get(id, now);
      if (!row) {
        return false;
      }
      const route = routing(row);
      const review = new Set(route.review);
      if (matches(route.remaining.filter((a) => !review.has(a)))) {
        this.matched(row);
        return false;
      }
      // Discard only the unserved recipients. Recorded copies still need the final recovery check.
      const discarded = new Set(route.remaining);
      route.envelope = route.envelope.filter((address) => !discarded.has(address));
      route.remaining = [];
      route.review = [];
      route.scanPending = false;
      return db.run(
        `UPDATE inbox_intake SET state='delivered',discarded=1,repair='',recipients_json=?,attempts=0,lease_until=NULL,next_attempt_at=?,updated_at=?
        WHERE state='unrouted' AND id=? AND (lease_until IS NULL OR lease_until<=?)`,
        [route.copies.length ? JSON.stringify(route) : "[]", now, now, id, now],
      ).changes;
    },
    kept(before: number) {
      return db
        .query<
          { id: bigint; ses_id: string; received_at: string; ingested_at: string; repair: string },
          [number]
        >(
          `SELECT id,ses_id,received_at,updated_at ingested_at,repair FROM inbox_intake
         INDEXED BY inbox_kept WHERE state='kept' AND id<? ORDER BY id DESC LIMIT 100`,
        )
        .all(before || Number.MAX_SAFE_INTEGER)
        .map((row) => ({
          ...row,
          id: Number(row.id),
          repair:
            row.repair === "queued"
              ? { status: "queued" }
              : row.repair
                ? (JSON.parse(row.repair) as unknown)
                : null,
        }));
    },
    queueRepair(id?: bigint) {
      const now = at();
      const filter = id === undefined ? "" : " AND id=?";
      const ids = id === undefined ? [] : [id];
      // Changing state rewrites the scheduling indexes. Only missing originals need that.
      return writeTransaction(db, () => {
        const kept = db.run(
          `UPDATE inbox_intake SET repair='queued',next_attempt_at=?
           WHERE state='kept' AND repair!='queued' AND lease_until IS NULL${filter}`,
          [now, ...ids],
        );
        const missing = db.run(
          `UPDATE inbox_intake SET state='kept',repair='queued',next_attempt_at=?,error='repair'
           WHERE state='failed' AND error=? AND discarded=0 AND lease_until IS NULL${filter}`,
          [now, missingOriginal, ...ids],
        );
        const queued = kept.changes + missing.changes;
        if (id !== undefined) {
          const waiting =
            !queued &&
            db
              .query(
                "SELECT 1 FROM inbox_intake WHERE id=? AND state='kept' AND repair='queued' AND lease_until IS NULL",
              )
              .get(id);
          return { queued, already_queued: waiting ? 1 : 0 };
        }
        // The inbox_repair_finished trigger records each first terminal outcome from the repair JSON.
        db.run("DELETE FROM inbox_repair_report");
        const total = db.run(
          "INSERT INTO inbox_repair_report(id,started_at) SELECT id,? FROM inbox_intake WHERE state IN ('kept','pending') AND repair='queued'",
          [now],
        ).changes;
        return { queued, already_queued: total - queued };
      });
    },
    repairProgress() {
      const progress = { waiting: 0, repaired: 0, skipped: 0, failed: 0 };
      let startedAt: string | null = null;
      const reasons = new Set<string>();
      const rows = db
        .query<
          {
            outcome: keyof typeof progress | "unrouted";
            detail: string;
            started_at: string;
            n: bigint;
          },
          []
        >(
          "SELECT outcome,detail,min(started_at) started_at,count(*) n FROM inbox_repair_report GROUP BY outcome,detail",
        )
        .iterate();
      for (const { outcome, detail, n, started_at } of rows) {
        startedAt = started_at;
        const unrouted = outcome === "unrouted";
        progress[unrouted ? "failed" : outcome] += Number(n);
        if (unrouted) {
          reasons.add("Review the recipients under Undelivered mail.");
        }
        if ((unrouted || outcome === "failed") && detail) {
          if (detail.startsWith("[")) {
            const messages: unknown = JSON.parse(detail);
            if (strings(messages)) {
              for (const reason of messages) {
                reasons.add(reason);
              }
            }
          } else {
            reasons.add(waitingReason(detail, ""));
          }
        }
      }
      return { ...progress, started_at: startedAt, reasons: [...reasons] };
    },
    finishRepair(row: Row, result: RepairReport) {
      const changed = db.run(
        `UPDATE inbox_intake SET repair=?,lease_until=NULL,attempts=0,error=?
        WHERE id=? AND source=? AND state='kept' AND repair='queued'`,
        [repairResult(result), result.failed ? "repair" : "", row.id, row.source],
      ).changes;
      if (changed && result.failed) {
        attention(`SES ${row.ses_id} repair failed. ${result.reasons.join(" ")}`);
      }
      return changed > 0 && !result.failed;
    },
    recovered(row: Row, result: RepairReport) {
      if (row.state === "kept" && failedRepairReasons(row.repair)) {
        db.run("UPDATE inbox_intake SET repair=? WHERE id=?", [repairResult(result), row.id]);
      }
    },
    saveRepairProgress(row: Row, route: Routing) {
      const recipients = JSON.stringify(route);
      if (
        !db.run(
          "UPDATE inbox_intake SET recipients_json=? WHERE id=? AND state IN ('delivered','kept') AND source=?",
          [recipients, row.id, row.source],
        ).changes
      ) {
        throw new Error("Intake changed during repair");
      }
      row.recipients_json = recipients;
    },
    swept(before: number) {
      db.run("DELETE FROM inbox_sweep_failure");
      scannedBefore = before;
    },
    resetScan() {
      scannedBefore = null;
    },
    scanStatus(days: number) {
      const expiry = new Date(Math.max(0, clock.now().getTime() - days * day)).toISOString();
      const outstanding = db
        .query<{ n: bigint }, [string, string]>(`
        SELECT count(*) n FROM inbox_intake
        WHERE (state IN ('pending','delivered') OR
          (state='kept' AND (repair='queued' OR lease_until IS NOT NULL OR error<>'' OR updated_at<=?)))
        AND NOT ${waiting}`)
        .get(expiry, cutoff());
      return { scannedBefore, outstanding: Number(outstanding?.n ?? 0) };
    },
    sweepFailed() {
      const now = clock.now().getTime();
      db.run("INSERT OR IGNORE INTO inbox_sweep_failure VALUES(1,?,?)", [
        at(),
        new Date(now + 7 * day).toISOString(),
      ]);
      if (
        db.run("UPDATE inbox_sweep_failure SET remind_at=? WHERE remind_at<=?", [
          new Date(now + day).toISOString(),
          at(),
        ]).changes
      ) {
        attention(
          "No complete S3 inbox listing for seven days or more. Unseen mail may expire. Check the bucket, prefix and list permission.",
        );
      }
    },
    maintain(days: number) {
      const now = clock.now().getTime();
      blocks.maintain();
      db.run("DELETE FROM inbox_intake WHERE state='done' AND error='' AND updated_at<?", [
        new Date(now - 90 * day).toISOString(),
      ]);
      if (now >= nextReminder) {
        const old = db
          .query<{ ses_id: string }, [string]>(
            "SELECT ses_id FROM inbox_intake WHERE state IN ('pending','unrouted','delivered','failed') AND received_at<=? ORDER BY id",
          )
          .iterate(new Date(now - 7 * day).toISOString());
        let total = 0;
        const ids = [];
        for (const row of old) {
          if (ids.length < 3) {
            ids.push(row.ses_id);
          }
          total++;
        }
        if (total) {
          const waiting = total === 1 ? "1 message has" : total + " messages have";
          attention(`${waiting} waited over seven days. SES IDs: ${ids.join(", ")}`);
        }
        const overdue = db
          .query<{ ses_id: string; error: string; repair: string }, [string]>(
            "SELECT ses_id,error,repair FROM inbox_intake WHERE state='kept' AND repair!='queued' AND error<>'' AND updated_at<=? ORDER BY updated_at,id LIMIT 1",
          )
          .get(new Date(Math.max(0, now - days * day)).toISOString());
        if (overdue) {
          attention(
            overdue.error === "repair"
              ? `SES ${overdue.ses_id} ${waitingReason(overdue.error, overdue.repair)}`
              : `SES ${overdue.ses_id} is overdue for removal from S3. Check delivery and s3:DeleteObject. Retrying.`,
          );
        }
        nextReminder = now + day;
      }
    },
  };
}
export type IntakeStore = ReturnType<typeof intakeStore>;
