import { create } from "zustand";
import type { InboxSummary, Message, ProjectSummary, ThreadSummary } from "@/inbox/types";
import type { ListRef } from "@/web/inbox/lib/navigation";

export interface ProjectLabel {
  readonly slug: string;
  readonly id: string;
}

export type Summary = Omit<InboxSummary, "projects"> & {
  revision?: string;
  version?: string;
  projects: ReadonlyArray<ProjectSummary & { revision?: string }>;
};
export type ScopedMessage = Message & {
  project?: ProjectLabel | null;
  served_addresses?: ReadonlyArray<string>;
};
export type ScopedRow = ThreadSummary & {
  projects?: ReadonlyArray<ProjectLabel>;
  has_owner_only?: boolean;
  version?: string;
  selection?: ListRef;
  exact?: ReadonlyArray<string>;
};

// A window never adopts a newer revision. Even callbacks from an unmounted editor retain
// their original authority until the document is replaced.
export const useAccess = create<{
  revisions?: ReadonlyMap<string, string> | null;
  revoked: boolean;
  savedOwnerDraft?: string;
}>(() => ({ revoked: false }));
export const active = () => Boolean(useAccess.getState().revisions);
export const revoke = (savedOwnerDraft?: string) =>
  useAccess.setState({ revoked: true, savedOwnerDraft });

export function checkSummary(summary: Summary) {
  const current = useAccess.getState().revisions;
  const next =
    summary.revision === undefined
      ? null
      : new Map([
          ["", summary.revision],
          ...summary.projects.map((p) => [p.slug, p.revision ?? ""] as const),
        ]);
  if (current === undefined) {
    useAccess.setState({ revisions: next });
  } else if (
    current?.size !== next?.size ||
    (next && [...next].some(([slug, revision]) => current?.get(slug) !== revision))
  ) {
    revoke();
  }
}

export const storagePrefix = (key: string) =>
  active()
    ? `${key}-scoped/${encodeURIComponent(useAccess.getState().revisions?.get("") ?? "")}/`
    : key + "/";
