// Native sequence enrollments: event triggers and exits, reentry, manual enroll and cancel, and
// consent exits (docs/design/05-sequences.md#events-api, #sequence-definition,
// 04-sending.md#unsubscribe); no upstream source. The sequences module owns `enrollments`.
// Every write here runs inside the caller's write transaction, so an enrollment change commits
// or rolls back with the event, consent change or request that caused it.
import type { Database, SQLQueryBindings, Statement } from "bun:sqlite";
import type { Clock } from "@/clock";
import { compile } from "@/conditions/compile";
import { parseDuration } from "@/conditions/duration";
import { compareSQL } from "@/conditions/json";
import type { Param } from "@/conditions/json";
import type { Condition, Scalar } from "@/conditions/types";
import { prepareNamedQueries } from "@/db/queries";
import { writeTransaction } from "@/db/transaction";
import { must } from "@/invariant";
import type { ExitThenTrigger, ExitToShow, RecordedEvent } from "@/events/store";
import { createExitShown } from "@/events/store";
import type { SubscriberEffects } from "@/subscribers/store";
import type { UnsubscribeEffects } from "@/unsubscribe/routes";
import sql from "@/sequences/enrollments.sql" with { type: "text" };

/** Compiled trigger filters kept per store; the least recently used is finalized beyond it. */
const CACHE = 64;
const MIN_TIME = Date.UTC(1000, 0, 1);
/** Test mode shortens every wait to at most this (docs/design/05-sequences.md#test-mode). */
export const TEST_WAIT_MS = 60_000;

export interface EnrollmentRow {
  id: bigint;
  sequence_id: bigint;
  subscriber_id: bigint;
  trigger_event_id: bigint | null;
  step_id: bigint | null;
  due_at: string | null;
  status: string;
  exit_reason: string | null;
  /** The condition's text that a `condition` exit ended the enrollment with (B127 r2, migration 0029). */
  exit_condition: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  test: bigint | number;
  /** An external sequence's trigger record (D172, migration 0036). */
  trigger_external_id?: string | null;
  trigger_occurred_at?: string | null;
  /** When the current step's source reads began failing transiently (D172). */
  error_since?: string | null;
  sequence_name?: string | null;
  /** The sequence's source; an `external` enrollment shows its trigger record and source errors. */
  sequence_source?: string | null;
}
/** An enrollment an event started or exited, as an events row names it (B127). */
export interface EventLink {
  enrollment_id: number | object;
  sequence_id: number | object;
  sequence_name: string | null;
}
export interface EnrollmentFilter {
  sequenceId?: bigint;
  subscriberId?: bigint;
  status?: string;
  exitReason?: string;
  page: number;
  perPage: number;
}

const rawJSON = (JSON as typeof JSON & { rawJSON(value: string): { rawJSON: string } }).rawJSON;
export const numberID = (id: bigint) =>
  id <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(id) : rawJSON(id.toString());
const nullableID = (id: bigint | null) => (id === null ? null : numberID(id));
const json = (ids: Array<bigint>) => `[${ids.join(",")}]`;

export function project(row: EnrollmentRow) {
  return {
    id: numberID(row.id),
    sequence_id: numberID(row.sequence_id),
    subscriber_id: numberID(row.subscriber_id),
    trigger_event_id: nullableID(row.trigger_event_id),
    step_id: nullableID(row.step_id),
    due_at: row.due_at,
    status: row.status,
    exit_reason: row.exit_reason,
    exit_condition: row.exit_condition,
    created_at: row.created_at,
    updated_at: row.updated_at,
    finished_at: row.finished_at,
    test: Boolean(row.test),
    // D172: an external sequence's enrollment names its trigger record and its source errors; a
    // pushed-event enrollment keeps its shape.
    ...(row.sequence_source === "external"
      ? {
          trigger_external_id: row.trigger_external_id ?? null,
          trigger_occurred_at: row.trigger_occurred_at ?? null,
          error_since: row.error_since ?? null,
        }
      : {}),
    ...(row.sequence_name === undefined ? {} : { sequence_name: row.sequence_name }),
  };
}

/**
 * When a step is due: `wait` after `from`, in the stored ISO format. The one place a test
 * enrollment's waits are shortened. Waits were validated when saved.
 */
function dueAfter(from: string, wait: string, test: boolean): string {
  const ms = parseDuration(wait);
  if (ms === undefined) {
    throw new Error("Stored step wait is invalid");
  }
  return new Date(Date.parse(from) + (test ? Math.min(ms, TEST_WAIT_MS) : ms)).toISOString();
}

