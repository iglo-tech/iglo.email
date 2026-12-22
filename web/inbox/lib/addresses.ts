import type { Address, Message } from "@/inbox/types";

const pattern = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;".]+$/;

export const isAddress = (value: string): boolean => pattern.test(value);

/** "Kowalski, Jan" <jan@example.com>, in the form `parseAddresses` reads back. */
export function formatAddress(person: Address): string {
  if (!person.name) {
    return person.address;
  }
  const name = /[,;<>"]/.test(person.name) ? `"${person.name.replaceAll('"', "'")}"` : person.name;
  return `${name} <${person.address}>`;
}

/** Splits typed or pasted text at commas, semicolons and line ends outside quotes and brackets. */
export function parseAddresses(text: string): Array<Address> {
  const parts = text.match(/(?:"[^"]*"|<[^>]*>|[^,;\n"<])+/g) ?? [];
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [, name = "", address] = /^(.*?)\s*<([^>]*)>$/s.exec(part) ?? [];
      return address === undefined
        ? { name: "", address: part }
        : { name: name.replaceAll('"', "").trim(), address: address.trim() };
    });
}

const key = (person: Address) => person.address.toLowerCase();

function unique(people: ReadonlyArray<Address>, except: ReadonlySet<string>): Array<Address> {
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

/** Whether "Reply all" would reach anyone "Reply" does not. */
export const hasMoreRecipients = (message: Message, own: ReadonlySet<string>): boolean =>
  replyRecipients(message, own, true).cc.length > 0;
