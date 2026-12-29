import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import type { ProjectThread, Thread } from "@/inbox/types";
import { hasMoreRecipients } from "@/web/inbox/lib/addresses";
import { usePlace } from "@/web/inbox/lib/navigation";
import { keys, ownAddresses, rowKey, useProjects } from "@/web/inbox/lib/queries";
import { useCompose } from "@/web/inbox/state/compose";
import type { ReplyMode } from "@/web/inbox/state/compose";
import { useTriage } from "@/web/inbox/state/triage";
import { useUI } from "@/web/inbox/state/ui";

export const SHORTCUTS: ReadonlyArray<{
  title: string;
  keys: ReadonlyArray<readonly [string, string]>;
}> = [
  {
    title: "Get around",
    keys: [
      ["J", "Next conversation"],
      ["K", "Previous conversation"],
      ["Enter", "Open"],
      ["Esc", "Back to the list"],
      ["/", "Search"],
      ["?", "This list"],
    ],
  },
  {
    title: "Write",
    keys: [
      ["C", "New message"],
      ["R", "Reply"],
      ["A", "Reply all"],
      ["F", "Forward"],
      ["Ctrl Enter", "Send"],
    ],
  },
  {
    title: "Tidy up",
    keys: [
      ["E", "Archive"],
      ["#", "Move to trash"],
      ["!", "Report spam"],
      ["S", "Star"],
      ["U", "Mark as unread"],
      ["Shift U", "Mark as read"],
      ["X", "Select"],
      ["Z", "Undo the last move"],
    ],
  },
];

const isTyping = (): boolean =>
  document.activeElement?.matches("input, textarea, select, [contenteditable=true]") ?? false;

/** A dialog or menu has the keyboard to itself. A toast is a dialog too, but not a modal one. */
const isCovered = (): boolean =>
  document.querySelector(
    "[role=dialog]:not([aria-modal=false]), [role=alertdialog], [role=menu], [role=listbox]",
  ) !== null;

const rowLink = (key: string) =>
  document.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"] a`);

export function focusRow(key: string): void {
  const link = rowLink(key);
  link?.focus({ preventScroll: true });
  link?.closest("[data-row]")?.scrollIntoView({ block: "nearest" });
}

export function useShortcuts(): void {
  const client = useQueryClient();
  const place = usePlace();
  const triage = useTriage();
  const compose = useCompose();
  const { projects } = useProjects(place.list.scope);
  const { rows } = triage;

  const focusedIndex = () => {
    const key = document.activeElement?.closest<HTMLElement>("[data-row]")?.dataset["row"];
    return key ? rows.findIndex((row) => rowKey(row) === key) : -1;
  };

  const openThread = (): ProjectThread | undefined => {
    const { thread } = place;
    if (!thread) {
      return undefined;
    }
    const cached = client.getQueryData<Thread>(
      keys.thread(thread.slug, thread.uuid, place.selection),
    );
    return cached && { ...cached, project: thread.slug };
  };

  /** What a key acts on: the ticked rows, else the open conversation, else the row with the focus. */
  const targets = (): ReadonlyArray<ProjectThread> => {
    if (triage.selected.length > 0) {
      return triage.selected;
    }
    const row = place.thread ? openThread() : rows[focusedIndex()];
    return row && (place.thread || place.list.view !== "drafts") ? [row] : [];
  };

  const step = (by: 1 | -1) => {
    if (place.thread) {
      const next = rows[triage.openIndex + by];
      if (next && triage.openIndex + by >= 0) {
        triage.openRow(next);
      }
      return;
    }
    const at = focusedIndex();
    const next = rows[at < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, at + by))];
    if (next) {
      focusRow(rowKey(next));
    }
  };

  const answer = (mode: ReplyMode) => {
    const slug = place.thread?.slug;
    const thread =
      slug !== undefined &&
      client.getQueryData<Thread>(keys.thread(slug, place.thread?.uuid ?? "", place.selection));
    const message = thread && thread.messages.findLast((item) => item.status !== "draft");
    if (slug !== undefined && message) {
      const own = ownAddresses(projects.find((item) => item.slug === slug)?.mailboxes ?? []);
      compose.answer(
        slug,
        message,
        mode === "reply-all" && !hasMoreRecipients(message, own) ? "reply" : mode,
      );
    }
  };

  /** Takes the keyboard's place in the list along before its row leaves. */
  const focusBeyond = (moving: ReadonlyArray<ProjectThread>) => {
    const gone = new Set(moving.map(rowKey));
    const at = focusedIndex();
    const focused = rows[at];
    if (!focused || !gone.has(rowKey(focused))) {
      return;
    }
    const isStaying = (row: ProjectThread) => !gone.has(rowKey(row));
    const next = rows.slice(at + 1).find(isStaying) ?? rows.slice(0, at).findLast(isStaying);
    if (next) {
      focusRow(rowKey(next));
    }
  };

  const move = (folder: "archive" | "trash" | "spam") => {
    const moving = targets().filter((row) => row.folder !== folder);
    if (moving.length > 0) {
      focusBeyond(moving);
      triage.move(moving, folder);
    }
  };

  const mark = (read: boolean) => {
    const marked = targets();
    if (marked.length > 0) {
      triage.markRead(marked, read);
    }
  };

  const actions = new Map<string, () => void>(
    Object.entries({
      j: () => step(1),
      k: () => step(-1),
      o: () => document.activeElement?.closest("[data-row]")?.querySelector("a")?.click(),
      c: () => compose.startNew(),
      r: () => answer("reply"),
      a: () => answer("reply-all"),
      f: () => answer("forward"),
      e: () => move("archive"),
      "#": () => move("trash"),
      "!": () => move("spam"),
      s: () => {
        const marked = targets();
        if (marked.length > 0) {
          triage.star(marked, !marked.every((row) => row.is_starred));
        }
      },
      u: () => mark(false),
      U: () => mark(true),
      x: () => {
        const row = rows[focusedIndex()];
        if (row && place.list.view !== "drafts") {
          useUI.getState().toggleSelected([row]);
        }
      },
      z: () => useUI.getState().undo?.(),
      "/": () => document.querySelector<HTMLInputElement>("[data-search]")?.focus(),
      "?": () => useUI.getState().setHelp(true),
      Escape: () => {
        if (triage.selected.length > 0) {
          useUI.getState().clearSelected();
        } else if (place.thread && !place.compose) {
          place.closeThread();
        }
      },
    }),
  );

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      isTyping() ||
      isCovered() ||
      useUI.getState().signOut !== "no"
    ) {
      return;
    }
    const action =
      actions.get(event.key) ??
      // Caps lock types capitals; only Shift+U means something else.
      (event.shiftKey ? undefined : actions.get(event.key.toLowerCase()));
    if (action) {
      event.preventDefault();
      action();
    }
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);
}
