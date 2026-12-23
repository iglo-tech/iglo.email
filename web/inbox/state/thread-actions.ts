// Moving, starring and marking threads: shown at once, sent to the server, and put back when the
// server refuses. A move can be taken back.
import { useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import type { Folder, ProjectThread, ThreadsChanged, ThreadsPatch } from "@/inbox/types";
import { api, ApiError, errorText, isUnanswered } from "@/web/inbox/lib/api";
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

/** What became of an action: whether all of it was done, and whether any of it may have been. */
interface Outcome {
  readonly isDone: boolean;
  readonly mayBeDone: boolean;
  /** How many conversations the server says it changed. */
  readonly changed: number;
  readonly error?: unknown;
}

/** Waits for every request: one can fail while the others are carried out. */
async function eachBatch(
  rows: ReadonlyArray<ProjectThread>,
  send: (slug: string, uuids: Array<string>) => Promise<ThreadsChanged>,
): Promise<Outcome> {
  const calls: Array<Promise<ThreadsChanged>> = [];
  for (const [slug, group] of grouped(rows, (row) => row.project)) {
    const uuids = [...new Set(group.map((row) => row.uuid))];
    for (let index = 0; index < uuids.length; index += BATCH) {
      calls.push(send(slug, uuids.slice(index, index + BATCH)));
    }
  }
  let changed = 0;
  const errors: Array<unknown> = [];
  for (const answer of await Promise.allSettled(calls)) {
    if (answer.status === "fulfilled") {
      changed += answer.value.changed;
    } else {
      errors.push(answer.reason);
    }
  }
  return {
    isDone: errors.length === 0,
    mayBeDone: errors.length < calls.length || errors.some((error) => !isRefusal(error)),
    changed,
    // A missing answer leaves more open than a refusal.
    error: errors.find(isUnanswered) ?? errors[0],
  };
}

/** The server's own no: it changed nothing. */
const isRefusal = (error: unknown): boolean =>
  error instanceof ApiError && error.status >= 400 && error.status < 500;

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

  /**
   * Shows the change, sends it and answers what became of it. `onShown` gets what puts the lists back.
   * The server's state is read again in any case, and later with each summary that names a new
   * version, so a request that is carried out late shows as well.
   */
  const run = async (
    rows: ReadonlyArray<ProjectThread>,
    change: RowChange | "remove",
    send: () => Promise<Outcome>,
    onShown?: (restore: () => void) => void,
    isTakenBack = () => false,
  ): Promise<Outcome> => {
    await Promise.all([
      client.cancelQueries({ queryKey: ["threads"] }),
      client.cancelQueries({ queryKey: keys.summary }),
    ]);
    const restore = changeCached(client, rows, change);
    onShown?.(restore);
    const outcome = await send();
    if (!outcome.isDone) {
      restore();
      const isUnknown = isUnanswered(outcome.error);
      // Whoever has taken it back already gets the answer to that instead.
      if (!isUnknown || !isTakenBack()) {
        toasts.add({
          title: isUnknown ? "No answer from the server" : "That didn't work",
          description: isUnknown
            ? "We don't know if this worked. The list is updated once the server answers."
            : errorText(outcome.error),
          variant: "error",
        });
      }
    }
    void settle(rows);
    return outcome;
  };

  const apply = (
    rows: ReadonlyArray<ProjectThread>,
    change: RowChange,
    onShown?: (restore: () => void) => void,
    isTakenBack?: () => boolean,
  ) =>
    run(
      rows,
      change,
      () => eachBatch(rows, (slug, uuids) => api.patchThreads(slug, { uuids, ...patchOf(change) })),
      onShown,
      isTakenBack,
    );

  const move = async (rows: ReadonlyArray<ProjectThread>, folder: Folder) => {
    const moving = rows.filter((row) => row.folder !== folder);
    if (moving.length === 0) {
      return;
    }
    let restore: (() => void) | undefined;
    let isTakenBack = false;
    const pending = apply(
      moving,
      { folder },
      (shown) => {
        restore = shown;
      },
      () => isTakenBack,
    );
    let toast = "";
    // By then the key may belong to a later move.
    const withdraw = () => {
      toasts.close(toast);
      if (useUI.getState().undo === undoByKey) {
        setUndo(null);
      }
    };
    const undo = async () => {
      isTakenBack = true;
      withdraw();
      // The undo waits for the move, or the server could carry them out the other way round.
      const { isDone, mayBeDone } = await pending;
      if (isDone) {
        restore?.();
      }
      // Without a clear refusal the way back is sent too: a folder can be set twice.
      if (mayBeDone) {
        for (const [previous, group] of grouped(moving, (row) => row.folder)) {
          await apply(isDone ? group.map((row) => ({ ...row, folder })) : group, {
            folder: previous,
          });
        }
      }
    };
    const undoByKey = () => void undo();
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
    setUndo(undoByKey);
    if (!(await pending).isDone) {
      withdraw();
    }
  };

  return {
    move,
    star: (rows: ReadonlyArray<ProjectThread>, on: boolean) => apply(rows, { is_starred: on }),
    markRead: (rows: ReadonlyArray<ProjectThread>, read: boolean) => apply(rows, { read }),
    deleteForever: async (rows: ReadonlyArray<ProjectThread>) => {
      const { isDone, changed: count } = await run(rows, "remove", () =>
        eachBatch(rows, (slug, uuids) => api.deleteThreads(slug, uuids)),
      );
      if (isDone) {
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
