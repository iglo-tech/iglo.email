// Native (B191, D207): the SES message log of one project; listmonk has no equivalent. This module
// owns `ses_messages`, `ses_events` and `ses_alerts` (migration 41).
import type { Database } from "bun:sqlite";
import type { Clock } from "@/clock";
import { reportStats } from "@/deliverability/reports";
import { prepareNamedQueries } from "@/db/queries";
import type { SesEvent } from "@/deliverability/events";
import sql from "@/deliverability/store.sql" with { type: "text" };

export const messageKinds = ["campaign", "tx", "sequence", "test"] as const;
export type MessageKind = (typeof messageKinds)[number];
export const messageStatuses = [
  "sent",
  "delayed",
  "delivered",
  "failed",
  "rejected",
  "bounced",
  "complained",
] as const;
export type MessageStatus = (typeof messageStatuses)[number];
/** A later event moves the status only up this order: a complaint outranks a delivery. */
const rank = Object.fromEntries(messageStatuses.map((status, i) => [status, i])) as Record<
  MessageStatus,
  number
>;

/** What the project's own records say the message was. */
export interface Classified {
  kind: MessageKind;
  sendUuid: string | null;
  campaignUuid: string | null;
  /** The campaign delivery's subscriber, with `campaignUuid`. */
  subscriberUuid: string | null;
}
/** The message own tracking saw opened or clicked: a send's, or a campaign delivery's. */
export type Engaged = { sendUuid: string } | { campaignUuid: string; subscriberUuid: string };

export interface Range {
  from: string;
  to: string;
}
export interface Totals {
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  hard_bounced: number;
  soft_bounced: number;
  complained: number;
  rejected: number;
  delayed: number;
  failed: number;
}
export interface SeriesPoint {
  bucket: string;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
}
export interface DomainRow {
  domain: string;
  sent: number;
  delivered: number;
  opened: number;
  hard_bounced: number;
  soft_bounced: number;
  complained: number;
  delayed: number;
}
export interface MessageRow {
  id: number;
  ses_id: string;
  message_id: string;
  kind: MessageKind;
  send_uuid: string | null;
  campaign_uuid: string | null;
  recipient: string;
  sender_domain: string;
  subject: string;
  sent_at: string;
  status: MessageStatus;
  bounce_type: "hard" | "soft" | null;
  delivered_at: string | null;
  opened_at: string | null;
  clicked_at: string | null;
  bounced_at: string | null;
  complained_at: string | null;
  rejected_at: string | null;
  delayed_at: string | null;
  failed_at: string | null;
  opens: number;
  clicks: number;
}
export interface EventRow {
  type: string;
  occurred_at: string;
  received_at: string;
  detail: Record<string, unknown>;
}
export interface MessageFilter extends Range {
  kind: string;
  status: string;
  /** Part of the recipient or the subject, lowercased. */
  query: string;
}
export interface ProblemRecipient {
  recipient: string;
  sent: number;
  hard_bounced: number;
  soft_bounced: number;
  complained: number;
  last_problem_at: string;
}
export interface WindowCounts {
  sent: number;
  hard_bounced: number;
  complained: number;
}
export type AlertMetric = "bounce" | "complaint";

const filterArgs = (f: MessageFilter) => [f.from, f.to, f.kind, f.status, f.query] as const;
/** Where the export's walk stands: the last row it read. */
interface Cursor {
  sent_at: string;
  id: number;
}

/** Rows the export reads at once. */
const EXPORT_PAGE = 1000;

const domainOf = (address: string) => {
  const at = address.lastIndexOf("@");
  return at >= 0 ? address.slice(at + 1) : "";
};
/** SQLite counts come back as numbers or bigints; the API serves numbers. */
function numbers<T>(row: unknown): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    out[key] = typeof value === "bigint" ? Number(value) : value;
  }
  return out as T;
}

