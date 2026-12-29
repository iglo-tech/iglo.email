// Moving, starring and marking threads: shown at once, sent to the server, and put back when the
// server refuses. A move can be taken back.
import { useKumoToastManager } from "@cloudflare/kumo";
import { must } from "@/invariant";
import { useQueryClient } from "@tanstack/react-query";
import type { Folder, ProjectThread, SeenMessage, ThreadsPatch } from "@/inbox/types";
import { active } from "@/web/inbox/lib/access";
import type { ScopedRow } from "@/web/inbox/lib/access";
import type { Changed } from "@/web/inbox/lib/api";
import { api, ApiError, errorText, hasStatus, isUnanswered } from "@/web/inbox/lib/api";
import { plural } from "@/web/inbox/lib/format";
import { changeCached, invalidateProject, keys, rowKey } from "@/web/inbox/lib/queries";
import type { Restore, RowChange } from "@/web/inbox/lib/queries";
import { focusShown, isFocusLost } from "@/web/inbox/state/focus";
import { useUI } from "@/web/inbox/state/ui";

const UNDO_MS = 8000;
/** Can come long after the click, and wait behind Undo notices. */
const UNANSWERED_MS = 20_000;
/** The API's limit for one request. */
const BATCH = 200;

function grouped<K extends string, T>(
  rows: ReadonlyArray<T>,
  keyOf: (row: T) => K,
): Map<K, Array<T>> {
  const groups = new Map<K, Array<T>>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) {
      group.push(row);
    } else {
      groups.set(key, [row]);
    }
  }
  return groups;
}

/** What became of one request, with the conversations it was for. */
interface Result {
  readonly rows: ReadonlyArray<ProjectThread>;
  /** How many of them the server says it changed. */
  readonly changed: number;
  readonly error?: unknown;
  readonly previous?: Changed["previous"];
}

/** Waits for every request: one can fail while the others are carried out. */
async function eachBatch(
  rows: ReadonlyArray<ProjectThread>,
  send: (slug: string, uuids: Array<string>, row: ScopedRow) => Promise<Changed>,
): Promise<Array<Result>> {
  const batches: Array<Array<ProjectThread>> = [];
  for (const group of grouped(rows, (row) => row.project).values()) {
    const threads = [...new Map(group.map((row) => [row.uuid, row])).values()];
    for (let index = 0; index < threads.length; index += BATCH) {
      batches.push(threads.slice(index, index + BATCH));
    }
  }
  const answers = await Promise.allSettled(
    batches.map((batch) =>
      send(
        must(batch[0], "thread batch").project,
        batch.map((row) => row.uuid),
        must(batch[0], "thread batch"),
      ),
    ),
  );
  return batches.map((batch, index) => {
    const answer = answers[index];
    if (answer?.status === "fulfilled") {
      return { rows: batch, changed: answer.value.changed, previous: answer.value.previous };
    }
    const error: unknown = answer?.reason;
    return { rows: batch, changed: 0, error };
  });
}

const hasFailed = (result: Result): boolean => "error" in result;
/** The server's own no: it changed nothing. */
const isRefusal = ({ error }: Result): boolean =>
  error instanceof ApiError && error.status >= 400 && error.status < 500;
const rowsOf = (results: ReadonlyArray<Result>): Array<ProjectThread> =>
  results.flatMap((result) => result.rows);

const isDeleted = (row: ProjectThread) => useUI.getState().deleted.get(rowKey(row)) === "yes";

const patchOf = (change: RowChange): Omit<ThreadsPatch, "uuids"> => ({
  folder: change.folder,
  starred: change.is_starred,
  read: change.read,
});

