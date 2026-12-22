import type { ImapImportInput } from "@/inbox/types";

type IncludedFolder = NonNullable<ImapImportInput["include"]>[number];
export const imapIncludes = ["junk", "drafts"] as const satisfies ReadonlyArray<IncludedFolder>;

export function validImapInclude(value: unknown): value is IncludedFolder {
  return imapIncludes.some((folder) => folder === value);
}
