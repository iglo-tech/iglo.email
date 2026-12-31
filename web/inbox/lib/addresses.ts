import { formatAddress, replyRecipients } from "@/inbox/reply";
import type { Address, Message } from "@/inbox/types";

const pattern = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;".]+$/;

export const isAddress = (value: string): boolean => pattern.test(value);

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

/** Whether "Reply all" would reach anyone "Reply" does not. */
export const hasMoreRecipients = (message: Message, own: ReadonlySet<string>): boolean =>
  replyRecipients(message, own, true).cc.length > 0;
