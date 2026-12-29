import type { BounceEvent } from "@/bounces/store";
import type { SesEvent } from "@/deliverability/events";
import type { InstanceInbox, ProjectInbox } from "@/inbox/project";
import type { Message } from "@/inbox/types";
import { enqueuePush } from "@/push/store";
import { HttpError } from "@/server/response";

/** The Message-ID SES puts in place of ours: named after its region, except in us-east-1. */
export const sesVisibleId = (sesId: string, region: string) =>
  `<${sesId}@${region === "us-east-1" ? "email" : region}.amazonses.com>`;

/**
 * SES's id from the final SMTP reply of one of its endpoints, and the Message-ID recipients see.
 * Null for any other server, which keeps our Message-ID.
 */
export function sesAcceptance(reply: string, host: string) {
  const sesId = /^250 (?:\d\.\d\.\d )?ok ([0-9a-z]+(?:-[0-9a-z]+)+)$/i.exec(reply.trim())?.[1];
  const region =
    /(?:^|\.)email-smtp(?:-fips)?\.([a-z0-9-]+)\.(?:vpce\.)?amazonaws\.com(?:\.cn)?\.?$/i
      .exec(host)?.[1]
      ?.toLowerCase();
  return sesId && region ? { sesId, visibleId: sesVisibleId(sesId, region) } : null;
}

/** What one event says about its recipient, in words for the sender. */
function note(event: BounceEvent) {
  if (event.type === "complaint") {
    return `${event.email}: reported this message as spam`;
  }
  const meta: unknown = JSON.parse(event.meta);
  const codes = new Map<string, unknown>(
    meta && typeof meta === "object" ? Object.entries(meta) : [],
  );
  const reason = codes.get("diagnostic_code") || codes.get("bounce_sub_type");
  const text = String(reason || "no reason given").slice(0, 1000);
  return `${event.email}: ${event.type === "hard" ? "" : "not delivered, a temporary problem: "}${text}`;
}

interface FeedbackNotice {
  ses: SesEvent | null;
  sesId: string;
  events: ReadonlyArray<BounceEvent>;
  region: string;
}

function match(outbound: ProjectInbox["ses"]["outbound"], notice: FeedbackNotice) {
  const { ses, sesId, events } = notice;
  const header = ses?.messageId || events[0]?.messageId;
  return (sesId && outbound(sesId)) || (header && outbound(header)) || null;
}

function settlement({ ses, sesId, events, region }: FeedbackNotice) {
  const rejected = ses?.type === "Reject";
  const bounced = rejected || events.some((event) => event.type === "hard");
  return {
    status: bounced ? ("bounced" as const) : ("sent" as const),
    notes: rejected ? ["Amazon SES rejected the message."] : events.map(note),
    ...(sesId ? { sesId, visibleId: sesVisibleId(sesId, region) } : undefined),
  };
}

function notification(message: Message, notes: Array<string>, slug: string, badge: number) {
  return {
    id: `bounce:${message.uuid}`,
    title: `Not delivered: ${message.subject || "(no subject)"}`,
    body: notes.join("; ").slice(0, 200),
    url: `/_/inbox/${slug}/t/${message.thread_uuid}`,
    tag: message.uuid,
    badge,
  };
}

export interface InstanceFeedback {
  claim(notice: FeedbackNotice): boolean;
  sendsMail(): boolean;
}

/** Feedback follows the stored send even when the From domain has moved or has no project. */
export function createInstanceFeedback({
  store,
  held,
  routing,
}: Pick<InstanceInbox, "store" | "held"> & {
  routing: Pick<InstanceInbox["routing"], "unread">;
}): InstanceFeedback {
  return {
    sendsMail: () => store.sendsMail(),
    claim(notice) {
      store.checkActive();
      const message = match((id) => store.outbound(id), notice);
      if (!message) {
        return false;
      }
      const outcome = settlement(notice);
      store.settle(message.uuid, outcome, {
        check() {
          if (held()) {
            throw new HttpError(503, "Inbox is held", {}, "held");
          }
        },
        bounced(bounced) {
          const payload = notification(bounced, outcome.notes, "_", routing.unread(0).unread);
          enqueuePush(store.db, "", payload, store.clock.now());
        },
      });
      return true;
    },
  };
}

/** Before cutover, each project has its own Inbox and the push queue is a separate database. */
export function claimSesNotice(
  inboxes: ReadonlyArray<ProjectInbox["ses"]>,
  notice: FeedbackNotice,
): boolean {
  for (const inbox of inboxes) {
    const message = match(inbox.outbound, notice);
    if (!message) {
      continue;
    }
    const outcome = settlement(notice);
    const settled = inbox.settle(message.uuid, outcome);
    if (outcome.status === "bounced" && message.status !== "bounced") {
      inbox.push?.(
        notification(
          settled,
          outcome.notes,
          inbox.slug,
          inboxes.reduce((sum, item) => sum + item.unread(), 0),
        ),
      );
    }
    return true;
  }
  return false;
}
