// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { Attribution } from "@/web/inbox/components/Attribution";
import { active } from "@/web/inbox/lib/access";
import { Button, Checkbox, cn, Loader } from "@cloudflare/kumo";
import {
  ArchiveIcon,
  ArrowsClockwiseIcon,
  CheckIcon,
  EnvelopeOpenIcon,
  EnvelopeSimpleIcon,
  FileIcon,
  MagnifyingGlassIcon,
  PaperclipIcon,
  PaperPlaneTiltIcon,
  PencilSimpleIcon,
  StarIcon,
  TrashIcon,
  TrayIcon,
  WarningCircleIcon,
  WarningOctagonIcon,
  XIcon,
} from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { Link, Navigate } from "react-router";
import type { ProjectThread } from "@/inbox/types";
import { ConfirmDialog } from "@/web/inbox/components/ConfirmDialog";
import { IconButton } from "@/web/inbox/components/IconButton";
import { Avatar } from "@/web/inbox/components/ThreadMessage";
import { errorText, hasStatus } from "@/web/inbox/lib/api";
import { listDate, plural, rowNames } from "@/web/inbox/lib/format";
import { settingsPath, threadPath, usePlace, VIEWS } from "@/web/inbox/lib/navigation";
import type { ListRef } from "@/web/inbox/lib/navigation";
import {
  keys,
  listKey,
  ownAddresses,
  prefetchThread,
  rowKey,
  useMailboxes,
  useProjects,
  useSummary,
  useThreads,
} from "@/web/inbox/lib/queries";
import type { ProjectMailboxes } from "@/web/inbox/lib/queries";
import { useCompose } from "@/web/inbox/state/compose";
import { localDrafts } from "@/web/inbox/state/draft-copies";
import { isFocusLost } from "@/web/inbox/state/focus";
import { focusRow } from "@/web/inbox/state/shortcuts";
import { uniqueRows, useTriage } from "@/web/inbox/state/triage";
import { useUI } from "@/web/inbox/state/ui";

const problems = {
  failed: "Not sent",
  bounced: "Not delivered",
  unknown: "Maybe not sent",
  refused: "Not sent to everyone",
} as const;

/** The other side of the conversation, for the avatar. */
function face(row: ProjectThread, own: ReadonlySet<string>, view: string) {
  const people =
    view === "sent" || view === "drafts"
      ? row.recipients
      : [...row.participants, ...row.recipients];
  return people.find((person) => !own.has(person.address)) ?? people[0];
}

interface RowProps {
  readonly row: ProjectThread;
  readonly own: ReadonlySet<string>;
  readonly list: ListRef;
  readonly projectName: string | undefined;
  readonly isNarrow: boolean;
  readonly isOpen: boolean;
  readonly isSelected: boolean;
  readonly triage: ReturnType<typeof useTriage>;
}