/** A claimed enrollment with its current sequence and step definition (M5.4 scheduler). */
export interface SchedulerContext {
  id: bigint;
  sequence_id: bigint;
  subscriber_id: bigint;
  trigger_event_id: bigint | null;
  step_id: bigint;
  due_at: string;
  status: string;
  claimed_until: string | null;
  created_at: string;
  updated_at: string;
  test: bigint | number;
  trigger_external_id: string | null;
  trigger_occurred_at: string | null;
  error_since: string | null;
  /** When this enrollment's last source read failed transiently (D172). */
  error_last: string | null;
  sequence_name: string;
  sequence_status: string;
  list_id: bigint | null;
  /** Pushed events or the project's source (D172). */
  source: "events" | "external";
  step_uuid: string;
  position: bigint;
  kind: "marketing" | "transactional";
  template_id: bigint | null;
  subject: string | null;
  condition: string | null;
  /** The step's named event aggregates as JSON text, or null (D100). */
  aggregates: string | null;
  on_false: "skip" | "exit";
  cap_policy: "defer" | "skip";
  max_late: string | null;
  step_status: "active" | "deleted";
  step_updated_at: string;
}
/** The step a claim decided on; scheduler writes apply only while this claim still holds. */
export interface Claim {
  id: bigint;
  lease: string;
  step: Pick<
    SchedulerContext,
    "sequence_id" | "step_id" | "position" | "step_status" | "due_at" | "test"
  >;
}

/**
 * An existing event a manual or test enrollment starts from (D101): the subscriber's own event
 * under the sequence's trigger name. The route reads it; `enroll` and `enrollTest` check it.
 */
export interface TriggerEvent {
  id: bigint;
  subscriber_id: bigint;
  name: string;
}
/**
 * A source record a manual or test enrollment of an external sequence starts from (D172), read by the
 * route before its transaction: it belongs to the subscriber's `external_id` (the route checks) and
 * `enroll` checks its name against the trigger.
 */
export interface TriggerRecord {
  id: string;
  name: string;
  occurredAt: Date;
}
/** What a manual or test enrollment starts from: a pushed event, a source record, or nothing. */
export type TriggerRef = { event: TriggerEvent } | { record: TriggerRecord } | null;
export type EnrollOutcome =
  | { enrollment: EnrollmentRow }
  | {
      error:
        | "sequence_missing"
        | "sequence_inactive"
        | "no_steps"
        | "reentry"
        | "trigger_event"
        | "trigger_record";
    };
export type TestOutcome =
  | EnrollOutcome
  | { error: "test_running" }
  | { error: "no_consent"; reason: string };

const noop = () => {};
const bound = (since: string) => (e: RecordedEvent) => {
  // At trigger time the enrollment starts now and no step has run: `last_step` falls back
  // to the trigger, like the evaluator.
  // An unparsed duration is NaN, as the unchecked subtraction gave, and that fails the bound later.
  const time =
    since === "trigger" || since === "last_step"
      ? Date.parse(e.occurredAt)
      : since === "enrollment"
        ? Date.parse(e.receivedAt)
        : Date.parse(e.receivedAt) - (parseDuration(since) ?? Number.NaN);
  return time < MIN_TIME ? "" : new Date(time).toISOString();
};
/**
 * A manual or test trigger fits the sequence: a pushed event sequence takes the subscriber's own event,
 * an external one a source record (D172), each under the trigger's name. Null when it fits.
 */
