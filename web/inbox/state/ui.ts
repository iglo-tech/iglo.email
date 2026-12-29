// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { create } from "zustand";
import type { Alias, ProjectThread } from "@/inbox/types";
import { pushHasEnded, setPushHasEnded } from "@/web/inbox/lib/push";
import { rowKey } from "@/web/inbox/lib/queries";

/** Only in this window. A lost session unmounts the form along with the rest of the app. */
export interface MailboxEdit {
  readonly target: string;
  readonly slug: string;
  readonly address: string;
  readonly name: string;
  readonly aliases: ReadonlyArray<Alias>;
  readonly isDefault: boolean;
  readonly catchAll: boolean;
  readonly signature: string;
}

interface UIState {
  readonly isSidebarOpen: boolean;
  readonly isHelpOpen: boolean;
  readonly isSignedOut: boolean;
  readonly mailboxEdit: MailboxEdit | null;
  /**
   * `pending` from the click on Sign out, when nothing can be written any more. `done` once the server
   * has ended the session, and the writer was asked about unsaved work before.
   */
  readonly signOut: "no" | "pending" | "done";
  /** The server runs a newer release than this window. */
  readonly hasNewRelease: boolean;
  /** Notifications stopped here without being turned off here, and nobody dismissed that yet. */
  readonly hasPushEnded: boolean;
  /** Threads ticked in the list, by `rowKey`. Some may have left it: act on `useTriage().selected`. */
  readonly ticked: ReadonlySet<string>;
  /**
   * Threads deleted for good here, by `rowKey`, which nothing may show again. "unsure": the server
   * didn't answer, so it has to be asked first.
   */
  readonly deleted: ReadonlyMap<string, "yes" | "unsure">;
  /** Takes back the last move, for the `z` key. */
  readonly undo: (() => void) | null;
  /** The row, by `rowKey`, that takes the focus once an undo has put it back. */
  readonly returning: string | null;
  setSidebar: (open: boolean) => void;
  setHelp: (open: boolean) => void;
  setSignedOut: (isSignedOut: boolean) => void;
  setMailboxEdit: (edit: MailboxEdit | null) => void;
  setSignOut: (signOut: UIState["signOut"]) => void;
  setNewRelease: () => void;
  setPushEnded: (ended: boolean) => void;
  toggleSelected: (rows: ReadonlyArray<ProjectThread>, on?: boolean) => void;
  clearSelected: () => void;
  setDeleted: (rows: ReadonlyArray<ProjectThread>, deleted: "yes" | "unsure" | "no") => void;
  setUndo: (undo: (() => void) | null) => void;
  setReturning: (key: string | null) => void;
}

export const useUI = create<UIState>((set) => ({
  isSidebarOpen: false,
  isHelpOpen: false,
  isSignedOut: false,
  mailboxEdit: null,
  signOut: "no",
  hasNewRelease: false,
  hasPushEnded: pushHasEnded(),
  ticked: new Set(),
  deleted: new Map(),
  undo: null,
  returning: null,
  setSidebar: (isSidebarOpen) => set({ isSidebarOpen }),
  setHelp: (isHelpOpen) => set({ isHelpOpen }),
  setSignedOut: (isSignedOut) => set({ isSignedOut }),
  setMailboxEdit: (mailboxEdit) => set({ mailboxEdit }),
  setSignOut: (signOut) => set({ signOut }),
  setNewRelease: () => set({ hasNewRelease: true }),
  setPushEnded: (hasPushEnded) => {
    setPushHasEnded(hasPushEnded);
    set({ hasPushEnded });
  },
  toggleSelected: (rows, on) =>
    set(({ ticked }) => {
      const next = new Set(ticked);
      for (const row of rows) {
        const key = rowKey(row);
        if (on ?? !next.has(key)) {
          next.add(key);
        } else {
          next.delete(key);
        }
      }
      return { ticked: next };
    }),
  clearSelected: () => set(({ ticked }) => (ticked.size > 0 ? { ticked: new Set() } : {})),
  setDeleted: (rows, state) =>
    set(({ deleted }) => {
      const next = new Map(deleted);
      for (const row of rows) {
        if (state === "no") {
          next.delete(rowKey(row));
        } else {
          next.set(rowKey(row), state);
        }
      }
      return { deleted: next };
    }),
  setUndo: (undo) => set({ undo }),
  setReturning: (returning) => set({ returning }),
}));
