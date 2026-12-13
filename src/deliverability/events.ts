// Native (B187, D207): every Amazon SES event type that configuration-set event publishing sends
// through SNS, read into one bounded shape; listmonk has no equivalent. Bounce and Complaint are also
// read by src/bounces/ses.ts for the bounce records and actions; this reads them for the message log.
import { messageIdentity } from "@/bounces/ses";
import { sanitizeEmail } from "@/subscribers/email";

export const sesEventTypes = [
  "Send",
  "Delivery",
  "Bounce",
  "Complaint",
  "Reject",
  "DeliveryDelay",
  "RenderingFailure",
  "Open",
  "Click",
  "Subscription",
] as const;
export type SesEventType = (typeof sesEventTypes)[number];

const MAX_TEXT = 1000;
const MAX_SHORT = 200;
const addresses = /[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g;

const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown, limit = MAX_TEXT) =>
  typeof value === "string" && value ? value.slice(0, limit) : undefined;
/** Provider text loses the addresses it often repeats, as bounce `meta` does (D63). */
const scrubbed = (value: unknown, limit = MAX_TEXT) =>
  text(value, limit)?.replaceAll(addresses, "[address]");
const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** One SES event, as the message log stores it. Nothing here is trusted beyond its shape. */
export interface SesEvent {
  type: SesEventType;
  /** SES's own message ID (`mail.messageId`): one message log row each. */
  sesId: string;
  /** Our Message-ID header, from the headers or SES's common headers. */
  messageId: string;
  /** What the headers and the Message-ID name, as src/bounces/ses.ts reads them. */
  campaignUuid: string;
  subscriberUuid: string;
  sendUuid: string;
  /** The first destination, normalized as subscriber addresses are; empty when none is valid. */
  recipient: string;
  /** The domain of `mail.source`, lowercased. */
  senderDomain: string;
  subject: string;
  /** When SES accepted the message, never after `now`. */
  sentAt: string;
  /** When this event happened, never after `now`. */
  occurredAt: string;
  /** For Bounce: `hard` or `soft`, by src/bounces/ses.ts's rule; undefined for other types. */
  bounceType: "hard" | "soft" | undefined;
  /** Bounded codes and diagnostics; addresses replaced. */
  detail: Record<string, string | number>;
}

/** The codes an event type carries, before the empty ones are dropped. */
interface EventDetail {
  [key: string]: string | number | undefined;
}

/** `eventType` (event publishing) or `notificationType` (identity notifications). */
function eventType(inner: Record<string, unknown>): SesEventType | null {
  const raw =
    typeof inner.eventType === "string"
      ? inner.eventType
      : typeof inner.notificationType === "string"
        ? inner.notificationType
        : "";
  const name = raw === "Rendering Failure" ? "RenderingFailure" : raw;
  return (sesEventTypes as ReadonlyArray<string>).includes(name) ? (name as SesEventType) : null;
}

const clamp = (value: unknown, now: Date, fallback: number) => {
  const parsed = Date.parse(typeof value === "string" ? value : "");
  return new Date(
    Math.min(Number.isFinite(parsed) ? parsed : fallback, now.getTime()),
  ).toISOString();
};

const compact = (detail: Record<string, string | number | undefined>) =>
  Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== undefined)) as Record<
    string,
    string | number
  >;

/**
 * The event a verified notification's message describes, or null when it is not an SES event or
 * names no SES message ID.
 */