function ThreadRow({
  row,
  own,
  list,
  projectName,
  isNarrow,
  isOpen,
  isSelected,
  triage,
}: RowProps) {
  const client = useQueryClient();
  const place = usePlace();
  const toggleSelected = useUI((state) => state.toggleSelected);
  const hasSelection = triage.selected.length > 0;
  const ref = { slug: row.project, uuid: row.uuid };
  const isUnread = row.unread_count > 0;
  const isDrafts = list.view === "drafts";
  const names = rowNames(row, own, list.view);
  // A long list would otherwise carry three hidden buttons with tooltips in every row.
  const [isPointedAt, setPointedAt] = useState(false);
  const [hasFocus, setFocus] = useState(false);

  const open = (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    if (isDrafts && row.draft_uuid) {
      place.openCompose({ slug: row.project, uuid: row.draft_uuid });
    } else {
      place.openThread(ref, list);
    }
  };

  return (
    <li
      data-row={rowKey(row)}
      className={cn(
        "thread-row group relative flex items-start gap-3 border-b border-kumo-line px-3 py-2.5 transition-colors md:items-center md:px-4",
        isOpen || isSelected ? "bg-kumo-tint" : "hover:bg-kumo-tint",
        "has-[a:focus-visible]:outline-2 has-[a:focus-visible]:-outline-offset-2 has-[a:focus-visible]:outline-kumo-brand",
      )}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse" && !isDrafts) {
          setPointedAt(true);
          prefetchThread(client, row.project, row.uuid, list);
        }
      }}
      onPointerLeave={() => setPointedAt(false)}
      onFocus={() => setFocus(true)}
      onBlur={(event) => setFocus(event.currentTarget.contains(event.relatedTarget))}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={isSelected}
        aria-label={`Select ${row.subject || "conversation"}`}
        // The larger hit area is outside the circle, so a thumb finds it.
        className="relative z-10 shrink-0 rounded-full before:absolute before:-inset-2 before:content-['']"
        onClick={() => toggleSelected([row])}
      >
        {isSelected ? (
          <span className="grid size-9 place-items-center rounded-full bg-kumo-brand text-white">
            <CheckIcon size={18} weight="bold" aria-hidden />
          </span>
        ) : (
          <>
            <Avatar
              person={face(row, own, list.view)}
              isMe={false}
              className={cn("group-hover:md:invisible", hasSelection && "opacity-60")}
            />
            <span className="invisible absolute inset-0 grid place-items-center group-hover:md:visible">
              <span className="size-4.5 rounded border-2 border-kumo-subtle bg-kumo-base" />
            </span>
          </>
        )}
      </button>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {isUnread && (
            <span
              className="size-2 shrink-0 rounded-full bg-kumo-brand"
              role="img"
              aria-label="Unread"
            />
          )}
          <span
            className={cn(
              "truncate text-sm",
              isUnread ? "font-semibold text-kumo-default" : "text-kumo-strong",
            )}
          >
            {names}
          </span>
          {!isDrafts && row.message_count > 1 && (
            <span className="shrink-0 text-xs text-kumo-subtle tabular-nums">
              {row.message_count}
            </span>
          )}
          {!isDrafts && row.draft_uuid && (
            <span className="shrink-0 text-xs font-medium text-kumo-danger">Draft</span>
          )}
          {row.send_problem && (
            <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-kumo-danger">
              <WarningCircleIcon size={14} weight="fill" aria-hidden />
              {problems[row.send_problem]}
            </span>
          )}
          <span
            className={cn(
              "ml-auto flex shrink-0 items-center gap-1.5 text-xs",
              isUnread ? "font-semibold text-kumo-default" : "text-kumo-subtle",
              "group-hover:md:invisible group-has-[[data-actions]_:focus-visible]:md:invisible",
            )}
          >
            {row.has_attachments && <PaperclipIcon size={14} aria-label="Has files" />}
            <time dateTime={row.last_message_at}>{listDate(row.last_message_at)}</time>
          </span>
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 max-md:pr-9">
          <Link
            to={threadPath(ref)}
            draggable={false}
            aria-current={isOpen || undefined}
            className="min-w-0 flex-1 truncate text-sm text-kumo-subtle no-underline outline-none after:absolute after:inset-0 after:content-['']"
            onClick={open}
          >
            <span className={isUnread ? "font-semibold text-kumo-default" : "text-kumo-default"}>
              {row.subject || "(no subject)"}
            </span>
            {row.snippet && <span> · {row.snippet}</span>}
          </Link>
          {projectName && (
            <span className="max-w-28 shrink-0 truncate rounded bg-kumo-fill px-1.5 py-0.5 text-xs text-kumo-subtle">
              {projectName}
            </span>
          )}
          <Attribution row={row} />
        </div>
      </div>

      {!isDrafts && (
        <button
          type="button"
          aria-label={row.is_starred ? "Remove star" : "Star"}
          aria-pressed={row.is_starred}
          className={cn(
            "absolute right-0 bottom-0 z-10 grid size-11 place-items-center rounded md:static md:size-8",
            row.is_starred
              ? "text-kumo-warning"
              : "text-kumo-subtle hover:text-kumo-warning max-md:opacity-60",
            isNarrow && !row.is_starred && "md:hidden",
          )}
          onClick={() => triage.star([row], !row.is_starred)}
        >
          <StarIcon size={18} weight={row.is_starred ? "fill" : "regular"} aria-hidden />
        </button>
      )}

      {!isDrafts && (isPointedAt || hasFocus) && (
        <div
          data-actions
          className="absolute top-1 right-12 z-10 hidden rounded-md bg-kumo-tint opacity-0 group-hover:opacity-100 has-focus-visible:opacity-100 md:flex"
        >
          {row.folder === "inbox" ? (
            <IconButton
              label="Archive"
              icon={ArchiveIcon}
              onClick={() => triage.move([row], "archive")}
            />
          ) : (
            <IconButton
              label="Move to inbox"
              icon={TrayIcon}
              onClick={() => triage.move([row], "inbox")}
            />
          )}
          {row.folder !== "trash" && (
            <IconButton
              label="Move to trash"
              icon={TrashIcon}
              onClick={() => triage.move([row], "trash")}
            />
          )}
          <IconButton
            label={isUnread ? "Mark as read" : "Mark as unread"}
            icon={isUnread ? EnvelopeOpenIcon : EnvelopeSimpleIcon}
            onClick={() => triage.markRead([row], isUnread)}
          />
        </div>
      )}
    </li>
  );
}

