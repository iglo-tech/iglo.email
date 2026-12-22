// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { create } from "zustand";
import type { ProjectThread } from "@/inbox/types";
import { rowKey } from "@/web/inbox/lib/queries";

interface UIState {
  readonly isSidebarOpen: boolean;
  readonly isHelpOpen: boolean;
  readonly isSignedOut: boolean;
  /** Threads ticked in the list, by `rowKey`. */
  readonly selected: ReadonlyMap<string, ProjectThread>;
  /** Takes back the last move, for the `z` key. */
  readonly undo: (() => void) | null;
  setSidebar: (open: boolean) => void;
  setHelp: (open: boolean) => void;
  setSignedOut: () => void;
  toggleSelected: (rows: ReadonlyArray<ProjectThread>, on?: boolean) => void;
  clearSelected: () => void;
  setUndo: (undo: (() => void) | null) => void;
}

export const useUI = create<UIState>((set) => ({
  isSidebarOpen: false,
  isHelpOpen: false,
  isSignedOut: false,
  selected: new Map(),
  undo: null,
  setSidebar: (isSidebarOpen) => set({ isSidebarOpen }),
  setHelp: (isHelpOpen) => set({ isHelpOpen }),
  setSignedOut: () => set({ isSignedOut: true }),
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
}));
