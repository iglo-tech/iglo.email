// Moving, starring and marking threads: shown at once, sent to the server, and put back when the
// server refuses. A move can be taken back.
import { useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import type { Folder, ProjectThread, ThreadsChanged, ThreadsPatch } from "@/inbox/types";
import { api, errorText, isOffline } from "@/web/inbox/lib/api";
import { plural } from "@/web/inbox/lib/format";
import { changeCached, invalidateProject, keys, rowKey } from "@/web/inbox/lib/queries";
import type { RowChange } from "@/web/inbox/lib/queries";
import { focusShown, isFocusLost } from "@/web/inbox/state/focus";
import { useUI } from "@/web/inbox/state/ui";

const UNDO_MS = 8000;
/** The API's limit for one request. */
const BATCH = 200;

function grouped<K extends string>(
  rows: ReadonlyArray<ProjectThread>,
  keyOf: (row: ProjectThread) => K,
): Map<K, Array<ProjectThread>> {
  const groups = new Map<K, Array<ProjectThread>>();
  for (const row of rows) {
    const key = keyOf(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return groups;
}

/** Answers how many conversations the server changed. */
async function eachBatch(
  rows: ReadonlyArray<ProjectThread>,
  send: (slug: string, uuids: Array<string>) => Promise<ThreadsChanged>,
): Promise<number> {
  const calls: Array<Promise<ThreadsChanged>> = [];
  for (const [slug, group] of grouped(rows, (row) => row.project)) {
    const uuids = [...new Set(group.map((row) => row.uuid))];
    for (let index = 0; index < uuids.length; index += BATCH) {
      calls.push(send(slug, uuids.slice(index, index + BATCH)));
    }
  }
  return (await Promise.all(calls)).reduce((sum, { changed }) => sum + changed, 0);
}

const patchOf = (change: RowChange): Omit<ThreadsPatch, "uuids"> => ({
  folder: change.folder,
  starred: change.is_starred,
  read: change.read,
});

const MAX_NAME = 80;

/** "Archived: New website", so several notices in a row can be told apart. */
function movedText(folder: Folder, rows: ReadonlyArray<ProjectThread>): string {
  const [first, ...others] = rows;
  const subject = first?.subject || "(no subject)";
  const what =
    others.length > 0
      ? plural(rows.length, "conversation")
      : subject.length > MAX_NAME
        ? `${subject.slice(0, MAX_NAME).trimEnd()}…`
        : subject;
  const verbs: Record<Folder, string> = {
    archive: "Archived",
    trash: "Moved to trash",
    spam: "Reported as spam",
    inbox: "Moved to inbox",
  };
  return `${verbs[folder]}: ${what}`;
}

export function useThreadActions() {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const { setUndo, setReturning } = useUI.getState();

  const settle = async (rows: ReadonlyArray<ProjectThread>) => {
    const slugs = new Set(rows.map((row) => row.project));
    await Promise.all([
      ...[...slugs].map((slug) => invalidateProject(client, slug)),
      client.invalidateQueries({ queryKey: keys.summary }),
    ]);
  };

  /** Resolves to whether the server took the change. `onShown` gets what puts the lists back. */
  const run = async (
    rows: ReadonlyArray<ProjectThread>,
    change: RowChange | "remove",
    send: () => Promise<number>,
    onShown?: (restore: () => void) => void,
  ): Promise<boolean> => {
    await Promise.all([
      client.cancelQueries({ queryKey: ["threads"] }),
      client.cancelQueries({ queryKey: keys.summary }),
    ]);
    const restore = changeCached(client, rows, change);
    onShown?.(restore);
    try {
      await send();
    } catch (error) {
      restore();
      toasts.add({
        title: isOffline(error) ? "You're offline" : "That didn't work",
        description: isOffline(error) ? "Nothing was changed." : errorText(error),
        variant: "error",
      });
      return false;
    } finally {
      void settle(rows);
    }
    return true;
  };

  const apply = (
    rows: ReadonlyArray<ProjectThread>,
    change: RowChange,
    onShown?: (restore: () => void) => void,
  ) =>
    run(
      rows,
      change,
      () => eachBatch(rows, (slug, uuids) => api.patchThreads(slug, { uuids, ...patchOf(change) })),
      onShown,
    );

  const move = async (rows: ReadonlyArray<ProjectThread>, folder: Folder) => {
    const moving = rows.filter((row) => row.folder !== folder);
    if (moving.length === 0) {
      return;
    }
    let restore: (() => void) | undefined;
    const pending = apply(moving, { folder }, (shown) => {
      restore = shown;
    });
    let toast = "";
    const undo = async () => {
      toasts.close(toast);
      setUndo(null);
      // The undo waits for the move, or the server could carry them out the other way round.
      if (await pending) {
        restore?.();
        for (const [previous, group] of grouped(moving, (row) => row.folder)) {
          await apply(
            group.map((row) => ({ ...row, folder })),
            { folder: previous },
          );
        }
      }
    };
    // The button goes away with its notice.
    const undoFromButton = async () => {
      const [first] = moving;
      setReturning(first ? rowKey(first) : null);
      await undo();
      setReturning(null);
      // On a phone the open conversation covers the list, and another list may not have the row.
      if (isFocusLost()) {
        focusShown("[data-thread-title], [data-list-title]");
      }
    };
    toast = String(
      toasts.add({
        title: movedText(folder, moving),
        timeout: UNDO_MS,
        actions: [{ children: "Undo", size: "sm", onClick: () => void undoFromButton() }],
      }),
    );
    setUndo(() => void undo());
    if (!(await pending)) {
      toasts.close(toast);
      setUndo(null);
    }
  };

  return {
    move,
    star: (rows: ReadonlyArray<ProjectThread>, on: boolean) => apply(rows, { is_starred: on }),
    markRead: (rows: ReadonlyArray<ProjectThread>, read: boolean) => apply(rows, { read }),
    deleteForever: async (rows: ReadonlyArray<ProjectThread>) => {
      let count = 0;
      const done = await run(rows, "remove", async () => {
        count = await eachBatch(rows, (slug, uuids) => api.deleteThreads(slug, uuids));
        return count;
      });
      if (done) {
        toasts.add({
          title:
            count === 0
              ? "Already deleted"
              : count === 1
                ? "Conversation deleted"
                : `${plural(count, "conversation")} deleted`,
        });
      }
    },
  };
}
