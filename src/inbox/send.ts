import type { App } from "@/app";
import { sesAcceptance } from "@/inbox/ses";
import type { InboxStore, Settlement } from "@/inbox/store";
import type { Address, Draft, DraftSend, Message } from "@/inbox/types";
import { MAX_RAW, textOf } from "@/inbox/mime";
import { references } from "@/inbox/columns";
import type { Composed, MessageHeaders, Outcome } from "@/messaging/email";
import type { Sender } from "@/messaging/dispatcher";
import { plainText } from "@/messaging/plain";
import { HttpError } from "@/server/response";
import { refuseWhileHeld } from "@/settings/hold";
import { createMessageBudget } from "@/templates/renderer";
import type { ByteGate, Reservation } from "@/tx/gate";
import type { AddressPolicy } from "@/validation/policy";

const MAX_RECIPIENTS = 50;
/** The files, the message built from them, and what storing and sending it copy. */
const SEND_COPIES = 6;
/** The ids of a long chain that still go out: the first and the latest. */
const LATEST_REFERENCES = 20;

const REFUSALS = new Map([
  ["invalid_syntax", "this is not a complete email address"],
  ["blocked", "an address rule of this instance blocks it"],
  ["disposable", "it belongs to a disposable address provider"],
  ["hard_bounced", "mail to it bounced earlier"],
  ["complained", "it reported earlier mail as spam"],
]);
/** Reasons an operator's `allow` rule for the address overrides (D206). */
const OVERRIDABLE = new Set(["disposable", "hard_bounced", "complained"]);

/** Why a recipient is refused, for the person sending: which address, why, and what would allow it. */
function refusal(address: string, skipReason: string) {
  const reason = skipReason.replace(/^address_rejected:/, "");
  const text = `${address}: ${REFUSALS.get(reason) ?? `not accepted (${reason})`}.`;
  return OVERRIDABLE.has(reason)
    ? `${text} To send anyway, add an "allow" rule for ${address} under Subscribers, Address rules.`
    : text;
}

function settlement(outcome: Outcome): Settlement {
  if (outcome.status === "accepted") {
    return {
      status: "sent",
      refused: (outcome.refusals ?? []).map(({ address, reply }) => ({ address, reason: reply })),
      ...sesAcceptance(outcome.reply ?? "", outcome.host ?? ""),
    };
  }
  // A 4xx or 5xx to the message itself is an answer: the server did not take it.
  if (outcome.status === "ambiguous" && !outcome.reply) {
    return { status: "unknown" };
  }
  const detail = outcome.reply
    ? `The mail server refused the message: ${outcome.reply}`
    : outcome.stage === "not-started"
      ? "The server stopped before the message went out."
      : "The mail server could not be reached.";
  return { status: "failed", detail: detail.slice(0, 1000) };
}

const listed = (address: Address) => ({
  name: address.name,
  address: address.address.trim(),
});

