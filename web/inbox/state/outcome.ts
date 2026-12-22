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
  readonly other: { readonly title: string; readonly header: string };
  /** For someone who opens the draft and finds it submitted. */
  readonly found: string;
}

const outcomes: Record<Exclude<MessageStatus, "draft" | "received">, Outcome> = {
  sent: {
    own: { title: "Message sent", variant: "success" },
    other: {
      title: "This draft was already sent from another window",
      header: "Sent from another window",
    },
    found: "It was sent.",
  },
  sending: {
    own: { title: "Sending…", variant: "success" },
    other: {
      title: "This draft is being sent from another window",
      header: "Being sent from another window",
    },
    found: "It's being sent.",
  },
  failed: {
    own: { title: "Your message wasn't sent", variant: "error" },
    other: {
      title: "Another window tried to send this draft, and that failed",
      header: "Not sent",
    },
    found: "Sending it failed. Its conversation shows what you can do.",
  },
  unknown: {
    own: { title: "We don't know if this was sent", variant: "warning" },
    other: {
      title: "Another window tried to send this draft, and we don't know if it was sent",
      header: "We don't know if this was sent",
    },
    found: "We don't know if it was sent. Its conversation shows what you can do.",
  },
  bounced: {
    own: { title: "Your message wasn't delivered", variant: "error" },
    other: {
      title: "This draft was sent from another window, but not delivered",
      header: "Sent from another window, not delivered",
    },
    found: "It was sent, but not delivered.",
  },
};

/** `deleted`: the server has neither the draft nor a message. Null: it couldn't be asked. */
export type Submitted = Message | "deleted" | null;

export const outcomeOf = ({ status }: Message): Outcome =>
  outcomes[status === "draft" || status === "received" ? "unknown" : status];

export function goneTexts(submitted: Submitted): Outcome["other"] & { readonly found: string } {
  if (submitted === null) {
    return {
      title: "This draft is no longer in Drafts",
      header: "Not saved",
      found: "It was deleted, or someone pressed Send in another window.",
    };
  }
  if (submitted === "deleted") {
    return { title: "This draft was deleted", header: "Not saved", found: "It was deleted." };
  }
  const { other, found } = outcomeOf(submitted);
  return { ...other, found };
}