const patch = (
  rows: ReadonlyArray<ProjectThread>,
  change: RowChange,
  messages?: ReadonlyArray<string>,
) =>
  eachBatch(rows, (slug, uuids, row) =>
    api.patchThreads(
      slug,
      { uuids, ...patchOf(change), messages: messages ?? row.exact },
      messages ? undefined : row.selection,
      messages ? undefined : row.version,
    ),
  );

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
  const { setDeleted, setUndo, setReturning } = useUI.getState();

  const settle = async (rows: ReadonlyArray<ProjectThread>) => {
    const slugs = new Set(rows.map((row) => row.project));
    await Promise.all([
      ...[...slugs].map((slug) => invalidateProject(client, slug)),
      client.invalidateQueries({ queryKey: keys.summary }),
    ]);
  };

  const sayFailed = (error: unknown) => {
    if (isUnanswered(error)) {
      // One notice for all of them; another lost answer starts its time again.
      toasts.add({
        id: "unanswered",
        title: "No answer from the server",
        description: "We don't know if this worked. The list is updated once the server answers.",
        variant: "error",
        timeout: UNANSWERED_MS,
      });
      return;
    }
    toasts.add({ title: "That didn't work", description: errorText(error), variant: "error" });
  };

  /**
   * Shows a change, sends it and takes back on the screen what failed. The server's state is read
   * again in any case, and later with each summary that names a new version, so a request that is
   * carried out late shows as well. With `isLossSilent` a missing answer is not mentioned: whoever
   * has taken a move back gets the answer to that instead, and nobody asked for an automatic change.
   */
  const run = async (
    rows: ReadonlyArray<ProjectThread>,
    show: () => Restore,
    send: () => Promise<Array<Result>>,
    isLossSilent = () => false,
  ): Promise<Array<Result>> => {
    await Promise.all([
      client.cancelQueries({ queryKey: ["threads"] }),
      client.cancelQueries({ queryKey: keys.summary }),
    ]);
    const restore = show();
    const results = await send();
    const failed = results.filter(hasFailed);
    if (failed.length > 0) {
      restore(
        rowsOf(failed).filter((row) => !isDeleted(row)),
        "refused",
      );
      const lost = failed.find((result) => isUnanswered(result.error));
      const refused = failed.find((result) => !isUnanswered(result.error));
      if (lost && !isLossSilent()) {
        sayFailed(lost.error);
      }
      if (refused) {
        sayFailed(refused.error);
      }
    }
    void settle(rows);
    return results;
  };

  const apply = (
    rows: ReadonlyArray<ProjectThread>,
    change: RowChange,
    isLossSilent?: () => boolean,
  ) =>
    run(
      rows,
      () => changeCached(client, rows, change),
      () => patch(rows, change),
      isLossSilent,
    );

  /** The rows that the server has in `folder` now. */
  const stillIn = async (folder: Folder, rows: ReadonlyArray<ProjectThread>) => {
    const looks = await Promise.allSettled(rows.map((row) => api.thread(row.project, row.uuid)));
    const failed = looks.find((look) => look.status === "rejected" && !hasStatus(look.reason, 404));
    if (failed?.status === "rejected") {
      sayFailed(failed.reason);
    }
    void settle(rows);
    return rows.filter((_, index) => {
      const look = looks[index];
      return look?.status === "fulfilled" && look.value.folder === folder;
    });
  };

  const move = async (rows: ReadonlyArray<ProjectThread>, folder: Folder) => {
    const moving = rows.filter((row) => row.folder !== folder);
    if (moving.length === 0) {
      return;
    }
    let restore: Restore | undefined;
    let isTakenBack = false;
    let isAnswered = false;
    const pending = run(
      moving,
      () => {
        const shown = changeCached(client, moving, { folder });
        restore = shown;
        return shown;
      },
      () => patch(moving, { folder }),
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
      const isLate = !isAnswered;
      isTakenBack = true;
      withdraw();
      // The undo waits for the move, or the server could carry them out the other way round.
      const results = await pending;
      if (active()) {
        for (const result of results) {
          for (const [previous, entries] of grouped(result.previous ?? [], (item) => item.folder)) {
            const threads = new Set(entries.map((item) => item.thread_uuid));
            const group = result.rows.filter((row) => threads.has(row.uuid));
            await run(
              group,
              () => () => undefined,
              () =>
                patch(
                  group,
                  { folder: previous },
                  entries.map((item) => item.uuid),
                ),
            );
          }
        }
        return;
      }
      const moved = rowsOf(results.filter((result) => !isRefusal(result)));
      const left = moved.filter((row) => !isDeleted(row));
      if (left.length === 0 && moved.length > 0) {
        toasts.add({ title: "Already deleted" });
      }
      // By now somebody may have moved a conversation on, which counts more than this undo.
      const { deleted } = useUI.getState();
      const isUnclear = (row: ProjectThread) => isLate || deleted.has(rowKey(row));
      const back = [
        ...left.filter((row) => !isUnclear(row)),
        ...(await stillIn(folder, left.filter(isUnclear))),
      ];
      for (const [previous, group] of grouped(back, (row) => row.folder)) {
        await run(
          group,
          () => {
            restore?.(
              group.filter((row) => !isDeleted(row)),
              "undone",
            );
            // The server counts the unread again right after this.
            return (failed) => changeCached(client, failed, { folder }, false);
          },
          () => patch(group, { folder: previous }),
        );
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
    const results = await pending;
    isAnswered = true;
    if (results.some(hasFailed)) {
      withdraw();
    }
  };

  return {
    move,
    star: (rows: ReadonlyArray<ProjectThread>, on: boolean) => apply(rows, { is_starred: on }),
    markRead: (rows: ReadonlyArray<ProjectThread>, read: boolean) => apply(rows, { read }),
    /** The app's own read mark, for a conversation that was opened. */
    markOpened: (row: ProjectThread, seen: ReadonlyArray<SeenMessage>) =>
      run(
        [row],
        () => changeCached(client, [row], { read: true }),
        () =>
          eachBatch([row], (slug, uuids, target) =>
            api.patchThreads(
              slug,
              { uuids, read: true, seen, messages: target.exact },
              target.selection,
              target.version,
            ),
          ),
        () => true,
      ),
    deleteForever: async (rows: ReadonlyArray<ProjectThread>) => {
      const results = await run(
        rows,
        () => changeCached(client, rows, "remove"),
        async () => {
          setDeleted(rows, "yes");
          const answers = await eachBatch(rows, (slug, uuids, target) =>
            api.deleteThreads(slug, uuids, target.selection, target.version, target.exact),
          );
          for (const answer of answers.filter(hasFailed)) {
            setDeleted(answer.rows, isRefusal(answer) ? "no" : "unsure");
          }
          return answers;
        },
      );
      if (!results.some(hasFailed)) {
        const count = results.reduce((sum, { changed }) => sum + changed, 0);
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
