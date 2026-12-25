import type { ImapImportInput, ImportJob } from "@/inbox/types";
import { ApiError } from "@/web/inbox/lib/api";
import { plural } from "@/web/inbox/lib/format";

const again = "Run the import again: it goes on where it stopped.";
const stuck = `Several messages in a row couldn't be read. ${again}`;

/** The importer's fixed texts (src/inbox/imap-import.ts) as the app says them. */
const jobErrors = new Map([
  [
    "IMAP authentication failed",
    "The mail server refused the sign-in. Check the address and the password, and that the account allows IMAP. Many providers want an app password here, not your normal one.",
  ],
  [
    "IMAP login temporarily unavailable. Try again later.",
    "The mail server reported a temporary problem. Run the import again later: it goes on where it stopped.",
  ],
  [
    "IMAP address refused",
    "The server name leads to a private or reserved address, which this instance doesn't connect to. Check the name.",
  ],
  ["No selectable IMAP folders", "There are no folders to import in that account."],
  ["IMAP stopped after consecutive read failures.", stuck],
  ["IMAP stopped after consecutive read failures across folders.", stuck],
  ["Remaining messages deferred after consecutive read failures.", stuck],
  ["Some folders could not be imported", `Some folders couldn't be read. ${again}`],
  [
    "Inbox turned off. Turn it on and run the import again.",
    `Receiving mail was turned off, and that stopped the import. ${again}`,
  ],
  ["Import interrupted", `The import was interrupted. ${again}`],
  ["interrupted; run it again", `The import was interrupted. ${again}`],
  ["Import failed", `Something went wrong here. ${again}`],
]);

export function jobError(job: Pick<ImportJob, "error" | "folders">): string {
  if (job.error === "IMAP connection failed") {
    return job.folders.length > 0
      ? `The connection to the mail server was lost. ${again}`
      : "We couldn't connect to the mail server. Check its name and port, or try again later.";
  }
  return jobErrors.get(job.error) ?? job.error;
}

/** Why a running job can't be followed, once asking for it has failed. */
export const lostSight = (error: unknown): string =>
  error instanceof ApiError && error.status === 404
    ? `We couldn't check this import. If receiving mail was turned off, that stopped it. ${again}`
    : "We couldn't check this import. It may still be running.";

/** What a screen reader hears about the import started here. */
export function spokenState(job: ImportJob, lost: string): string {
  switch (job.status) {
    case "running":
      return (
        lost ||
        (job.folders.length > 0 ? "Importing. You can close this page." : "Signing in there.")
      );
    case "failed":
      return `Import stopped. ${jobError(job)}`;
    case "completed":
      return `Import finished. ${plural(job.imported, "message")} imported.`;
    case "cancelled":
      return "Import cancelled.";
  }
}

const folderErrors = new Map([
  ["Unable to read folder", "It couldn't be read."],
  ["Unable to reconnect to read folder", "The connection was lost."],
  ["Mailbox changed. Run the import again.", "It changed on the mail server."],
]);
export const folderError = (error: string): string => folderErrors.get(error) ?? error;

const messageErrors = new Map([
  ["Message exceeds 40 MiB", "larger than 40 MB"],
  ["Source unavailable", "the mail server didn't hand it over"],
  ["Message unavailable", "the mail server didn't hand it over"],
  ["Metadata unavailable", "the mail server didn't describe it"],
  ["Source download failed", "the download failed"],
]);

function grouped<T>(items: ReadonlyArray<T>, keyOf: (item: T) => string): Map<string, Array<T>> {
  const groups = new Map<string, Array<T>>();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
}

/** What failed, by folder and reason. Only the first 100 failures have either. */
export function failureLines(job: Pick<ImportJob, "failures">) {
  const groups = grouped(
    job.failures,
    ({ folder, reason }) => `${folder}: ${messageErrors.get(reason) ?? reason}`,
  );
  return [...groups].map(([text, failures]) => ({ text, count: failures.length }));
}

const skipReasons = new Map([
  [
    "Include drafts to import this folder as received mail in archive.",
    'To import drafts too, choose "Drafts" above and run the import again. They arrive in the archive as received mail.',
  ],
]);

/** The folders left out, by what to do about them. */
export function leftOut(job: Pick<ImportJob, "folders" | "skipped_folders">) {
  const skipped = job.folders.filter((folder) => folder.skip_reason !== undefined);
  const explained = new Set(skipped.map((folder) => folder.name));
  const rest = job.skipped_folders
    .filter((name) => !explained.has(name))
    .map((name) => ({ name, total: null, skip_reason: "" }));
  const groups = grouped([...skipped, ...rest], (folder) => folder.skip_reason ?? "");
  return [...groups].map(([reason, folders]) => ({
    hint: skipReasons.get(reason) ?? reason,
    folders: folders.map(({ name, total }) => ({ name, total })),
  }));
}

/** The port may come with the name, as many providers' help pages write it. */
export function serverOf(
  host: string,
  port: string,
): Pick<ImapImportInput, "host"> & { port: string } {
  const [, name, own] = /^([^:]+):(\d+)$/.exec(host.trim()) ?? [];
  return name && own ? { host: name, port: own } : { host: host.trim(), port };
}