function SelectionBar({
  rows,
  triage,
}: {
  readonly rows: ReadonlyArray<ProjectThread>;
  readonly triage: ReturnType<typeof useTriage>;
}) {
  const { clearSelected, toggleSelected } = useUI();
  const [isAsking, setAsking] = useState(false);
  const chosen = triage.selected;
  const areAll = chosen.length === new Set(rows.map(rowKey)).size;
  const areOut = chosen.every((row) => row.folder === "spam" || row.folder === "trash");
  const isUnread = chosen.some((row) => row.unread_count > 0);
  return (
    <div
      role="toolbar"
      aria-label="Selected conversations"
      className="flex min-w-0 flex-1 items-center"
    >
      <IconButton label="Clear selection" icon={XIcon} shortcut="Esc" onClick={clearSelected} />
      <span className="mr-auto truncate px-1 text-sm font-semibold tabular-nums">
        {chosen.length} <span className="max-lg:sr-only">selected</span>
      </span>
      {!areAll && (
        <Button
          size="sm"
          variant="ghost"
          className="max-md:h-11"
          onClick={() => toggleSelected(rows, true)}
        >
          All
        </Button>
      )}
      {chosen.some((row) => row.folder === "inbox") ? (
        <IconButton
          label="Archive"
          icon={ArchiveIcon}
          onClick={() => triage.move(chosen, "archive")}
        />
      ) : (
        <IconButton
          label="Move to inbox"
          icon={TrayIcon}
          onClick={() => triage.move(chosen, "inbox")}
        />
      )}
      {!areOut && (
        <IconButton
          label="Report spam"
          icon={WarningOctagonIcon}
          onClick={() => triage.move(chosen, "spam")}
        />
      )}
      <IconButton
        label={areOut ? "Delete forever" : "Move to trash"}
        icon={TrashIcon}
        onClick={() => (areOut ? setAsking(true) : triage.move(chosen, "trash"))}
      />
      <IconButton
        label={isUnread ? "Mark as read" : "Mark as unread"}
        icon={isUnread ? EnvelopeOpenIcon : EnvelopeSimpleIcon}
        onClick={() => triage.markRead(chosen, isUnread)}
      />
      <ConfirmDialog
        isOpen={isAsking}
        title={`Delete ${plural(chosen.length, "conversation")} forever?`}
        confirm="Delete forever"
        isDestructive
        onClose={() => setAsking(false)}
        onConfirm={() => triage.deleteForever(chosen)}
      >
        You can't get {chosen.length === 1 ? "it" : "them"} back.
      </ConfirmDialog>
    </div>
  );
}

const emptyTexts: Record<ListRef["view"], [Icon, string, string]> = {
  inbox: [TrayIcon, "You're all caught up", "New mail shows up here by itself."],
  starred: [StarIcon, "No starred conversations", "Star the ones you want to come back to."],
  sent: [PaperPlaneTiltIcon, "Nothing sent yet", "Messages you send show up here."],
  drafts: [FileIcon, "No drafts", "Messages you haven't finished are kept here."],
  archive: [
    ArchiveIcon,
    "The archive is empty",
    "Archive mail you're done with. Search still finds it.",
  ],
  spam: [WarningOctagonIcon, "No spam", "Suspicious mail goes here instead of your inbox."],
  trash: [
    TrashIcon,
    "The trash is empty",
    "Deleted conversations wait here, so you can get them back.",
  ],
  any: [MagnifyingGlassIcon, "Nothing found", "Try fewer or different words."],
};

