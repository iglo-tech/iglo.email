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

/**
 * Splits text at commas, semicolons and line ends outside quotes. Every part comes back, also one that
 * isn't an address, so nothing written gets lost.
 */
export function parseAddresses(text: string): Array<Address> {
  const parts = text.match(/(?:"[^"]*"|[^,;\n])+/g) ?? [];
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [, name = "", address = ""] = /^(.*?)\s*<([^>]*)>?$/s.exec(part) ?? [];
      return address.trim()
        ? { name: name.replaceAll('"', "").trim(), address: address.trim() }
        : { name: "", address: part };
    });
}

export interface TakenIn {
  /** Recipients that are written to the end. */
  readonly people: ReadonlyArray<Address>;
  /** What is still being written. */
  readonly rest: string;
}

/** Recipients followed by a separator are finished; one with an open quote isn't. */
export function takeTyped(text: string): TakenIn {
  const last = [...text.matchAll(/(?:"[^"]*(?:"|$)|[^,;\n"])+/g)].at(-1);
  if (!last || last.index + last[0].length < text.length) {
    return { people: parseAddresses(text), rest: "" };
  }
  return { people: parseAddresses(text.slice(0, last.index)), rest: last[0].trimStart() };
}

const isWhole = (person: Address) => isAddress(person.address);

/**
 * Takes in a paste between two pieces of text. What was there is taken in when it is an address and
 * stays otherwise. Null when the paste is only a piece of an address and belongs in the text.
 */
export function takePasted(before: string, pasted: string, after: string): TakenIn | null {
  const isInQuotes = (before.split('"').length - 1) % 2 === 1;
  if (isInQuotes || before.trimEnd().endsWith("<") || pasted.trimStart().startsWith("<")) {
    const people = parseAddresses(before + pasted + after);
    return people.length > 0 && people.every(isWhole) ? { people, rest: "" } : null;
  }
  const added = parseAddresses(pasted);
  if (added.length < 2 && !added.some(isWhole)) {
    return null;
  }
  const there = parseAddresses(before + after);
  return {
    people: [...there.filter(isWhole), ...added],
    rest: there
      .filter((person) => !isWhole(person))
      .map(formatAddress)
      .join(", "),
  };
}

const key = (person: Address) => person.address.toLowerCase();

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
