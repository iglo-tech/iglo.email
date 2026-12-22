import type { BounceEvent } from "@/bounces/store";
import type { SesEvent } from "@/deliverability/events";
import type { ProjectInbox } from "@/inbox/project";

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

function diagnostic(event: BounceEvent) {
  const meta: unknown = JSON.parse(event.meta);
  const codes = new Map<string, unknown>(
    meta && typeof meta === "object" ? Object.entries(meta) : [],
  );
  const reason = codes.get("diagnostic_code") || codes.get("bounce_sub_type") || "Refused for good";
  return `${event.email}: ${String(reason)}`;
}

/**
 * Gives a notice about a 1:1 message to the inbox that sent it, before the bounce store sees it
 * (docs/design/16-inbox.md, section 6): such mail never makes a subscriber bounce. `region` is the
 * topic's, which SES requires to be its own. False when no inbox sent the message.
 */
export function claimSesNotice(
  inboxes: ReadonlyArray<ProjectInbox["ses"]>,
  notice: {
    ses: SesEvent | null;
    events: ReadonlyArray<BounceEvent>;
    region: string;
  },
): boolean {
  const { ses, events, region } = notice;
  const ids = [ses?.sesId ?? "", ses?.messageId || (events[0]?.messageId ?? "")];
  for (const inbox of inboxes) {
    const message = ids.map((id) => inbox.outbound(id)).find((found) => found !== null);
    if (!message) {
      continue;
    }
    const accepted = ses
      ? { sesId: ses.sesId, visibleId: sesVisibleId(ses.sesId, region) }
      : undefined;
    const hard = events.filter((event) => event.type === "hard");
    if (!hard.length && ses?.type !== "Reject") {
      // Whatever else it says, SES has the message.
      inbox.settle(message.uuid, { status: "sent", ...accepted });
      return true;
    }
    const detail = hard.length
      ? hard.map(diagnostic).join("; ").slice(0, 1000)
      : "Amazon SES rejected the message.";
    const bounced = inbox.settle(message.uuid, { status: "bounced", detail, ...accepted });
    if (message.status !== "bounced") {
      inbox.push?.({
        id: `bounce:${bounced.uuid}`,
        title: `Not delivered: ${bounced.subject || "(no subject)"}`,
        body: detail.slice(0, 200),
        url: `/inbox/${inbox.slug}/t/${bounced.thread_uuid}`,
        tag: bounced.uuid,
        badge: inboxes.reduce((sum, item) => sum + item.unread(), 0),
      });
    }
    return true;
  }
  return false;
}