function EmptyList({ list }: { readonly list: ListRef }) {
  const summary = useSummary();
  const { projects, isPending } = useProjects(list.scope);
  const { startNew } = useCompose();
  const inScope = projects.filter((project) => !list.scope || project.slug === list.scope);
  const [Glyph, title, text] = list.q ? emptyTexts.any : emptyTexts[list.view];
  const hasNoMailbox = !isPending && inScope.every((project) => project.mailboxes.length === 0);
  const isDeaf = summary.data?.receiving === false && list.view === "inbox" && !list.q;
  const elsewhere = list.view === "any" ? " Spam and trash aren't searched." : "";
  return (
    <div className="flex flex-col items-center justify-center px-6 py-20 text-center">
      <Glyph size={44} weight="thin" className="mb-4 text-kumo-subtle" aria-hidden />
      <h2 className="mb-1 text-base font-semibold text-kumo-default">
        {hasNoMailbox ? "No mailbox yet" : isDeaf ? "Mail can't arrive yet" : title}
      </h2>
      <p className="mb-5 max-w-xs text-sm text-kumo-subtle">
        {hasNoMailbox
          ? "Add an address to receive and send mail here."
          : isDeaf
            ? "Receiving isn't set up on this server. You can already send mail."
            : text + elsewhere}
      </p>
      {hasNoMailbox ? (
        <Link
          to={settingsPath()}
          className="inline-flex h-9 items-center rounded-md bg-kumo-brand px-4 text-sm font-medium text-white no-underline max-md:h-11"
        >
          Add a mailbox
        </Link>
      ) : (
        ["sent", "drafts"].includes(list.view) && (
          <Button
            className="max-md:h-11"
            icon={<PencilSimpleIcon size={16} aria-hidden />}
            onClick={() => startNew()}
          >
            Compose
          </Button>
        )
      )}
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="animate-pulse" role="status" aria-label="Loading your mail">
      {["w-3/4", "w-2/3", "w-5/6", "w-1/2", "w-3/4", "w-3/5", "w-4/5", "w-2/3"].map(
        (width, index) => (
          <div
            key={`${width}-${String(index)}`}
            className="flex items-center gap-3 border-b border-kumo-line px-3 py-2.5 md:px-4"
          >
            <div className="size-9 shrink-0 rounded-full bg-kumo-fill" />
            <div className="flex-1 space-y-2.5 py-1">
              <div className="h-3 w-32 rounded bg-kumo-fill" />
              <div className={cn("h-3 rounded bg-kumo-fill", width)} />
            </div>
          </div>
        ),
      )}
    </div>
  );
}

function DeviceDrafts({ list }: { readonly list: ListRef }) {
  const { openCompose } = usePlace();
  const { identity } = list;
  const drafts = localDrafts().filter(
    (draft) =>
      (active()
        ? draft.slug === (list.scope ?? "") && !list.ownerOnly
        : !list.scope || draft.slug === list.scope) &&
      (!list.mailbox || draft.mailbox === list.mailbox) &&
      (!identity ||
        (identity.startsWith("@") ? draft.from.endsWith(identity) : draft.from === identity)),
  );
  return drafts.map((draft) => (
    <button
      key={draft.uuid}
      type="button"
      className="flex w-full items-center gap-3 border-b border-kumo-line bg-kumo-warning-tint px-4 py-3 text-left text-sm"
      onClick={() => openCompose({ slug: draft.slug, uuid: draft.uuid })}
    >
      <WarningCircleIcon size={20} className="shrink-0 text-kumo-warning" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-kumo-default">
          {draft.subject || "(no subject)"}
        </span>
        <span className="block text-kumo-subtle">
          {draft.isNew
            ? "Only on this device so far. Open it to save it."
            : "The last changes are only on this device. Open it to save them."}
        </span>
      </span>
      <time className="shrink-0 text-xs text-kumo-subtle">{listDate(draft.changed_at)}</time>
    </button>
  ));
}

