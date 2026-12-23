// What the app says about a draft that was submitted. The message's own status decides, together with
// whether it is what this window shows (docs/design/16-inbox.md, section 11).
import type { Message, MessageStatus } from "@/inbox/types";

interface Outcome {
  /** This window's version. */
  readonly own: {
    readonly title: string;
    readonly variant: "success" | "warning" | "error";
  };
  /** Another version, submitted from another window. */
  readonly other: {
    readonly title: string;
    readonly header: string;
    /** The texts can be the same, which a revision doesn't tell. */
    readonly advice: string;
  };
  /** For someone who opens the draft and finds it submitted. */
  readonly found: string;
}

const CHECK_SENT = "Check the sent message before you send this again.";
const CHECK_MESSAGE = "Check that message before you send this again.";

const outcomes: Record<Exclude<MessageStatus, "draft" | "received">, Outcome> = {
  sent: {
    own: { title: "Message sent", variant: "success" },
    other: {
      title: "This draft was already sent from another window",
      header: "Sent from another window",
      advice: CHECK_SENT,
    },
    found: "It was sent.",
  },
  sending: {
    own: { title: "Sending…", variant: "success" },
    other: {
      title: "Another window started to send this draft",
      header: "Another window started to send this",
      advice: CHECK_MESSAGE,
    },
    found: "Someone pressed Send. Its conversation shows if it went out.",
  },
  failed: {
    own: { title: "Your message wasn't sent", variant: "error" },
    other: {
      title: "Another window tried to send this draft, and that failed",
      header: "Not sent",
      advice: CHECK_MESSAGE,
    },
    found: "Sending it failed. Its conversation shows what you can do.",
  },
  unknown: {
    own: { title: "We don't know if this was sent", variant: "warning" },
    other: {
      title: "Another window tried to send this draft, and we don't know if it was sent",
      header: "We don't know if this was sent",
      advice: CHECK_MESSAGE,
    },
    found: "We don't know if it was sent. Its conversation shows what you can do.",
  },
  bounced: {
    own: { title: "Your message didn't reach everyone", variant: "error" },
    other: {
      title: "This draft was sent from another window, but didn't reach everyone",
      header: "Sent from another window, with a problem",
      advice: CHECK_SENT,
    },
    found: "It was sent, but didn't reach everyone. Its conversation shows who.",
  },
};

/** `deleted`: the server has neither the draft nor a message, which can have been sent before. Null: it couldn't be asked. */
export type Submitted = Message | "deleted" | null;

export const outcomeOf = ({ status }: Message): Outcome =>
  outcomes[status === "draft" || status === "received" ? "unknown" : status];

export function goneTexts(submitted: Submitted): Outcome["other"] & { readonly found: string } {
  if (submitted === null) {
    return {
      title: "This draft is no longer in Drafts",
      header: "Not saved",
      advice: "Look in Sent before you send this again.",
      found: "It was deleted, or someone pressed Send in another window.",
    };
  }
  if (submitted === "deleted") {
    return {
      title: "This draft was deleted",
      header: "Not saved",
      advice: "",
      found: "It was deleted, as a draft or after it was sent.",
    };
  }
  const { other, found } = outcomeOf(submitted);
  return { ...other, found };
}