function triggerMisfit(
  trigger: TriggerRef,
  subscriberId: bigint,
  sequence: { event: string; source: string },
): "trigger_event" | "trigger_record" | null {
  if (trigger === null) {
    return null;
  }
  if ("event" in trigger) {
    const { event } = trigger;
    return sequence.source === "events" &&
      event.subscriber_id === subscriberId &&
      event.name === sequence.event
      ? null
      : "trigger_event";
  }
  return sequence.source === "external" && trigger.record.name === sequence.event
    ? null
    : "trigger_record";
}
const triggerIds = (trigger: TriggerRef) => ({
  eventId: trigger !== null && "event" in trigger ? trigger.event.id : null,
  record: trigger !== null && "record" in trigger ? trigger.record : null,
});
export function createEnrollments(db: Database, clock: Clock) {
  const q = prepareNamedQueries(db, [{ name: "sequences/enrollments", sql }]);
  const exitShown = createExitShown(db);
  const byId = (id: bigint) => q.get("enrollment-by-id").get(id) as EnrollmentRow | null;
  let due = noop;

  // Trigger filters run on the write connection inside the event transaction, so they see the
  // event and the subscriber upsert it just made. They hold no raw `sql` (refused at save).
  type Filter = {
    statement: Statement;
    params: Array<Param | ((e: RecordedEvent) => Param)>;
  };
  const filters = new Map<string, Filter>();
  function prepareFilter(where: Record<string, unknown>): Filter {
    const keys = Object.keys(where);
    if (keys.length && keys.every((key) => key.startsWith("data."))) {
      // Shorthand: equalities on the triggering event's data, with the condition type rules.
      const parts = keys.map((key) =>
        compareSQL("e.data", key.slice("data.".length), "eq", where[key] as Scalar),
      );
      return {
        statement: db.prepare<unknown, Array<SQLQueryBindings>>(
          `WITH e(data) AS (SELECT ?) SELECT ${parts.map((p) => p.sql).join(" AND ")} FROM e`,
        ),
        params: [(e) => e.data, ...parts.flatMap((p) => p.args)],
      };
    }
    const compiled = compile(where as Condition);
    if (compiled.fragments.length) {
      throw new Error("Trigger filters cannot contain sql");
    }
    return {
      statement: db.prepare<unknown, Array<SQLQueryBindings>>(compiled.sql),
      params: compiled.params.map((param) =>
        typeof param !== "object"
          ? param
          : param.slot === "subscriber"
            ? (e: RecordedEvent) => e.subscriberId
            : bound(param.since),
      ),
    };
  }
  function matches(trigger: string, event: RecordedEvent): boolean {
    const where = (JSON.parse(trigger) as { where?: Record<string, unknown> }).where;
    if (!where) {
      return true;
    }
    let filter = filters.get(trigger);
    if (filter) {
      filters.delete(trigger);
    } else {
      filter = prepareFilter(where);
    }
    filters.set(trigger, filter);
    if (filters.size > CACHE) {
      const [oldest, old] = must(filters.entries().next().value, "oldest filter");
      filters.delete(oldest);
      old.statement.finalize();
    }
    const args = filter.params.map((p) => (typeof p === "function" ? p(event) : p));
    const value = (filter.statement.values(...args) as Array<Array<unknown>>)[0]?.[0];
    return value === 1n || value === 1;
  }

  /**
   * Insert an enrollment at its first step. `from` is when the first wait counts from: the
   * trigger event's time for an event-started enrollment (`eventStarted`), else now (D101).
   */
  function start(
    sequenceId: bigint,
    subscriberId: bigint,
    triggerEventId: bigint | null,
    first: { id: bigint; wait: string },
    from: string,
    now: string,
    test: boolean,
    eventStarted: boolean,
    record: TriggerRecord | null = null,
  ): bigint {
    const dueAt = dueAfter(from, first.wait, test);
    const id = (
      q
        .get("enrollment-insert")
        .get(
          sequenceId,
          subscriberId,
          triggerEventId,
          first.id,
          dueAt,
          now,
          now,
          test ? 1 : 0,
          eventStarted ? 1 : 0,
          record?.id ?? null,
          record ? record.occurredAt.toISOString() : null,
        ) as {
        id: bigint;
      }
    ).id;
    // The scheduler claims in its own transaction, after the caller's commit.
    if (dueAt <= now) {
      due();
    }
    return id;
  }
  const end = (id: bigint, status: string, reason: string, now: string) =>
    q.get("enrollment-end").run(status, reason, now, now, id).changes === 1;

  /** Events API steps 2-3 for one event, in that order. */
  const exitThenTrigger: ExitThenTrigger = (event) => {
    const now = event.receivedAt;
    const reason = `event:${event.name}`;
    const exited = (
      q.get("exit-by-event").all(reason, now, now, event.subscriberId, event.name) as Array<{
        id: bigint;
        sequence_id: bigint;
      }>
    ).sort((a, b) => (a.id < b.id ? -1 : 1));
    const ended = exited.map((row) => ({
      id: numberID(row.id),
      sequence_id: numberID(row.sequence_id),
      exit_reason: reason,
    }));
    const started: Array<{ id: number | object; sequence_id: number | object }> = [];
    const skipped: Array<{ sequence_id: number | object; reason: string }> = [];
    // Old events never start sequences, and name no skip: that is a window, not the subscriber.
    if (!event.triggerEligible) {
      return { started, ended, skipped };
    }
    const sequences = q.get("sequences-triggered-by").all(event.name) as Array<{
      id: bigint;
      trigger: string;
      reentry: string;
    }>;
    for (const sequence of sequences) {
      if (!matches(sequence.trigger, event)) {
        continue;
      }
      const first = q.get("first-step").get(sequence.id) as {
        id: bigint;
        wait: string;
      } | null;
      if (!first) {
        continue;
      }
      if (
        sequence.reentry === "never" &&
        q.get("any-enrollment").get(event.subscriberId, sequence.id)
      ) {
        continue;
      }
      const active = q.get("active-enrollment").get(event.subscriberId, sequence.id) as {
        id: bigint;
      } | null;
      if (active && sequence.reentry !== "always") {
        continue;
      }
      // The event would start this sequence (or replace its running enrollment). A blocklisted
      // subscriber starts none; a suppressed person (B124, D125) starts no marketing sequence. A
      // transactional sequence still starts for a suppressed person. Each refusal is named (B116, D131).
      const refused = blockedStart(event, sequence.id);
      if (refused) {
        skipped.push({ sequence_id: numberID(sequence.id), reason: refused });
        continue;
      }
      if (active) {
        // `always`: the running enrollment is replaced by this event.
        end(active.id, "exited", reason, now);
        ended.push({
          id: numberID(active.id),
          sequence_id: numberID(sequence.id),
          exit_reason: reason,
        });
      }
      const id = start(
        sequence.id,
        event.subscriberId,
        event.id,
        first,
        event.occurredAt,
        now,
        false,
        true,
      );
      started.push({ id: numberID(id), sequence_id: numberID(sequence.id) });
    }
    return { started, ended, skipped };
  };
  /**
   * Why an event may not start (or replace) this sequence's enrollment, or null when it may. Read
   * on the event's own subscriber state; a marketing start asks for the suppression only when that
   * can refuse it.
   */
  function blockedStart(
    event: Pick<RecordedEvent, "subscriberStatus" | "suppressed">,
    sequenceId: bigint,
  ): string | null {
    if (event.subscriberStatus === "blocklisted") {
      return "subscriber_blocklisted";
    }
    if (q.get("sequence-marketing").get(sequenceId) !== null && event.suppressed()) {
      return "suppressed";
    }
    return null;
  }

  /**
   * D173: exit-then-trigger for a source record (15-external-sources sections 4 and 6), inside the
   * record handler's write transaction. The exits end the subscriber's enrollments in external
   * sequences whose `exit_on` names the record; then each of `sequences` (the active external
   * sequences whose trigger the handler matched and whose `trigger.condition` it evaluated before
   * the transaction) starts under the same reentry and consent rules as a pushed event, with the
   * record as its trigger and its first wait counted from the record's `occurredAt` (never later
   * than now). A sequence whose trigger changed since the handler read it makes the whole call
   * `stale`: its condition was evaluated against another definition, so the caller rolls back and
   * reads again. A sequence no longer active is passed over.
   */
  function recordExitThenTrigger(input: {
    subscriberId: bigint;
    subscriberStatus: string;
    suppressed: () => boolean;
    record: TriggerRecord;
    sequences: ReadonlyArray<{ id: bigint; trigger: string }>;
  }): ReturnType<ExitThenTrigger> & { stale: boolean } {
    const now = at();
    const reason = `event:${input.record.name}`;
    const ended = (
      q
        .get("exit-by-record")
        .all(reason, now, now, input.subscriberId, input.record.name) as Array<{
        id: bigint;
        sequence_id: bigint;
      }>
    )
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((row) => ({
        id: numberID(row.id),
        sequence_id: numberID(row.sequence_id),
        exit_reason: reason,
      }));
    const started: Array<{ id: number | object; sequence_id: number | object }> = [];
    const skipped: Array<{ sequence_id: number | object; reason: string }> = [];
    const occurred = input.record.occurredAt.toISOString();
    const from = occurred < now ? occurred : now;
    for (const candidate of input.sequences) {
      const sequence = q.get("external-sequence").get(candidate.id) as {
        id: bigint;
        trigger: string;
        reentry: string;
      } | null;
      if (!sequence) {
        continue;
      }
      if (sequence.trigger !== candidate.trigger) {
        return { started: [], ended: [], skipped: [], stale: true };
      }
      const first = q.get("first-step").get(sequence.id) as { id: bigint; wait: string } | null;
      if (!first) {
        continue;
      }
      if (
        sequence.reentry === "never" &&
        q.get("any-enrollment").get(input.subscriberId, sequence.id)
      ) {
        continue;
      }
      const active = q.get("active-enrollment").get(input.subscriberId, sequence.id) as {
        id: bigint;
      } | null;
      if (active && sequence.reentry !== "always") {
        continue;
      }
      const refused = blockedStart(input, sequence.id);
      if (refused) {
        skipped.push({ sequence_id: numberID(sequence.id), reason: refused });
        continue;
      }
      if (active) {
        end(active.id, "exited", reason, now);
        ended.push({
          id: numberID(active.id),
          sequence_id: numberID(sequence.id),
          exit_reason: reason,
        });
      }
      const id = start(
        sequence.id,
        input.subscriberId,
        null,
        first,
        from,
        now,
        false,
        true,
        input.record,
      );
      started.push({ id: numberID(id), sequence_id: numberID(sequence.id) });
    }
    return { started, ended, skipped, stale: false };
  }

  const at = () => clock.now().toISOString();
  const subscriberEffects: SubscriberEffects = {
    blocklisted(ids) {
      if (ids.length) {
        q.get("exit-by-subscribers").run(at(), at(), json(ids));
      }
    },
    unsubscribed(ids, listIds) {
      if (ids.length && listIds.length) {
        q.get("exit-by-lists").run(at(), at(), json(ids), json(listIds));
      }
    },
  };
  const unsubscribeEffects: UnsubscribeEffects = {
    // The requested list exits even when its membership was already unsubscribed, so a repeated
    // request ends an enrollment started after the first one.
    unsubscribed({ subscriberId, listId, listIds }) {
      subscriberEffects.unsubscribed([subscriberId], [...new Set([listId, ...listIds])]);
    },
    // B130 (D128): the public "all lists" option ends the enrollments whose next step is marketing.
    unsubscribedAll({ subscriberId }) {
      q.get("exit-marketing-by-subscriber").run(at(), at(), subscriberId);
    },
  };

  // Listing builds its statement from the filters present, so each shape uses its index.
  const listStatements = new Map<string, { rows: Statement; total: Statement }>();
  function listStatement(filter: EnrollmentFilter) {
    const clauses: Array<string> = [];
    if (filter.sequenceId !== undefined) {
      clauses.push("sequence_id = ?");
    }
    if (filter.subscriberId !== undefined) {
      clauses.push("subscriber_id = ?");
    }
    if (filter.status !== undefined) {
      clauses.push("status = ?");
    }
    if (filter.exitReason !== undefined) {
      clauses.push("exit_reason = ?");
    }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    let statements = listStatements.get(where);
    if (!statements) {
      statements = {
        rows: db.prepare<unknown, Array<SQLQueryBindings>>(
          `SELECT id, sequence_id, subscriber_id, trigger_event_id, step_id, due_at, status, exit_reason, exit_condition, created_at, updated_at, finished_at, test, trigger_external_id, trigger_occurred_at, error_since, (SELECT name FROM sequences WHERE sequences.id = sequence_id) AS sequence_name, (SELECT source FROM sequences WHERE sequences.id = sequence_id) AS sequence_source FROM enrollments${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
        ),
        total: db.prepare<unknown, Array<SQLQueryBindings>>(
          `SELECT count(*) AS n FROM enrollments${where}`,
        ),
      };
      listStatements.set(where, statements);
    }
    const args: Array<Param> = [
      ...(filter.sequenceId !== undefined ? [filter.sequenceId] : []),
      ...(filter.subscriberId !== undefined ? [filter.subscriberId] : []),
      ...(filter.status !== undefined ? [filter.status] : []),
      ...(filter.exitReason !== undefined ? [filter.exitReason] : []),
    ];
    return { statements, args };
  }

  return {
    exitThenTrigger,
    recordExitThenTrigger,
    /** D173: the active external sequences a record under `name` may start, with their trigger JSON. */
    externalTriggers(name: string) {
      return q.get("external-triggered-by").all(name) as Array<{
        id: bigint;
        trigger: string;
        reentry: string;
      }>;
    },
    /**
     * D173: the names external sequences use, for the source stream's subscription: active
     * triggers, and active or paused `exit_on`. One read, sorted and unique.
     */
    externalEventNames(): Array<string> {
      return (q.get("external-names").all() as Array<{ name: string }>).map((row) => row.name);
    },
    /**
     * D173: end every active enrollment of a subscriber row whose person is gone (an address
     * conflict, 15-external-sources section 4): `canceled`, `subscriber_deleted`, as the scheduler
     * ends one whose subscriber was deleted. The caller holds the write.
     */
    endSubscriber(subscriberId: bigint): void {
      const now = at();
      q.get("end-by-subscriber").run("canceled", "subscriber_deleted", now, now, subscriberId);
    },
    subscriberEffects,
    unsubscribeEffects,
    get: byId,
    list<T = ReturnType<typeof project>>(
      filter: EnrollmentFilter,
      view: (rows: Array<EnrollmentRow>) => Array<T> = (rows) => rows.map(project) as Array<T>,
    ) {
      const { statements, args } = listStatement(filter);
      const rows = statements.rows.all(
        ...args,
        filter.perPage,
        (filter.page - 1) * filter.perPage,
      ) as Array<EnrollmentRow>;
      const total = (statements.total.get(...args) as { n: bigint }).n;
      return {
        results: view(rows),
        total: numberID(total),
        page: filter.page,
        per_page: filter.perPage,
      };
    },
    /**
     * Manual enroll of an existing, non-blocklisted subscriber. Reentry applies unless
     * `force`; a forced or `always` enroll replaces a running enrollment (canceled, manual).
     * A `trigger` (D101) must be the subscriber's own event under the sequence's trigger name and
     * becomes the enrollment's trigger. The caller holds the write transaction.
     */
    enroll(
      sequenceId: bigint,
      subscriberId: bigint,
      force: boolean,
      trigger: TriggerRef = null,
    ): EnrollOutcome {
      const sequence = q.get("sequence-for-enroll").get(sequenceId) as {
        id: bigint;
        status: string;
        reentry: string;
        source: string;
        event: string;
      } | null;
      if (!sequence) {
        return { error: "sequence_missing" };
      }
      if (sequence.status !== "active") {
        return { error: "sequence_inactive" };
      }
      const first = q.get("first-step").get(sequenceId) as {
        id: bigint;
        wait: string;
      } | null;
      if (!first) {
        return { error: "no_steps" };
      }
      const misfit = triggerMisfit(trigger, subscriberId, sequence);
      if (misfit) {
        return { error: misfit };
      }
      const now = at();
      if (
        !force &&
        sequence.reentry === "never" &&
        q.get("any-enrollment").get(subscriberId, sequenceId)
      ) {
        return { error: "reentry" };
      }
      const active = q.get("active-enrollment").get(subscriberId, sequenceId) as {
        id: bigint;
      } | null;
      if (active) {
        if (!force && sequence.reentry !== "always") {
          return { error: "reentry" };
        }
        end(active.id, "canceled", "manual", now);
      }
      const { eventId, record } = triggerIds(trigger);
      const id = start(sequenceId, subscriberId, eventId, first, now, now, false, false, record);
      return { enrollment: must(byId(id), "enrollment") };
    },
    /**
     * Test mode (05-sequences.md#test-mode): enroll beside any real enrollment, with waits
     * shortened by `after`. It needs what a normal enrollment needs and, when a step is marketing,
     * current consent on the sequence's list, as `consent` reports it (null or `frequency_cap`,
     * which delays a step and is not consent). It writes nothing else: reentry neither stops it
     * nor counts it. A `trigger` is checked and recorded as in `enroll` (D101). The caller holds
     * the write transaction.
     */
    enrollTest(
      sequenceId: bigint,
      subscriberId: bigint,
      consent: (listId: bigint | null) => string | null,
      trigger: TriggerRef = null,
    ): TestOutcome {
      const sequence = q.get("sequence-for-enroll").get(sequenceId) as {
        status: string;
        source: string;
        event: string;
      } | null;
      if (!sequence) {
        return { error: "sequence_missing" };
      }
      if (sequence.status !== "active") {
        return { error: "sequence_inactive" };
      }
      const first = q.get("first-step").get(sequenceId) as { id: bigint; wait: string } | null;
      if (!first) {
        return { error: "no_steps" };
      }
      const misfit = triggerMisfit(trigger, subscriberId, sequence);
      if (misfit) {
        return { error: misfit };
      }
      if (q.get("active-test").get(subscriberId, sequenceId)) {
        return { error: "test_running" };
      }
      const marketing = q.get("test-list").get(sequenceId) as { list_id: bigint | null } | null;
      if (marketing) {
        const reason = consent(marketing.list_id);
        if (reason && reason !== "frequency_cap") {
          return { error: "no_consent", reason };
        }
      }
      const now = at();
      const { eventId, record } = triggerIds(trigger);
      const id = start(sequenceId, subscriberId, eventId, first, now, now, true, false, record);
      return { enrollment: must(byId(id), "enrollment") };
    },
    /**
     * B127: the enrollments one page of a subscriber's events started or exited, by event ID. An event
     * started an enrollment it triggered, and exited one whose `exit_on` it names, at the time it was
     * received (the `at` given here, which an exit records as its finish).
     * B118h: an exit is shown on one event only, the one that would have ended the enrollment
     * (05-sequences.md#events-tab), so an exit whose event is on another page is not shown here.
     */
    eventLinks(
      subscriberId: bigint,
      events: Array<{ id: bigint; name: string; receivedAt: string }>,
    ): Map<bigint, { started: Array<EventLink>; exited: Array<EventLink> }> {
      const links = new Map<bigint, { started: Array<EventLink>; exited: Array<EventLink> }>();
      for (const event of events) {
        links.set(event.id, { started: [], exited: [] });
      }
      const rows = q
        .get("subscriber-event-links")
        .all(
          subscriberId,
          JSON.stringify(events.map((event) => event.id.toString())),
          JSON.stringify(events.map((event) => ({ name: event.name, at: event.receivedAt }))),
        ) as Array<{
        id: bigint;
        sequence_id: bigint;
        trigger_event_id: bigint | null;
        exit_reason: string | null;
        finished_at: string | null;
        sequence_name: string | null;
      }>;
      // B118h: an exit is shown on one event, the one that would have ended the enrollment. The events
      // module chooses it among all of the subscriber's events, in one read for the page; an exit whose
      // event is not on the page can only be shown on another page, so it is not asked for here.
      const pending: Array<{ link: EventLink; exit: ExitToShow }> = [];
      for (const row of rows) {
        const link = {
          enrollment_id: numberID(row.id),
          sequence_id: numberID(row.sequence_id),
          sequence_name: row.sequence_name,
        };
        if (row.trigger_event_id !== null) {
          links.get(row.trigger_event_id)?.started.push(link);
        }
        const matched = events.find(
          (event) =>
            row.exit_reason === `event:${event.name}` && row.finished_at === event.receivedAt,
        );
        if (matched) {
          pending.push({
            link,
            exit: {
              name: matched.name,
              receivedAt: matched.receivedAt,
              triggerId: row.trigger_event_id,
            },
          });
        }
      }
      const shown = exitShown.shownOn(
        subscriberId,
        pending.map((item) => item.exit),
      );
      pending.forEach((item, index) => {
        const eventId = shown[index];
        if (eventId !== null && eventId !== undefined) {
          links.get(eventId)?.exited.push(item.link);
        }
      });
      return links;
    },
    /** The steps of an enrollment's sequence, kept ones first in order, for its timeline. */
    steps(sequenceId: bigint) {
      return q.get("enrollment-steps").all(sequenceId) as Array<{
        id: bigint;
        position: bigint;
        kind: string;
        status: string;
        cap_policy: "defer" | "skip";
      }>;
    },
    /** Cancel an active enrollment (canceled, manual). The caller holds the write. */
    cancel(id: bigint): EnrollmentRow | "missing" | "inactive" {
      const row = byId(id);
      if (!row) {
        return "missing";
      }
      if (!end(id, "canceled", "manual", at())) {
        return "inactive";
      }
      return must(byId(id), "enrollment");
    },
    /**
     * Scheduler claim (05-sequences.md#scheduler): lease up to `limit` due enrollments of
     * active or archived sequences. The loop helper holds the write transaction. D188: with
     * `holdExternal` (the instance's sources module off) external sequences' enrollments wait.
     */
    claimDue(now: Date, lease: Date, limit: number, holdExternal = false): Array<bigint> {
      // In claim order (RETURNING has none), so a retry claimed with due work runs after it.
      return (
        q
          .get("claim-due")
          .all(lease.toISOString(), now.toISOString(), limit, holdExternal ? 1 : 0) as Array<{
          id: bigint;
          run_at: string;
        }>
      )
        .sort((a, b) =>
          a.run_at !== b.run_at ? (a.run_at < b.run_at ? -1 : 1) : a.id < b.id ? -1 : 1,
        )
        .map((row) => row.id);
    },
    /**
     * D188: the sources module turned on again. Every active enrollment's source outage window
     * (D172) starts anew, so the time it was held never counts toward the 72-hour limit (external
     * sequences' enrollments and, r1, pushed sequences' source-linked ones are held while off).
     */
    restartSourceWindows(): void {
      writeTransaction(db, () => {
        q.get("restart-source-windows").run();
      });
    },
    /** A claimed enrollment with its current sequence and step definition. */
    schedulerContext(id: bigint): SchedulerContext | null {
      return q.get("scheduler-context").get(id) as SchedulerContext | null;
    },
    /** Whether the claim still holds: active, same lease, same step. The caller holds the write. */
    owns(claim: Claim): boolean {
      return q.get("claimed").get(claim.id, claim.lease, claim.step.step_id) !== null;
    },
    /**
     * Move a claimed enrollment past its step: to the next active step, due `now + wait`, or
     * `completed` when none is left. A deleted step is passed without waiting again (the
     * current due time is kept) and does not count as a step that ran, so `updated_at`, which
     * conditions read as the last step time, changes only when a step ran. The caller holds
     * the write and has checked `owns`. `error_since` and `error_last` (D172) are cleared unless `keepErrorSince`
     * (a step passed without a source read deciding it, such as a late skip) or the step was
     * deleted.
     */
    advance(claim: Claim, now: Date, keepErrorSince = false): "advanced" | "completed" {
      const { step } = claim;
      const deleted = step.step_status === "deleted";
      const test = Boolean(step.test);
      const next = (
        deleted
          ? q.get("next-after-deleted").get(step.sequence_id, step.position)
          : q.get("next-after-active").get(step.sequence_id, step.position)
      ) as { id: bigint; wait: string } | null;
      const at = now.toISOString();
      if (!next) {
        q.get("claimed-complete").run(at, at, claim.id, claim.lease);
        return "completed";
      }
      const dueAt = deleted ? step.due_at : dueAfter(at, next.wait, test);
      // A deleted step keeps the previous step time; claimed-advance sets updated_at.
      const updated = deleted ? (byId(claim.id)?.updated_at ?? at) : at;
      const keep = keepErrorSince || deleted ? 1 : 0;
      q.get("claimed-advance").run(next.id, dueAt, keep, updated, claim.id, claim.lease);
      return "advanced";
    },
    /** End a claimed enrollment. The caller holds the write and has checked `owns`. */
    /** End a claimed enrollment; a `condition` exit keeps the condition's text (B127 r2). */
    endClaimed(
      claim: Claim,
      status: "canceled" | "exited",
      reason: string,
      now: Date,
      condition: string | null = null,
    ) {
      const at = now.toISOString();
      q.get("claimed-end").run(status, reason, condition, at, at, claim.id, claim.lease);
    },
    /**
     * Move a claimed enrollment's due time (frequency cap `defer`) and release it. `error_since`
     * and `error_last` (D172) are cleared unless `keepErrorSince` (no source read decided it, D180).
     */
    defer(claim: Claim, dueAt: Date, keepErrorSince = false) {
      q.get("claimed-defer").run(
        dueAt.toISOString(),
        claim.id,
        claim.lease,
        keepErrorSince ? 1 : 0,
      );
    },
    /**
     * Release a claimed enrollment, claimable again at `retryAt` (a bounded backoff) or at once
     * (null). Its `due_at`, which `max_late` measures from, is kept.
     */
    release(claim: Pick<Claim, "id" | "lease">, retryAt: Date | null) {
      q.get("claimed-release").run(retryAt?.toISOString() ?? null, claim.id, claim.lease);
    },
    /**
     * D216 (B193b): clear a waiting step's retry backoff once its earlier step's send settled,
     * and wake the scheduler so the next step proceeds promptly.
     */
    clearRetry(id: bigint): void {
      const changed = writeTransaction(db, () => q.get("clear-retry").run(id).changes > 0);
      if (changed) {
        due();
      }
    },
    /**
     * D172: release a claimed enrollment after a transient source failure, claimable again at
     * `retryAt`, with its outage window: `since` (the window's first failure) and `now` (this one).
     */
    releaseSourceRetry(claim: Pick<Claim, "id" | "lease">, retryAt: Date, since: Date, now: Date) {
      q.get("claimed-source-retry").run(
        retryAt.toISOString(),
        since.toISOString(),
        now.toISOString(),
        claim.id,
        claim.lease,
      );
    },
    /**
     * B5: recompute `due_at` of one batch of enrollments waiting on a step from the step's current
     * wait. A step's wait counts from when the enrollment reached it: the last step's time
     * (`updated_at`), else for an event-started enrollment the trigger event's time, else the
     * enrollment's creation (D101, also for a manual enrollment that names an earlier event).
     * Leased rows, `retry_at` and a test's 1-minute cap keep their rules; nothing is sent or
     * advanced. The caller holds the write. `next` is the cursor for the following batch, null
     * when the set is done.
     */
    rescheduleBatch(
      sequenceId: bigint,
      stepId: bigint,
      cursor: bigint,
      limit: number,
    ): { changed: number; next: bigint | null; dueNow: boolean } | "missing" {
      const step = q.get("reschedule-step").get(stepId, sequenceId) as { wait: string } | null;
      if (!step) {
        return "missing";
      }
      const now = at();
      const rows = q.get("reschedule-batch").all(sequenceId, stepId, cursor, now, limit) as Array<{
        id: bigint;
        due_at: string | null;
        retry_at: string | null;
        created_at: string;
        updated_at: string;
        test: bigint | number;
        wait_from_event: bigint | number;
        event_at: string | null;
      }>;
      let changed = 0,
        dueNow = false;
      for (const row of rows) {
        const started =
          Boolean(row.wait_from_event) && row.event_at !== null ? row.event_at : row.created_at;
        const from = row.updated_at > row.created_at ? row.updated_at : started;
        const computed = dueAfter(from, step.wait, Boolean(row.test));
        // A past time means "due now", never a past due time: the scheduler measures `max_late`
        // from `due_at`, so a stored past time would skip the step as late. A time already due
        // stays as it is, which also keeps a repeated call from changing anything.
        const dueAt =
          computed > now ? computed : row.due_at !== null && row.due_at <= now ? row.due_at : now;
        if (dueAt <= now) {
          dueNow = true;
        }
        if (dueAt === row.due_at) {
          continue;
        }
        const written = q.get("reschedule-set").run(dueAt, row.id, stepId, now).changes;
        // Claims order by `coalesce(retry_at, due_at)`: a backoff in progress decides when the
        // row runs, so a changed `due_at` there changes nothing the operator would see.
        if (row.retry_at === null) {
          changed += written;
        }
      }
      return {
        changed,
        next: rows.length === limit ? must(rows.at(-1), "last enrollment").id : null,
        dueNow,
      };
    },
    /** Wake the scheduler when a reschedule made work due. */
    wake() {
      due();
    },
    /** Called after an enrollment due now is created, inside the creating transaction. */
    onDue(fn: () => void) {
      due = fn;
    },
    /** Exit every active enrollment of an archived sequence. The caller holds the write. */
    archive(sequenceId: bigint) {
      q.get("exit-by-sequence").run(at(), at(), sequenceId);
    },
    close() {
      due = noop;
      for (const filter of filters.values()) {
        filter.statement.finalize();
      }
      filters.clear();
      for (const s of listStatements.values()) {
        s.rows.finalize();
        s.total.finalize();
      }
      listStatements.clear();
      exitShown.close();
      q.close();
    },
  };
}
export type Enrollments = ReturnType<typeof createEnrollments>;