function titleOf(list: ListRef, projects: ReadonlyArray<ProjectMailboxes>): [string, string] {
  const project = projects.find((item) => item.slug === (list.scope ?? ""));
  const mailbox = project?.mailboxes.find((item) => item.uuid === list.mailbox);
  const place =
    list.identity && list.identity === mailbox?.address
      ? `Only ${list.identity}`
      : (list.identity ??
        (mailbox?.address || mailbox?.aliases[0]?.address) ??
        (list.mailbox ? "Selected mailbox" : project?.name) ??
        (list.scope ? "" : "All projects"));
  const context = list.ownerOnly
    ? list.identity || list.mailbox
      ? "Owner only · " + place
      : "Owner only"
    : place;
  if (list.q) {
    return ["Search results", context];
  }
  return [VIEWS.find(({ view }) => view === list.view)?.label ?? "Inbox", context];
}

export function ThreadList({
  list,
  isNarrow,
}: {
  readonly list: ListRef;
  readonly isNarrow: boolean;
}) {
  const client = useQueryClient();
  const summary = useSummary();
  const { projects, isPending: areProjectsPending } = useProjects(list.scope);
  const mailboxes = useMailboxes(list.mailbox ? list.scope : null);
  const unresolved =
    !active() &&
    list.scope &&
    list.mailbox &&
    !mailboxes.data?.some((box) => box.uuid === list.mailbox);
  const threads = useThreads(list, summary.data?.projects);
  const triage = useTriage();
  const { thread, compose, withoutMailbox } = usePlace();
  const { ticked, clearSelected, returning, setReturning } = useUI();
  const rows = uniqueRows(threads.data?.pages.flatMap((page) => page.rows) ?? [], list.view);
  const failed = [...new Set(threads.data?.pages.flatMap((page) => page.failed))];
  const own = ownAddresses(projects.flatMap((project) => project.mailboxes));
  const nameOf = (slug: string) => projects.find((project) => project.slug === slug)?.name ?? slug;
  const [title, place] = titleOf(list, projects);
  const listId = JSON.stringify(list);

  useEffect(() => clearSelected, [listId, clearSelected]);

  const isBack = returning !== null && rows.some((row) => rowKey(row) === returning);
  useEffect(() => {
    if (isBack) {
      if (isFocusLost()) {
        focusRow(returning);
      }
      setReturning(null);
    }
  }, [isBack, returning, setReturning]);

  const scroller = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = threads;
  useEffect(() => {
    if (!end.current || !hasNextPage || isFetchingNextPage || isFetchNextPageError) {
      return undefined;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          void fetchNextPage();
        }
      },
      { root: scroller.current, rootMargin: "600px" },
    );
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  const refresh = () => {
    void client.invalidateQueries({ queryKey: keys.summary });
    if (unresolved) {
      void mailboxes.refetch();
    }
    void threads.refetch();
  };
  // Back can restore a deleted mailbox. A pending or failed lookup cannot rule it out.
  if (unresolved && mailboxes.isSuccess && !mailboxes.isStale && mailboxes.fetchStatus === "idle") {
    return <Navigate replace {...withoutMailbox()} />;
  }
  const loadError =
    threads.error ?? (unresolved ? mailboxes.error : null) ?? (list.scope ? null : summary.error);
  const isWaiting =
    threads.isPending && !loadError && (threads.fetchStatus !== "idle" || summary.isPending);
  const isOnlyProblem = rows.length === 0 && loadError;
  const isUnknownProject =
    isOnlyProblem &&
    hasStatus(loadError, 404) &&
    summary.data?.projects.every((project) => project.slug !== list.scope);
  const count =
    list.ownerOnly || list.identity
      ? 0
      : !list.scope
        ? summary.data?.unread
        : summary.data?.projects
            .filter((project) => !list.scope || project.slug === list.scope)
            .reduce((sum, project) => sum + project.unread, 0);

  return (
    <section aria-label={title} className="flex h-full min-h-0 flex-col bg-kumo-base">
      <div className="flex h-13 shrink-0 items-center gap-1 border-b border-kumo-line px-2 md:px-3">
        {triage.selected.length > 0 ? (
          <SelectionBar rows={rows} triage={triage} />
        ) : (
          <>
            <Checkbox
              aria-label="Select all"
              className="mx-2 max-md:hidden"
              checked={false}
              disabled={rows.length === 0}
              onCheckedChange={() => useUI.getState().toggleSelected(rows, true)}
            />
            <div className="min-w-0 flex-1 max-md:px-2">
              <h1
                data-list-title
                tabIndex={-1}
                className="flex min-w-0 items-baseline gap-2 text-base font-semibold text-kumo-default outline-none"
              >
                <span className="shrink-0">{title}</span>
                <span title={place} className="truncate text-sm font-normal text-kumo-subtle">
                  {place}
                </span>
              </h1>
            </div>
            {list.view === "inbox" && !list.mailbox && !list.q && Boolean(count) && (
              <span className="shrink-0 text-sm text-kumo-subtle max-sm:sr-only">
                {count} unread
              </span>
            )}
            <IconButton
              label="Refresh"
              icon={ArrowsClockwiseIcon}
              iconClassName={threads.isRefetching ? "animate-spin" : ""}
              onClick={refresh}
            />
          </>
        )}
      </div>
      <div
        ref={scroller}
        data-list
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain max-md:pb-24"
      >
        {list.view === "drafts" && !list.q && <DeviceDrafts list={list} />}
        {failed.length > 0 && (
          <p
            role="alert"
            className="border-b border-kumo-line bg-kumo-warning-tint px-4 py-3 text-sm"
          >
            Mail from {failed.map(nameOf).join(" and ")} didn't load.{" "}
            <button type="button" className="font-medium underline" onClick={refresh}>
              Try again
            </button>
          </p>
        )}
        {rows.length > 0 && threads.isRefetchError && (
          <p
            role="alert"
            className="border-b border-kumo-line bg-kumo-warning-tint px-4 py-2 text-sm"
          >
            This list may be out of date.{" "}
            <button type="button" className="font-medium underline" onClick={refresh}>
              Try again
            </button>
          </p>
        )}
        {rows.length > 0 ? (
          <ul aria-label="Conversations">
            {rows.map((row) => (
              <ThreadRow
                key={listKey(row, list.view)}
                row={row}
                own={own}
                list={list}
                projectName={
                  !active() && !list.scope && projects.length > 1 ? nameOf(row.project) : undefined
                }
                isNarrow={isNarrow}
                isOpen={
                  list.view === "drafts"
                    ? compose?.uuid === row.draft_uuid
                    : thread?.uuid === row.uuid && thread.slug === row.project
                }
                isSelected={ticked.has(rowKey(row))}
                triage={triage}
              />
            ))}
          </ul>
        ) : isUnknownProject ? (
          <div role="alert" className="flex flex-col items-center gap-2 px-6 py-20 text-center">
            <p className="font-semibold text-kumo-default">There is no such project</p>
            <p className="max-w-xs text-sm text-kumo-subtle">
              It was removed, or the address is wrong.
            </p>
            <Link
              to="/"
              className="mt-2 inline-flex h-9 items-center rounded-md bg-kumo-brand px-4 text-sm font-medium text-white no-underline max-md:h-11"
            >
              Show all projects
            </Link>
          </div>
        ) : isOnlyProblem ? (
          <div role="alert" className="flex flex-col items-center gap-2 px-6 py-20 text-center">
            <p className="font-semibold text-kumo-default">Your mail didn't load</p>
            <p className="max-w-xs text-sm text-kumo-subtle">{errorText(loadError)}</p>
            <Button className="mt-2 max-md:h-11" onClick={refresh}>
              Try again
            </Button>
          </div>
        ) : isWaiting || unresolved || (areProjectsPending && !summary.isError) ? (
          <ListSkeleton />
        ) : (
          <EmptyList list={list} />
        )}
        <div ref={end} className="grid min-h-1 place-items-center">
          {isFetchingNextPage && (
            <div className="p-4">
              <Loader aria-label="Loading older mail" />
            </div>
          )}
          {isFetchNextPageError && (
            <div className="p-4 text-center text-sm text-kumo-subtle">
              Older mail didn't load.{" "}
              <button
                type="button"
                className="font-medium underline max-md:min-h-11"
                onClick={() => void fetchNextPage()}
              >
                Try again
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
