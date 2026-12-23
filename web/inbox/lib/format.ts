// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import type { Address, Attachment, ThreadSummary } from "@/inbox/types";

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/** List rows: "15:42" today, "Apr 15" this year, "Apr 15, 2024" before. */
export function listDate(value: string, now = new Date()): string {
  const date = new Date(value);
  if (sameDay(date, now)) {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}

/** Message headers: "15:42" today, "Tue, Apr 15, 15:42" this year, with the year before that. */
export function messageDate(value: string, now = new Date()): string {
  const date = new Date(value);
  const isToday = sameDay(date, now);
  return date.toLocaleString(undefined, {
    weekday: isToday ? undefined : "short",
    month: isToday ? undefined : "short",
    day: isToday ? undefined : "numeric",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export const fullDate = (value: string): string =>
  new Date(value).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" });

export function fileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return bytes < 1024 * 1024
    ? `${Math.round(bytes / 1024)} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const totalSize = (files: ReadonlyArray<Pick<Attachment, "size">>): number =>
  files.reduce((sum, file) => sum + file.size, 0);

export const displayName = (person: Address): string =>
  person.name || (person.address.split("@")[0] ?? "") || "Unknown sender";

export const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1);

export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

const shortName = (person: Address): string => {
  const name = displayName(person);
  // "Kowalski, Jan" and "Fjord Hotel" stay whole; "Nora Lindqvist" becomes "Nora".
  return person.name && !name.includes(",") && name.split(" ").length === 2
    ? (name.split(" ")[0] ?? name)
    : name;
};

/** Who a list row is from, or in Sent and Drafts whom it is to. The mailbox itself reads "me". */
export function rowNames(thread: ThreadSummary, own: ReadonlySet<string>, view: string): string {
  if (view === "sent" || view === "drafts") {
    const { recipients } = thread;
    const names = recipients.map(recipients.length === 1 ? displayName : shortName);
    return names.length > 0 ? `To: ${names.join(", ")}` : "No recipient yet";
  }
  const { participants } = thread;
  return participants
    .map((person) =>
      own.has(person.address)
        ? "me"
        : participants.length === 1
          ? displayName(person)
          : shortName(person),
    )
    .join(", ");
}
