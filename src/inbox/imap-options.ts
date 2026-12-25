import { isIP } from "node:net";
import type { ImapImportInput } from "@/inbox/types";

type IncludedFolder = NonNullable<ImapImportInput["include"]>[number];
export const imapIncludes = ["drafts"] as const satisfies ReadonlyArray<IncludedFolder>;

export function validImapInclude(value: unknown): value is IncludedFolder {
  return imapIncludes.some((folder) => folder === value);
}

export function hostHasPort(host: string) {
  return host.includes(":") && isIP(host) !== 6;
}
