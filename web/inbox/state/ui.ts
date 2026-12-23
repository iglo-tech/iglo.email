// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { create } from "zustand";
import type { ProjectThread } from "@/inbox/types";
import { pushHasEnded, setPushHasEnded } from "@/web/inbox/lib/push";
import { rowKey } from "@/web/inbox/lib/queries";

interface UIState {
  readonly isSidebarOpen: boolean;
  readonly isHelpOpen: boolean;
  readonly isSignedOut: boolean;
  /**
   * `pending` from the click on Sign out, when nothing can be written any more. `done` once the server
   * has ended the session, and the writer was asked about unsaved work before.
   */
  readonly signOut: "no" | "pending" | "done";
  /** The server runs a newer release than this window. */
  readonly hasNewRelease: boolean;
  /** Notifications stopped here without being turned off here, and nobody dismissed that yet. */
  readonly hasPushEnded: boolean;
  /** Threads ticked in the list, by `rowKey`. */
  readonly selected: ReadonlyMap<string, ProjectThread>;
  /** Takes back the last move, for the `z` key. */
  readonly undo: (() => void) | null;
  /** The row, by `rowKey`, that takes the focus once an undo has put it back. */
  readonly returning: string | null;
  setSidebar: (open: boolean) => void;
  setHelp: (open: boolean) => void;
  setSignedOut: (isSignedOut: boolean) => void;
  setSignOut: (signOut: UIState["signOut"]) => void;
  setNewRelease: () => void;
  setPushEnded: (ended: boolean) => void;
  toggleSelected: (rows: ReadonlyArray<ProjectThread>, on?: boolean) => void;
  clearSelected: () => void;
  setUndo: (undo: (() => void) | null) => void;
  setReturning: (key: string | null) => void;
}

export const useUI = create<UIState>((set) => ({
  isSidebarOpen: false,
  isHelpOpen: false,
  isSignedOut: false,
  signOut: "no",
  hasNewRelease: false,
  hasPushEnded: pushHasEnded(),
  selected: new Map(),
  undo: null,
  returning: null,
  setSidebar: (isSidebarOpen) => set({ isSidebarOpen }),
  setHelp: (isHelpOpen) => set({ isHelpOpen }),
  setSignedOut: (isSignedOut) => set({ isSignedOut }),
  setSignOut: (signOut) => set({ signOut }),
  setNewRelease: () => set({ hasNewRelease: true }),
  setPushEnded: (hasPushEnded) => {
    setPushHasEnded(hasPushEnded);
    set({ hasPushEnded });
  },
  toggleSelected: (rows, on) =>
    set(({ selected }) => {
      const next = new Map(selected);
      for (const row of rows) {
        const key = rowKey(row);
        if (on ?? !next.has(key)) {
          next.set(key, row);
        } else {
          next.delete(key);
        }
      }
      return { selected: next };
    }),
  clearSelected: () => set(({ selected }) => (selected.size > 0 ? { selected: new Map() } : {})),
  setUndo: (undo) => set({ undo }),
  setReturning: (returning) => set({ returning }),
}));