export function createDeliverabilityStore(db: Database, clock: Clock) {
  const q = prepareNamedQueries(db, [{ name: "deliverability/store", sql }]);
  const iso = () => clock.now().toISOString();

  return {
    dmarc(limit: number, offset: number) {
      const stats = reportStats(db, limit, offset);
      return { ...stats, results: stats.results.map((row) => numbers(row)) };
    },
    /**
     * Records one SES event in the caller's write transaction: the message row on its first event,
     * the event, and the outcome it adds. SES's own Open and Click events are kept in the message's
     * events and count nowhere: opens and clicks are own tracking's (`engaged`, D207). `engagement`
     * false drops them (the project's `privacy.disable_tracking`). The caller dedupes SNS deliveries.
     */
    record(event: SesEvent, classified: Classified, engagement: boolean): boolean {
      if (!db.inTransaction) {
        throw new Error("SES events are recorded in the caller's transaction");
      }
      if (!engagement && (event.type === "Open" || event.type === "Click")) {
        return false;
      }
      const now = iso();
      q.get("message-insert").run(
        event.sesId,
        event.messageId,
        classified.kind,
        classified.sendUuid,
        classified.campaignUuid,
        classified.subscriberUuid,
        event.recipient,
        domainOf(event.recipient),
        event.senderDomain,
        event.subject,
        event.sentAt,
        event.type === "Send" ? 1 : 0,
        now,
      );
      const message = q.get("message-by-ses-id").get(event.sesId) as {
        id: bigint;
        status: MessageStatus;
        bounce_type: "hard" | "soft" | null;
      };
      if (event.type === "Send") {
        q.get("message-send-seen").run(message.id, now);
      }
      q.get("event-insert").run(
        message.id,
        event.type,
        event.occurredAt,
        now,
        JSON.stringify(event.detail),
      );
      const at = event.occurredAt;
      const next: MessageStatus | null =
        event.type === "Delivery"
          ? "delivered"
          : event.type === "DeliveryDelay"
            ? "delayed"
            : event.type === "Bounce"
              ? "bounced"
              : event.type === "Complaint"
                ? "complained"
                : event.type === "Reject"
                  ? "rejected"
                  : event.type === "RenderingFailure"
                    ? "failed"
                    : null;
      if (!next) {
        return true;
      }
      const status = rank[next] > rank[message.status] ? next : message.status;
      const when = (type: SesEvent["type"]) => (event.type === type ? at : null);
      q.get("message-outcome").run(
        message.id,
        status,
        // A hard bounce stays hard; a later soft one does not soften it.
        event.type === "Bounce"
          ? event.bounceType === "hard"
            ? "hard"
            : (message.bounce_type ?? "soft")
          : null,
        when("Delivery"),
        when("DeliveryDelay"),
        when("Bounce"),
        when("Complaint"),
        when("Reject"),
        when("RenderingFailure"),
        now,
      );
      return true;
    },
    /**
     * Own tracking's open or click (D207): counted on the message SES reported for that send or
     * campaign delivery. Before SES's first event for it there is no message, and nothing counts.
     */
    engaged(message: Engaged, kind: "open" | "click") {
      const open = kind === "open" ? 1 : 0;
      const click = kind === "click" ? 1 : 0;
      if ("sendUuid" in message) {
        q.get("send-engagement").run(message.sendUuid, open, click, iso());
      } else {
        q.get("delivery-engagement").run(
          message.campaignUuid,
          message.subscriberUuid,
          open,
          click,
          iso(),
        );
      }
    },
    totals(range: Range, kind = ""): Totals {
      return numbers<Totals>(q.get("totals").get(range.from, range.to, kind));
    },
    /** Counts per UTC day (`day`) or hour (`hour`) of sending. */
    series(range: Range, unit: "day" | "hour", kind = ""): Array<SeriesPoint> {
      return q
        .get("series")
        .all(range.from, range.to, kind, unit === "day" ? 10 : 13)
        .map((row) => numbers<SeriesPoint>(row));
    },
    domains(range: Range, by: "recipient" | "sender", limit: number, kind = ""): Array<DomainRow> {
      return q
        .get(by === "recipient" ? "by-recipient-domain" : "by-sender-domain")
        .all(range.from, range.to, kind, limit)
        .map((row) => numbers<DomainRow>(row));
    },
    messages(filter: MessageFilter, limit: number, offset: number) {
      const args = filterArgs(filter);
      const total = Number((q.get("messages-count").get(...args) as { total: bigint }).total);
      const results = q
        .get("messages-page")
        .all(...args, limit, offset)
        .map((row) => numbers<MessageRow>(row));
      return { total, results };
    },
    /** Every matching row in page order, a page at a time, for the CSV export. */
    *exportMessages(filter: MessageFilter, max: number): Generator<MessageRow> {
      const args = filterArgs(filter);
      // Before every stored time: an ISO time sorts below U+FFFF.
      let last: Cursor = { sent_at: "\uffff", id: Number.MAX_SAFE_INTEGER };
      let left = max;
      while (left > 0) {
        const page = q
          .get("messages-after")
          .all(...args, last.sent_at, last.id, Math.min(EXPORT_PAGE, left))
          .map((row) => numbers<MessageRow>(row));
        for (const row of page) {
          yield row;
        }
        const tail = page.at(-1);
        if (!tail || page.length < Math.min(EXPORT_PAGE, left)) {
          return;
        }
        left -= page.length;
        last = tail;
      }
    },
    message(id: number): { message: MessageRow; events: Array<EventRow> } | null {
      const row = q.get("message-get").get(id);
      if (!row) {
        return null;
      }
      const events = (
        q.get("message-events").all(id) as Array<Omit<EventRow, "detail"> & { detail: string }>
      ).map((event) => ({ ...event, detail: JSON.parse(event.detail) as Record<string, unknown> }));
      return { message: numbers<MessageRow>(row), events };
    },
    recipient(email: string, limit: number) {
      return {
        totals: numbers<Totals>(q.get("recipient-totals").get(email)),
        messages: q
          .get("recipient-messages")
          .all(email, limit)
          .map((row) => numbers<MessageRow>(row)),
      };
    },
    problems(range: Range, limit: number): Array<ProblemRecipient> {
      return q
        .get("problem-recipients")
        .all(range.from, range.to, limit)
        .map((row) => numbers<ProblemRecipient>(row));
    },
    /** When the last SES event reached this project, or null if none ever did. */
    lastEventAt(): string | null {
      return (q.get("last-event").get() as { at: string | null }).at;
    },
    window(range: Range): WindowCounts {
      return numbers<WindowCounts>(q.get("window").get(range.from, range.to));
    },
    /** The raised warnings, in the caller's transaction. */
    alerts(): Set<AlertMetric> {
      return new Set(
        (q.get("alerts").all() as Array<{ metric: AlertMetric }>).map((row) => row.metric),
      );
    },
    raise(metric: AlertMetric) {
      q.get("alert-raise").run(metric, iso());
    },
    clear(metric: AlertMetric) {
      q.get("alert-clear").run(metric);
    },
    /** D25: a deleted or wiped subscriber's messages go, in the caller's transaction. */
    forget(emails: ReadonlyArray<string>) {
      if (!emails.length) {
        return;
      }
      const list = JSON.stringify(emails);
      q.get("forget-events").run(list);
      q.get("forget").run(list);
    },
    /**
     * The retention loop's pass, in its write transaction: messages sent before `before`, and their
     * events.
     */
    purge(before: Date, limit: number): Array<number> {
      const ids = (
        q.get("purge-page").all(before.toISOString(), limit) as Array<{ id: bigint }>
      ).map((row) => Number(row.id));
      if (ids.length) {
        const list = JSON.stringify(ids);
        q.get("purge-events").run(list);
        q.get("purge-messages").run(list);
      }
      return ids;
    },
    close() {
      q.close();
    },
  };
}
export type DeliverabilityStore = ReturnType<typeof createDeliverabilityStore>;
