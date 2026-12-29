import { Readable } from "node:stream";
import { inboxOff } from "@/inbox/switch";
import { sesAcceptance } from "@/inbox/ses";
import type { DraftGuard, InboxStore, Settlement } from "@/inbox/store";
import type { Address, Draft, DraftSend, Message } from "@/inbox/types";
import { SMALL_TEXT } from "@/inbox/renderer";
import type { Renderer } from "@/inbox/renderer";
import { references } from "@/inbox/columns";
import type { Composed, MessageHeaders, Outcome } from "@/messaging/email";
import type { Sender } from "@/messaging/dispatcher";
import { HttpError } from "@/server/response";
import { refuseWhileHeld, sendingHeld } from "@/settings/hold";
import type { ByteGate } from "@/tx/gate";
import type { AddressPolicy } from "@/validation/policy";

const MAX_RECIPIENTS = 50;
/**
 * Memory of a send per byte of its files, as measured (docs/perf/B192-inbox.md). They are read,
 * encoded, stored and sent in pieces, but a DKIM signer also holds the encoded message.
 */
const COPIES = 1.2;
const SIGNED_COPIES = 2.4;
/** The ids of a long chain that still go out: the first and the latest. */
const LATEST_REFERENCES = 20;
/** Longer ids cannot go on a line of their own. */
const MAX_REFERENCE = 900;
/** RFC 5322's limit, which servers enforce, without the line's CRLF. */
const MAX_LINE = 998;
/** Types whose content may not be encoded (RFC 2046), so its lines would go out as they are. */
const PLAIN_TYPE = /^(?!message\/|multipart\/)[\w!#$&^.+-]{1,127}\/[\w!#$&^.+-]{1,127}$/;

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

function settlement(outcome: Outcome, held: boolean): Settlement {
  const refused = (outcome.refusals ?? []).map(({ address, reply }) => ({
    address,
    reason: reply,
  }));
  if (outcome.status === "accepted") {
    return {
      status: "sent",
      refused,
      ...sesAcceptance(outcome.reply ?? "", outcome.host ?? ""),
    };
  }
  // A 4xx or 5xx at any point is an answer: the server did not take the message.
  if (outcome.status === "ambiguous" && !outcome.reply) {
    return { status: "unknown", refused };
  }
  const detail = outcome.reply
    ? `The mail server refused the message: ${outcome.reply}`
    : outcome.stage === "not-started"
      ? "The server stopped before the message went out."
      : outcome.stage === "wait-timeout"
        ? "The mail server was too slow to take this message. It wasn't sent."
        : outcome.stage === "not-permitted"
          ? held
            ? "Sending is on hold."
            : "This message was not permitted to be sent."
          : outcome.stage === "local"
            ? "This message cannot be built from what it contains."
            : "The mail server could not be reached.";
  return { status: "failed", detail: detail.slice(0, 1000), refused };
}

/**
 * Passes a message on, unless it has a line no server has to take. `ready` runs after the last piece,
 * when the message is about to be claimed.
 */
async function* lines(source: AsyncIterable<Uint8Array>, ready: () => void) {
  let length = 0;
  for await (const chunk of source) {
    let start = 0;
    while (start < chunk.length) {
      const at = chunk.indexOf(10, start);
      const end = at < 0 ? chunk.length : at;
      length += end - start;
      // The CR counts here.
      if (length > MAX_LINE + 1) {
        throw new HttpError(400, "A name or another field of this message is too long to send.");
      }
      if (at >= 0) {
        length = 0;
      }
      start = end + 1;
    }
    yield chunk;
  }
  ready();
}

const listed = (address: Address) => ({
  name: address.name,
  address: address.address.trim(),
});

const seenOf = ({ revision, attachments }: Draft): DraftSend => ({
  revision,
  attachments: attachments.map(({ uuid }) => uuid),
});
export function createInboxSend(options: {
  guard?: DraftGuard;
  held?: () => boolean;
  store: InboxStore;
  policy: Pick<AddressPolicy, "skipReason">;
  sender: Pick<Sender, "compose">;
  /** The process's one attachment budget, shared with transactional mail. */
  attachments: ByteGate;
  renderer: Pick<Renderer, "plain">;
  /** Throws once the inbox is off. */
  stillOn: () => void;
}) {
  const { store, policy, sender, renderer, stillOn } = options;
  const isHeld = () => options.held?.() || sendingHeld(store.db);
  const running = new Map<string, Promise<Message>>();

  async function compose(draft: Draft, from: Address, refuse: () => void) {
    const [to, cc, bcc] = [draft.to.map(listed), draft.cc.map(listed), draft.bcc.map(listed)];
    // The stored markup is already clean, so a quote opens with exactly this tag.
    const markup = () =>
      `<div>${store
        .body(draft.uuid)
        .html_body.replaceAll(
          "<blockquote>",
          '<blockquote type="cite" style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">',
        )}</div>`;
    const text = await renderer.plain(markup);
    options.guard?.check();
    store.draft(draft.uuid, seenOf(draft));
    const html = markup();
    const body = store.body(draft.uuid);
    const ids = references(body.references_json).filter((id) => id && id.length <= MAX_REFERENCE);
    const chain =
      ids.length > LATEST_REFERENCES + 1 ? [ids[0] ?? "", ...ids.slice(-LATEST_REFERENCES)] : ids;
    const headers: MessageHeaders = {};
    if (body.in_reply_to && body.in_reply_to.length <= MAX_REFERENCE) {
      headers["In-Reply-To"] = `<${body.in_reply_to}>`;
    }
    if (chain.length) {
      headers.References = chain.map((id) => `<${id}>`).join(" ");
    }
    const attachments = draft.attachments.map(({ uuid, filename, content_type }) => ({
      name: filename,
      content: Readable.from(store.intact(uuid)),
      contentType: PLAIN_TYPE.test(content_type) ? content_type : "application/octet-stream",
    }));
    let message: Composed | undefined;
    try {
      message = sender.compose(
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
        { copyAllowed: (address) => !policy.skipReason(address), refuse },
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
    return message;
  }

  /** Everything that can refuse the draft comes first; from `beginSend` on it is a sent message. */
  async function deliver(uuid: string, seen: DraftSend): Promise<Message> {
    refuseWhileHeld(store.db);
    options.guard?.check();
    const draft = store.draft(uuid, seen);
    const recipients = [...draft.to, ...draft.cc, ...draft.bcc].map(listed);
    if (!recipients.length) {
      throw new HttpError(400, "Add at least one recipient.");
    }
    if (recipients.length > MAX_RECIPIENTS) {
      throw new HttpError(400, `A message can have at most ${MAX_RECIPIENTS} recipients.`);
    }
    const allowed = () => {
      for (const { address } of recipients) {
        const reason = policy.skipReason(address);
        if (reason) {
          throw new HttpError(400, refusal(address, reason));
        }
      }
    };
    allowed();
    const guard = options.guard;
    const handoff = guard && {
      check() {
        guard.check();
        allowed();
      },
      changed() {
        guard.changed();
      },
    };
    const mailbox = store.mailboxes().find((box) => box.uuid === draft.mailbox);
    const from = [mailbox, ...(mailbox?.aliases ?? [])].find((own) => own?.address === draft.from);
    if (!from) {
      throw new HttpError(400, `${draft.from} is no longer an address of this mailbox.`);
    }
    const inboxDisabled = inboxOff();
    const isInboxOff = (error: unknown) =>
      error instanceof HttpError &&
      error.status === inboxDisabled.status &&
      error.message === inboxDisabled.message;
    let off = false;
    const message = await compose(draft, { name: from.display_name, address: from.address }, () => {
      try {
        stillOn();
      } catch (error) {
        if (!handoff || isInboxOff(error)) {
          off = true;
        }
        throw error;
      }
      if (handoff) {
        allowed();
      }
    });
    options.guard?.check();
    const files = draft.attachments.reduce((sum, part) => sum + part.size, 0);
    const written = store.body(uuid).html_body.length;
    // The markup and its plain text are held until the message is out. Ordinary ones never wait.
    const texts = written > SMALL_TEXT ? 2 * written : 0;
    const size = Math.ceil((files + texts) * (message.signed ? SIGNED_COPIES : COPIES));
    const held = size ? await options.attachments.acquire(size) : null;
    if (size && !held) {
      throw new HttpError(429, "Too many large messages are being sent. Try again.");
    }
    try {
      options.guard?.check();
      if (
        await store.beginSend(
          uuid,
          seen,
          message.messageId,
          lines(message.raw(), stillOn),
          from.display_name,
          handoff,
        )
      ) {
        const stored = Readable.from(store.raw(uuid));
        try {
          let outcome: Settlement;
          try {
            handoff?.check();
            const dispatch = message.send(stored);
            outcome = await dispatch.result.then(
              (sent) => settlement(sent, isHeld()),
              (): Settlement => ({ status: "unknown" }),
            );
          } catch (error) {
            // A hold or permission check refused before handing to the emailer.
            if (isInboxOff(error)) {
              off = true;
            }
            outcome = {
              status: "failed",
              detail: isHeld()
                ? "Sending is on hold."
                : "This message was not permitted to be sent.",
            };
          }
          if (off) {
            outcome = {
              status: "failed",
              detail: "The inbox was turned off before this went out.",
            };
          }
          store.settle(uuid, outcome);
        } finally {
          stored.destroy();
          store.endSend(uuid);
        }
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
      options.guard?.check();
      if (!running.has(uuid) && find(uuid).status === "draft") {
        const work = deliver(uuid, body).finally(() => running.delete(uuid));
        running.set(uuid, work);
      }
    }
    return running.get(uuid) ?? find(uuid);
  };
}
