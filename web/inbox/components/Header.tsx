// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { cn } from "@cloudflare/kumo";
import { ListIcon, MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { AppTabs } from "@/web/inbox/components/AppTabs";
import { IconButton } from "@/web/inbox/components/IconButton";
import { usePlace } from "@/web/inbox/lib/navigation";
import type { ListRef } from "@/web/inbox/lib/navigation";
import { useProjects } from "@/web/inbox/lib/queries";
import { useUI } from "@/web/inbox/state/ui";

const hints: ReadonlyArray<{ label: string; text: string }> = [
  { label: "From", text: "from:" },
  { label: "To", text: "to:" },
  { label: "Subject", text: "subject:" },
  { label: "Has a file", text: "has:attachment" },
  { label: "Unread", text: "is:unread" },
  { label: "Before a date", text: "before:" },
  { label: "After a date", text: "after:" },
];

/** Searches where the list is: a project, a mailbox, spam or trash; else every folder of them. */
function searchIn(list: ListRef, q: string): ListRef {
  const view = list.view === "spam" || list.view === "trash" ? list.view : "any";
  return { ...list, view, q };
}

function SearchField({ list }: { readonly list: ListRef }) {
  const { openList } = usePlace();
  const { projects } = useProjects(list.scope);
  const [text, setText] = useState(list.q ?? "");
  const [isOpen, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const project = projects.find((item) => item.slug === (list.scope ?? ""));
  const mailbox = project?.mailboxes.find((item) => item.uuid === list.mailbox);
  const place = list.ownerOnly
    ? "owner-only mail"
    : list.view === "spam" || list.view === "trash"
      ? list.view
      : (list.identity ??
        (mailbox?.address || mailbox?.aliases[0]?.address) ??
        (list.mailbox ? "selected mailbox" : project?.name) ??
        "all mail");

  const search = () => {
    const q = text.trim();
    if (q) {
      setOpen(false);
      input.current?.blur();
      openList(searchIn(list, q));
    } else {
      clear();
    }
  };
  const clear = () => {
    setText("");
    if (list.q) {
      const { q: _, ...rest } = list;
      openList({ ...rest, view: list.view === "any" ? "inbox" : list.view });
    }
  };
  const add = (hint: string) => {
    const start = text && !text.endsWith(" ") ? `${text} ` : text;
    setText(start + hint + (hint.endsWith(":") ? "" : " "));
    input.current?.focus();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      if (text) {
        clear();
      } else {
        input.current?.blur();
      }
    }
  };

  return (
    <search
      className="relative min-w-0 flex-1 md:max-w-xl"
      onFocus={() => setOpen(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setOpen(false);
        }
      }}
    >
      <form
        className="flex h-9 items-center rounded-md border border-kumo-line bg-kumo-base pl-3 focus-within:border-kumo-brand max-md:h-11"
        onSubmit={(event) => {
          event.preventDefault();
          search();
        }}
      >
        <MagnifyingGlassIcon size={18} className="shrink-0 text-kumo-subtle" aria-hidden />
        <input
          ref={input}
          type="text"
          data-search
          enterKeyHint="search"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-label={`Search ${place}`}
          placeholder={`Search ${place}`}
          className="h-full min-w-0 flex-1 bg-transparent px-2.5 text-sm text-kumo-default outline-none placeholder:text-kumo-placeholder"
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {text && (
          <button
            type="button"
            aria-label="Clear search"
            className="grid h-full w-9 shrink-0 place-items-center text-kumo-subtle hover:text-kumo-default max-md:w-11"
            onClick={clear}
          >
            <XIcon size={16} aria-hidden />
          </button>
        )}
      </form>
      {isOpen && (
        <div
          className={cn(
            "absolute inset-x-0 top-full z-30 mt-1 rounded-md border border-kumo-line bg-kumo-base p-3 shadow-lg",
          )}
        >
          <p className="mb-2 text-xs text-kumo-subtle">Narrow it down</p>
          <div className="flex flex-wrap gap-1.5">
            {hints.map((hint) => (
              <button
                key={hint.text}
                type="button"
                className="h-8 rounded-full border border-kumo-line px-3 text-sm text-kumo-default hover:bg-kumo-tint max-md:h-11"
                // Keeps the field focused, so a phone's keyboard stays up.
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => add(hint.text)}
              >
                {hint.label}
              </button>
            ))}
          </div>
          <p className="mt-2.5 text-xs text-kumo-subtle">
            For example{" "}
            <span className="text-kumo-default">from:nora invoice after:2026-01-01</span>
          </p>
        </div>
      )}
    </search>
  );
}

export function Header() {
  const setSidebar = useUI((state) => state.setSidebar);
  const { list } = usePlace();
  return (
    <header className="safe-top shrink-0 border-b border-kumo-line bg-kumo-base">
      <div className="flex items-center gap-1 py-1.5 pr-3 pl-1 md:gap-4 md:pl-3 md:py-2.5">
        <div className="max-md:hidden">
          <AppTabs />
        </div>
        <IconButton
          label="Menu"
          icon={ListIcon}
          className="md:hidden"
          onClick={() => setSidebar(true)}
        />
        <SearchField key={JSON.stringify(list)} list={list} />
      </div>
    </header>
  );
}
