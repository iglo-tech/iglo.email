// How the app names a draft's files on the screen. An id says when its file was added, so that is known
// after a reload and on other devices too.
import type { Attachment } from "@/inbox/types";
import { fileSize } from "@/web/inbox/lib/format";

/** The reason a file isn't attached, which the notices tell from the others. */
export const TOO_BIG = "Too big: attachments can be 25 MB together";

export interface NamedFile {
  readonly id: string;
  readonly name: string;
  readonly size: number;
}

export interface FileLabel {
  /** The size, and the time it was added when another file has the same name and size. */
  readonly detail: string;
  /** The name, with the detail when another file has the same name. */
  readonly title: string;
  /** False when another file looks exactly the same. */
  readonly isUnique: boolean;
}

/** A version 7 uuid, which begins with the time. */
export function newFileId(now = Date.now()): string {
  const time = now.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`;
}

/** Empty for a file that got its id elsewhere, such as a forwarded one. */
function addedAt(id: string): string {
  if (id[14] !== "7") {
    return "";
  }
  const date = new Date(Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16));
  return `, added ${date.toLocaleTimeString(undefined, { timeStyle: "medium" })}`;
}

export const namedFiles = ({
  attachments,
  pending,
}: {
  readonly attachments: ReadonlyArray<Attachment>;
  readonly pending: ReadonlyArray<NamedFile>;
}): ReadonlyArray<NamedFile> => [
  ...pending,
  ...attachments.map(({ uuid, filename, size }) => ({ id: uuid, name: filename, size })),
];

/** What tells each file from the others, by id. */
export function labelFiles(files: ReadonlyArray<NamedFile>): ReadonlyMap<string, FileLabel> {
  const count = (matches: (file: NamedFile) => boolean) => files.filter(matches).length;
  const details = new Map(
    files.map((file) => {
      const size = fileSize(file.size);
      const same = count((other) => other.name === file.name && fileSize(other.size) === size);
      return [file.id, same > 1 ? size + addedAt(file.id) : size] as const;
    }),
  );
  return new Map(
    files.map(({ id, name }) => {
      const detail = details.get(id) ?? "";
      const isNameShared = count((other) => other.name === name) > 1;
      return [
        id,
        {
          detail,
          title: isNameShared ? `${name} (${detail})` : name,
          isUnique: count((other) => other.name === name && details.get(other.id) === detail) === 1,
        },
      ];
    }),
  );
}