export function parseSesEvent(message: string, now: Date): SesEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return null;
  }
  const inner = record(parsed);
  const type = eventType(inner);
  if (!type) {
    return null;
  }
  const mail = record(inner.mail);
  const sesId = typeof mail.messageId === "string" ? mail.messageId.trim().slice(0, MAX_SHORT) : "";
  if (!sesId) {
    return null;
  }
  let campaignUuid = "",
    subscriberUuid = "",
    messageId = "";
  if (mail.headersTruncated !== true && Array.isArray(mail.headers)) {
    for (const header of mail.headers.slice(0, 200)) {
      const { name, value } = record(header);
      if (typeof name !== "string" || typeof value !== "string") {
        continue;
      }
      const lower = name.toLowerCase();
      if (lower === "x-listmonk-campaign" && !campaignUuid) {
        campaignUuid = value.trim();
      } else if (lower === "x-listmonk-subscriber" && !subscriberUuid) {
        subscriberUuid = value.trim();
      } else if (lower === "message-id" && !messageId) {
        messageId = value.trim();
      }
    }
  }
  const common = record(mail.commonHeaders);
  if (!messageId && typeof common.messageId === "string") {
    messageId = common.messageId.trim();
  }
  messageId = messageId.slice(0, MAX_TEXT);
  const identity = messageIdentity(messageId);
  campaignUuid = (campaignUuid || identity.campaignUuid).toLowerCase();
  subscriberUuid = (subscriberUuid || identity.subscriberUuid).toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(subscriberUuid)) {
    subscriberUuid = "";
  }
  const destination = Array.isArray(mail.destination) ? mail.destination : [];
  const first = destination.find((item): item is string => typeof item === "string");
  const recipient = (first && sanitizeEmail(first)) || "";
  const source = typeof mail.source === "string" ? mail.source : "";
  const at = source.lastIndexOf("@");
  const senderDomain =
    at >= 0
      ? source
          .slice(at + 1)
          .replace(/[>\s].*$/, "")
          .toLowerCase()
          .slice(0, MAX_SHORT)
      : "";
  const sent = clamp(mail.timestamp, now, now.getTime());
  const sentMs = Date.parse(sent);

  let occurredAt = sent;
  let bounceType: SesEvent["bounceType"];
  let detail: EventDetail = {};
  switch (type) {
    case "Delivery": {
      const delivery = record(inner.delivery);
      occurredAt = clamp(delivery.timestamp, now, sentMs);
      detail = {
        processing_ms: number(delivery.processingTimeMillis),
        smtp_response: scrubbed(delivery.smtpResponse),
        reporting_mta: text(delivery.reportingMTA, MAX_SHORT),
      };
      break;
    }
    case "Bounce": {
      const bounce = record(inner.bounce);
      occurredAt = clamp(bounce.timestamp, now, sentMs);
      const listed = Array.isArray(bounce.bouncedRecipients) ? bounce.bouncedRecipients : [];
      const entry = record(
        listed.find(
          (item) => sanitizeEmail(String(record(item).emailAddress ?? "")) === recipient,
        ) ?? listed[0],
      );
      const kind = typeof bounce.bounceType === "string" ? bounce.bounceType : "";
      const status = typeof entry.status === "string" ? entry.status : "";
      // src/bounces/ses.ts: Permanent is hard, and so is a Transient invalid domain (5.4.4).
      bounceType =
        kind === "Permanent" || (kind === "Transient" && status === "5.4.4") ? "hard" : "soft";
      detail = {
        bounce_type: text(kind, MAX_SHORT),
        bounce_sub_type: text(bounce.bounceSubType, MAX_SHORT),
        status: text(status, MAX_SHORT),
        action: text(entry.action, MAX_SHORT),
        diagnostic_code: scrubbed(entry.diagnosticCode),
        reporting_mta: text(bounce.reportingMTA, MAX_SHORT),
      };
      break;
    }
    case "Complaint": {
      const complaint = record(inner.complaint);
      occurredAt = clamp(complaint.timestamp, now, sentMs);
      detail = {
        feedback_type: text(complaint.complaintFeedbackType, MAX_SHORT),
        complaint_sub_type: text(complaint.complaintSubType, MAX_SHORT),
        user_agent: text(complaint.userAgent, MAX_SHORT),
      };
      break;
    }
    case "Reject":
      detail = { reason: scrubbed(record(inner.reject).reason) };
      break;
    case "DeliveryDelay": {
      const delay = record(inner.deliveryDelay);
      occurredAt = clamp(delay.timestamp, now, sentMs);
      const entry = record(
        Array.isArray(delay.delayedRecipients) ? delay.delayedRecipients[0] : undefined,
      );
      detail = {
        delay_type: text(delay.delayType, MAX_SHORT),
        status: text(entry.status, MAX_SHORT),
        diagnostic_code: scrubbed(entry.diagnosticCode),
        expires_at: text(delay.expirationTime, MAX_SHORT),
        reporting_mta: text(delay.reportingMTA, MAX_SHORT),
      };
      break;
    }
    case "RenderingFailure": {
      const failure = record(inner.failure);
      detail = {
        error: scrubbed(failure.errorMessage),
        template: text(failure.templateName, MAX_SHORT),
      };
      break;
    }
    case "Open": {
      const open = record(inner.open);
      occurredAt = clamp(open.timestamp, now, sentMs);
      // The address the request came from is not kept: the user agent is enough to tell a proxy.
      detail = { user_agent: text(open.userAgent, MAX_SHORT) };
      break;
    }
    case "Click": {
      const click = record(inner.click);
      occurredAt = clamp(click.timestamp, now, sentMs);
      // The query and fragment can carry the recipient's address or a token: only the page is kept.
      detail = { link: linkPage(text(click.link)), user_agent: text(click.userAgent, MAX_SHORT) };
      break;
    }
    case "Subscription": {
      const subscription = record(inner.subscription);
      occurredAt = clamp(subscription.timestamp, now, sentMs);
      detail = {
        contact_list: text(subscription.contactList, MAX_SHORT),
        source: text(subscription.source, MAX_SHORT),
      };
      break;
    }
    case "Send":
      break;
  }
  return {
    type,
    sesId,
    messageId,
    campaignUuid,
    subscriberUuid,
    sendUuid: identity.sendUuid,
    recipient,
    senderDomain,
    subject: typeof common.subject === "string" ? common.subject.slice(0, MAX_SHORT) : "",
    sentAt: sent,
    occurredAt,
    bounceType,
    detail: compact(detail),
  };
}

/** A clicked link without its query or fragment, or nothing when it is not a URL. */
function linkPage(link: string | undefined): string | undefined {
  if (!link) {
    return undefined;
  }
  try {
    const url = new URL(link);
    return `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}
