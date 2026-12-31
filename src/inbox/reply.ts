// How an answer to a message starts: whom it goes to, from which address, and its subject. The app
// (web/inbox) and the inbox's MCP tools (agent-tools.ts) both begin a reply here, so an agent's draft
// is the one the app would have opened.
import type { Address, Mailbox, Message } from "@/inbox/types";

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1);
const key = (person: Address) => person.address.toLowerCase();

/** "Kowalski, Jan" <jan@example.com>, in the form the app's `parseAddresses` reads back. */
export function formatAddress(person: Address): string {
  if (!person.name) {
    return person.address;
  }
  const name = /[,;<>"]/.test(person.name) ? `"${person.name.replaceAll('"', "'")}"` : person.name;
  return `${name} <${person.address}>`;
}

/** Each address once, and none of `except`. */
export function unique(
  people: ReadonlyArray<Address>,
  except: ReadonlySet<string>,
): Array<Address> {
  const seen = new Set(except);
  return people.filter((person) => {
    const address = key(person);
    if (!address || seen.has(address)) {
      return false;
    }
    seen.add(address);
    return true;
  });
}

/** The addresses a mailbox may write from. A hidden primary is blank (`GET /mailboxes`). */
export const mailboxAddresses = (mailbox: Mailbox): Array<string> => [
  ...(mailbox.address ? [mailbox.address] : []),
  ...mailbox.aliases.map((alias) => alias.address),
];

export interface Recipients {
  readonly to: ReadonlyArray<Address>;
  readonly cc: ReadonlyArray<Address>;
}

/** Whom a reply goes to. Answering one's own message writes to the same people again. */
export function replyRecipients(
  message: Message,
  own: ReadonlySet<string>,
  all: boolean,
): Recipients {
  if (message.direction === "outbound") {
    return { to: message.to, cc: all ? message.cc : [] };
  }
  const to = unique(message.reply_to.length > 0 ? message.reply_to : [message.from], new Set());
  if (!all) {
    return { to, cc: [] };
  }
  // A catch-all takes mail to addresses that are nobody's, so `own` lacks them.
  const known = new Set([...own, message.delivered_to.toLowerCase(), ...to.map(key)]);
  return { to, cc: unique([...message.to, ...message.cc], known) };
}

/**
 * In the shared inbox: the one address of the mailbox this message was served at, or "" when that is
 * not certain and the writer has to choose.
 */
export function replySender(
  message: Message & { readonly served_addresses?: ReadonlyArray<string> },
  mailbox: Mailbox,
): string {
  const own = new Set(mailboxAddresses(mailbox));
  const served =
    message.direction === "outbound" ? [message.from.address] : (message.served_addresses ?? []);
  if (served.length !== 1) {
    return "";
  }
  const target = served[0] ?? "";
  if (own.has(target)) {
    return target;
  }
  const untagged = target.replace(/\+[^@]*@/, "@");
  if (own.has(untagged)) {
    return untagged;
  }
  if (
    message.direction === "outbound" ||
    mailbox.catch_all_domain !== domainOf(target) ||
    message.delivered_to === target
  ) {
    return "";
  }
  const same = [...own].filter((item) => domainOf(item) === domainOf(target));
  return same.length === 1 ? (same[0] ?? "") : "";
}

export function prefixedSubject(subject: string, prefix: "Re" | "Fwd"): string {
  const known = prefix === "Re" ? /^(re|odp|aw|sv|ynt)\s*:/i : /^(fwd?|pd|wg|tr)\s*:/i;
  return known.test(subject) ? subject : `${prefix}: ${subject}`;
}

/** The line above a quoted original, as plain text. */
export const attribution = (from: Address, date: string): string =>
  `On ${date}, ${formatAddress(from)} wrote:`;
