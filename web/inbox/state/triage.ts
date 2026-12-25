// What the toolbar buttons, the row buttons and the keys do to conversations, and where the app goes
// after the open one has left the list.
import type { Folder, ProjectThread } from "@/inbox/types";
import { usePlace } from "@/web/inbox/lib/navigation";
import { listKey, rowKey, useSummary, useThreads } from "@/web/inbox/lib/queries";
import { useThreadActions } from "@/web/inbox/state/thread-actions";
import { useUI } from "@/web/inbox/state/ui";
import { useIsPhone } from "@/web/inbox/state/viewport";

/** The rows of the list on screen, or of the one the open conversation came from. */
export function useListRows(): ReadonlyArray<ProjectThread> {
  const { list } = usePlace();
  const summary = useSummary();
  const { data } = useThreads(list, summary.data?.projects);
  return uniqueRows(data?.pages.flatMap((page) => page.rows) ?? [], list.view);
}

/** New mail moves rows down between two pages, so the second can repeat the end of the first. */
export function uniqueRows(
  rows: ReadonlyArray<ProjectThread>,
  view: string,
): ReadonlyArray<ProjectThread> {
  return [...new Map(rows.map((row) => [listKey(row, view), row])).values()];
}

export function useTriage() {
  const place = usePlace();
  const rows = useListRows();
  const actions = useThreadActions();
  const { ticked, clearSelected } = useUI();
  const isPhone = useIsPhone();
  // Only what is on screen now: a refresh or an undo can take a ticked row away.
  const selected = [
    ...new Map(
      rows.flatMap((row) => (ticked.has(rowKey(row)) ? [[rowKey(row), row] as const] : [])),
    ).values(),
  ];
  const open = place.thread;
  const openIndex = open
    ? rows.findIndex((row) => row.project === open.slug && row.uuid === open.uuid)
    : -1;

  const openRow = (row: ProjectThread) =>
    place.openThread({ slug: row.project, uuid: row.uuid }, place.list);

  /** Leaves the open conversation when it is one of `gone`: to the next one, or on a phone the list. */
  const leave = (gone: ReadonlyArray<ProjectThread>) => {
    const keys = new Set(gone.map(rowKey));
    if (!open || !keys.has(`${open.slug}/${open.uuid}`)) {
      return;
    }
    const isStaying = (row: ProjectThread) => !keys.has(rowKey(row));
    const next = isPhone
      ? undefined
      : openIndex < 0
        ? undefined
        : (rows.slice(openIndex + 1).find(isStaying) ??
          rows.slice(0, openIndex).findLast(isStaying));
    if (next) {
      openRow(next);
    } else {
      place.closeThread();
    }
  };

  return {
    rows,
    selected,
    openIndex,
    openRow,
    move: (moving: ReadonlyArray<ProjectThread>, folder: Folder) => {
      leave(moving);
      clearSelected();
      void actions.move(moving, folder);
    },
    markRead: (marked: ReadonlyArray<ProjectThread>, read: boolean) => {
      // An open conversation counts as read, so marking it unread closes it.
      if (!read && open && marked.some((row) => row.uuid === open.uuid)) {
        place.closeThread();
      }
      clearSelected();
      void actions.markRead(marked, read);
    },
    star: (marked: ReadonlyArray<ProjectThread>, on: boolean) => void actions.star(marked, on),
    deleteForever: async (gone: ReadonlyArray<ProjectThread>) => {
      leave(gone);
      clearSelected();
      await actions.deleteForever(gone);
    },
  };
}