export function createInboxSend(options: {
  app: App;
  store: InboxStore;
  policy: Pick<AddressPolicy, "skipReason">;
  sender: Pick<Sender, "compose">;
  /** The process's one attachment budget, shared with transactional mail. */
  attachments: ByteGate;
}) {
  const { app, store, policy, sender } = options;
  const running = new Map<string, Promise<Message>>();

  async function compose(draft: Draft, from: Address, held: Reservation | null) {
    const [to, cc, bcc] = [draft.to.map(listed), draft.cc.map(listed), draft.bcc.map(listed)];
    const body = store.body(draft.uuid);
    // The stored markup is already clean, so a quote opens with exactly this tag.
    const html = `<div>${body.html_body.replaceAll(
      "<blockquote>",
      '<blockquote type="cite" style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">',
    )}</div>`;
    const text = (await plainText(html, createMessageBudget())) || textOf(body.html_body);
    const ids = references(body.references_json).filter(Boolean);
    const chain =
      ids.length > LATEST_REFERENCES + 1 ? [ids[0] ?? "", ...ids.slice(-LATEST_REFERENCES)] : ids;
    const headers: MessageHeaders = {};
    if (body.in_reply_to) {
      headers["In-Reply-To"] = `<${body.in_reply_to}>`;
    }
    if (chain.length) {
      headers.References = chain.map((id) => `<${id}>`).join(" ");
    }
    const attachments: Array<{ name: string; content: Uint8Array; contentType: string }> = [];
    for (const { uuid, filename, content_type } of draft.attachments) {
      const { stream } = store.attachment(uuid);
      attachments.push({
        name: filename,
        content: await new Response(stream).bytes(),
        contentType: content_type || "application/octet-stream",
      });
    }
    let message: Composed | undefined;
    try {
      message = await sender.compose(
        {
          from: from.address,
          to: to.map(({ address }) => address),
          mailboxes: { from, to, cc, bcc },
          subject: draft.subject,
          contentType: "html",
          body: Buffer.from(html),
          altBody: Buffer.from(text),
          headers,
          attachments,
        },
        (address) => !policy.skipReason(address),
      );
    } catch (error) {
      if (error instanceof HttpError) {
        throw error;
      }
      throw new HttpError(400, "This message cannot be built from what it contains.");
    }
    if (!message) {
      throw new HttpError(503, "No SMTP server is set up to send this message.");
    }
    if (message.raw.length > MAX_RAW) {
      throw new HttpError(413, "The message is over 40 MB with its attachments encoded.");
    }
    held?.shrink(message.raw.length * 3);
    return message;
  }

  /** Everything that can refuse the draft comes first; from `beginSend` on it is a sent message. */
  async function deliver(uuid: string, seen: DraftSend): Promise<Message> {
    refuseWhileHeld(app.db);
    const draft = store.draft(uuid);
    const files = new Set(seen.attachments);
    if (
      seen.revision !== draft.revision ||
      files.size !== draft.attachments.length ||
      !draft.attachments.every((part) => files.has(part.uuid))
    ) {
      throw new HttpError(409, "The draft changed. Look at it again before you send it.");
    }
    const recipients = [...draft.to, ...draft.cc, ...draft.bcc].map(listed);
    if (!recipients.length) {
      throw new HttpError(400, "Add at least one recipient.");
    }
    if (recipients.length > MAX_RECIPIENTS) {
      throw new HttpError(400, `A message can have at most ${MAX_RECIPIENTS} recipients.`);
    }
    for (const { address } of recipients) {
      const reason = policy.skipReason(address);
      if (reason) {
        throw new HttpError(400, refusal(address, reason));
      }
    }
    const mailbox = store.mailboxes().find((box) => box.uuid === draft.mailbox);
    const from = [mailbox, ...(mailbox?.aliases ?? [])].find((own) => own?.address === draft.from);
    if (!from) {
      throw new HttpError(400, `${draft.from} is no longer an address of this mailbox.`);
    }
    const size = draft.attachments.reduce((sum, part) => sum + part.size, 0);
    const held = size ? await options.attachments.acquire(size * SEND_COPIES) : null;
    if (size && !held) {
      throw new HttpError(429, "Too many messages with attachments are being sent. Try again.");
    }
    try {
      const message = await compose(
        draft,
        { name: from.display_name, address: from.address },
        held,
      );
      if (await store.beginSend(uuid, seen, message.messageId, message.raw)) {
        let outcome: Settlement;
        try {
          outcome = settlement(await message.send().result);
        } catch {
          // The hold was placed in between: nothing was handed to the emailer.
          outcome = { status: "failed", detail: "Sending is on hold." };
        }
        store.settle(uuid, outcome);
      }
      return find(uuid);
    } finally {
      held?.release();
    }
  }
  function find(uuid: string) {
    const message = store.message(uuid);
    if (!message || message.direction !== "outbound") {
      throw new HttpError(404);
    }
    return message;
  }
  /** A draft is sent once: whoever asks again gets what the first request got. */
  return async (uuid: string, seen: () => Promise<DraftSend>): Promise<Message> => {
    if (!running.has(uuid) && find(uuid).status === "draft") {
      const body = await seen();
      if (!running.has(uuid) && find(uuid).status === "draft") {
        const work = deliver(uuid, body).finally(() => running.delete(uuid));
        running.set(uuid, work);
      }
    }
    return running.get(uuid) ?? find(uuid);
  };
}
