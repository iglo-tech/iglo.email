// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { Button, cn, Dialog, Loader, useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArchiveIcon,
  ArrowBendDoubleUpLeftIcon,
  ArrowBendUpLeftIcon,
  ArrowBendUpRightIcon,
  ArrowLeftIcon,
  BellSlashIcon,
  EnvelopeSimpleIcon,
  GlobeIcon,
  ProhibitIcon,
  ShieldCheckIcon,
  StarIcon,
  TrashIcon,
  TrayIcon,
  WarningOctagonIcon,
} from "@phosphor-icons/react";
import { Suspense, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { Folder, Message, ProjectThread, SeenMessage, Thread } from "@/inbox/types";
import { ConfirmDialog } from "@/web/inbox/components/ConfirmDialog";
import { ErrorBoundary } from "@/web/inbox/components/ErrorBoundary";
import { part } from "@/web/inbox/lib/part";
import { IconButton } from "@/web/inbox/components/IconButton";
import { problemOf, ThreadMessage } from "@/web/inbox/components/ThreadMessage";
import { hasMoreRecipients } from "@/web/inbox/lib/addresses";
import { api, errorText, hasStatus, isOffline } from "@/web/inbox/lib/api";
import { plural } from "@/web/inbox/lib/format";
import type { ItemRef } from "@/web/inbox/lib/navigation";
import { usePlace } from "@/web/inbox/lib/navigation";
import {
  invalidateProject,
  keys,
  ownAddresses,
  useMailboxes,
  useSenderTrust,
  useThread,
} from "@/web/inbox/lib/queries";
import { useCompose } from "@/web/inbox/state/compose";
import { useThreadActions } from "@/web/inbox/state/thread-actions";
import { useTriage } from "@/web/inbox/state/triage";
import { useIsPhone } from "@/web/inbox/state/viewport";

export const Composer = part(
  async () => (await import("@/web/inbox/components/Composer")).Composer,
);

/** Collapsed messages shown at each end before the rest is folded into one line. */
const FOLD_FROM = 5;

const folderNames: Partial<Record<Folder, string>> = {
  archive: "Archive",
  spam: "Spam",
  trash: "Trash",
};

export const newestMessage = (messages: ReadonlyArray<Message>): Message | undefined =>
  messages.findLast((message) => message.status !== "draft");

function Toolbar({
  row,
  sender,
  senderName,
  sourceUuid,
}: {
  readonly row: ProjectThread;
  /** The newest inbound sender's address, when the thread has one. */
  readonly sender?: string;
  readonly senderName?: string;
  readonly sourceUuid?: string;
}) {
  const { closeThread, selection } = usePlace();
  const triage = useTriage();
  const [isAsking, setAsking] = useState(false);
  const [isBlocking, setBlocking] = useState(false);
  const [ruleAction, setRuleAction] = useState<"block" | "mute">("block");
  const [blockKind, setBlockKind] = useState<"address" | "domain">("address");
  const [blockScope, setBlockScope] = useState<"instance" | "project" | "mailbox">("instance");
  const [blockError, setBlockError] = useState("");
  const [blockBusy, setBlockBusy] = useState(false);
  const toasts = useKumoToastManager();
  const client = useQueryClient();
  // Retroaction (#398) is offered only for a block, Spam preselected as the issue's default;
  // a mute always leaves existing conversations alone.
  const [blockRetroactive, setBlockRetroactive] = useState<"spam" | "trash" | "delete" | "none">(
    "spam",
  );
  const submitBlock = async () => {
    if (!sender) {
      return;
    }
    setBlockBusy(true);
    setBlockError("");
    try {
      const input = {
        kind: blockKind,
        action: ruleAction,
        value:
          blockKind === "domain" ? (sender.slice(sender.lastIndexOf("@") + 1) ?? sender) : sender,
        scope_kind: blockScope,
        scope_id:
          blockScope === "project"
            ? row.project
            : blockScope === "mailbox"
              ? row.mailbox_uuid
              : undefined,
        source_message: sourceUuid,
      };
      if (ruleAction === "block" && blockRetroactive !== "none") {
        Object.assign(input, { retroactive: blockRetroactive });
      }
      const created = await api.createSenderBlock(input);
      const result = created.retroactive_result;
      if (result) {
        const acted =
          blockRetroactive === "delete"
            ? `${plural(result.deleted, "conversation")} deleted forever`
            : `${plural(result.moved, "conversation")} moved to ${blockRetroactive === "spam" ? "Spam" : "Trash"}`;
        toasts.add({
          title: "Sender blocked",
          description: result.skipped
            ? `${acted}. ${plural(result.skipped, "conversation")} left in place${blockRetroactive === "delete" ? " because it has a draft" : ""}.`
            : acted,
        });
        void Promise.all([
          invalidateProject(client, row.project),
          client.invalidateQueries({ queryKey: keys.summary }),
        ]);
      }
      setBlocking(false);
    } catch (error) {
      setBlockError(errorText(error));
    } finally {
      setBlockBusy(false);
    }
  };
  // "Report spam from this sender" (#404): one dialog for the address and domain variants,
  // counting what would move in this view (its mailbox filter, when it has one) before confirming.
  const [spamKind, setSpamKind] = useState<"address" | "domain" | null>(null);
  const [spamCount, setSpamCount] = useState<number | null>(null);
  const [spamError, setSpamError] = useState("");
  const [spamBusy, setSpamBusy] = useState(false);
  const senderDomain = sender?.slice(sender.lastIndexOf("@") + 1) ?? "";
  const spamInput = spamKind
    ? {
        kind: spamKind,
        value: spamKind === "domain" ? senderDomain : (sender ?? ""),
        mailbox: selection?.mailbox,
      }
    : null;
  const openSpam = (kind: "address" | "domain") => {
    setSpamCount(null);
    setSpamError("");
    setSpamKind(kind);
  };
  useEffect(() => {
    if (!spamKind || !spamInput) {
      return;
    }
    let cancelled = false;
    void api
      .spamFromSenderPreview(row.project, spamInput)
      .then((preview) => {
        if (!cancelled) {
          setSpamCount(preview.threads);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setSpamError(errorText(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [spamKind, row.project, selection?.mailbox, sender, senderDomain]);
  const submitSpam = async () => {
    if (!spamInput) {
      return;
    }
    setSpamBusy(true);
    setSpamError("");
    try {
      const result = await api.reportSpamFromSender(row.project, spamInput);
      toasts.add({
        title: "Reported as spam",
        description: `${plural(result.moved, "conversation")} from ${spamKind === "domain" ? `${senderDomain} domain` : sender} moved to Spam${
          result.skipped ? `. ${plural(result.skipped, "conversation")} left in place` : ""
        }.`,
      });
      void Promise.all([
        invalidateProject(client, row.project),
        client.invalidateQueries({ queryKey: keys.summary }),
      ]);
      setSpamKind(null);
    } catch (error) {
      setSpamError(errorText(error));
    } finally {
      setSpamBusy(false);
    }
  };
  // "Always allow this sender" (#400): the toggle follows the manual mark — a sender trusted
  // from history alone still reads as not marked, and removing the mark leaves them trusted.
  const trust = useSenderTrust(row.project, row.mailbox_uuid, sender);
  const [trustBusy, setTrustBusy] = useState(false);
  const toggleTrust = async () => {
    if (!sender || trustBusy) {
      return;
    }
    setTrustBusy(true);
    try {
      const result = await api.setSenderTrust(row.project, {
        mailbox: row.mailbox_uuid,
        address: sender,
        name: senderName ?? "",
        trusted: !trust.data?.manual,
      });
      void client.invalidateQueries({
        queryKey: keys.senderTrust(row.project, row.mailbox_uuid, sender),
      });
      toasts.add({
        title: result.manual ? "Always allow this sender" : "Always-allow removed",
        description:
          result.manual || !result.derived
            ? undefined
            : `${sender} stays trusted: you have sent them mail before.`,
      });
    } catch (error) {
      toasts.add({ title: "Couldn't change sender trust", description: errorText(error) });
    } finally {
      setTrustBusy(false);
    }
  };
  const { folder } = row;
  const isOut = folder === "spam" || folder === "trash";
  return (
    <div className="flex items-center gap-0.5">
      <IconButton
        label="Back to the list"
        icon={ArrowLeftIcon}
        shortcut="Esc"
        onClick={closeThread}
      />
      <span className="mx-1 h-5 w-px bg-kumo-line max-md:hidden" aria-hidden />
      {folder === "inbox" ? (
        <IconButton
          label="Archive"
          icon={ArchiveIcon}
          shortcut="E"
          onClick={() => triage.move([row], "archive")}
        />
      ) : (
        <IconButton
          label={folder === "spam" ? "Not spam" : "Move to inbox"}
          icon={TrayIcon}
          onClick={() => triage.move([row], "inbox")}
        />
      )}
      {!isOut && (
        <IconButton
          label="Report spam"
          icon={WarningOctagonIcon}
          shortcut="!"
          onClick={() => triage.move([row], "spam")}
        />
      )}
      {sender && (
        <>
          {!isOut && (
            <>
              <IconButton
                label="Report spam from this sender…"
                icon={WarningOctagonIcon}
                onClick={() => openSpam("address")}
              />
              <IconButton
                label="Report spam from this domain…"
                icon={GlobeIcon}
                onClick={() => openSpam("domain")}
              />
            </>
          )}
          <IconButton
            label={
              trust.data?.manual
                ? "Stop always allowing this sender"
                : trust.data?.tier === "trusted"
                  ? "Always allow this sender (already trusted from history)"
                  : "Always allow this sender"
            }
            icon={ShieldCheckIcon}
            weight={trust.data?.manual || trust.data?.tier === "trusted" ? "fill" : "regular"}
            disabled={trustBusy}
            onClick={() => void toggleTrust()}
          />
          <IconButton
            label="Mute sender"
            icon={BellSlashIcon}
            onClick={() => {
              setRuleAction("mute");
              setBlockError("");
              setBlocking(true);
            }}
          />
          <IconButton
            label="Block sender…"
            icon={ProhibitIcon}
            onClick={() => {
              setRuleAction("block");
              setBlockError("");
              setBlocking(true);
            }}
          />
        </>
      )}
      {isOut ? (
        <IconButton label="Delete forever" icon={TrashIcon} onClick={() => setAsking(true)} />
      ) : (
        <IconButton
          label="Move to trash"
          icon={TrashIcon}
          shortcut="#"
          onClick={() => triage.move([row], "trash")}
        />
      )}
      <IconButton
        label="Mark as unread"
        icon={EnvelopeSimpleIcon}
        shortcut="U"
        onClick={() => triage.markRead([row], false)}
      />
      <IconButton
        label={row.is_starred ? "Remove star" : "Star"}
        icon={StarIcon}
        shortcut="S"
        weight={row.is_starred ? "fill" : "regular"}
        iconClassName={row.is_starred ? "text-kumo-warning" : ""}
        onClick={() => triage.star([row], !row.is_starred)}
      />
      <Dialog.Root
        role="alertdialog"
        open={isBlocking}
        onOpenChange={(open) => {
          if (!open && !blockBusy) {
            setBlocking(false);
          }
        }}
      >
        <Dialog size="sm" className="p-6">
          <Dialog.Title className="mb-2 text-base font-semibold">
            {ruleAction === "mute" ? "Mute sender?" : "Block sender?"}
          </Dialog.Title>
          <Dialog.Description
            className="mb-6 text-sm text-kumo-subtle"
            render={
              <div>
                {ruleAction === "mute"
                  ? `New mail from ${sender ?? ""} will be filed in the archive in this scope, with no push. This conversation stays put.`
                  : `New mail from ${sender ?? ""} will be dropped before it reaches any mailbox in this scope. ${
                      blockRetroactive === "spam"
                        ? "Existing conversations from this sender in the inbox or archive will move to Spam in this scope; one can come back with Not spam."
                        : blockRetroactive === "trash"
                          ? "Existing conversations from this sender in the inbox or archive will move to Trash in this scope."
                          : blockRetroactive === "delete"
                            ? "Existing conversations from this sender in the inbox or archive will be deleted forever in this scope. One with a draft is left in place."
                            : "Existing conversations stay where they are."
                    }`}
              </div>
            }
          />
          <label className="mb-3 block text-sm">
            {ruleAction === "mute" ? "Mute by" : "Block by"}
            <select
              className="mt-1 w-full rounded border border-kumo-line bg-kumo-base px-2 py-1 text-kumo-default"
              value={blockKind}
              onChange={(event) =>
                setBlockKind(event.target.value === "domain" ? "domain" : "address")
              }
            >
              <option value="address">{`Address (${sender ?? ""})`}</option>
              <option value="domain">
                {`Domain (${sender?.slice(sender.lastIndexOf("@") + 1) ?? ""} only, no subdomains)`}
              </option>
            </select>
          </label>
          <label className="mb-4 block text-sm">
            Scope
            <select
              className="mt-1 w-full rounded border border-kumo-line bg-kumo-base px-2 py-1 text-kumo-default"
              value={blockScope}
              onChange={(event) =>
                setBlockScope(
                  event.target.value === "project"
                    ? "project"
                    : event.target.value === "mailbox"
                      ? "mailbox"
                      : "instance",
                )
              }
            >
              <option value="instance">Everywhere on this instance</option>
              <option value="project">This project only</option>
              <option value="mailbox">This mailbox only</option>
            </select>
          </label>
          {ruleAction === "block" && (
            <label className="mb-4 block text-sm">
              Existing conversations
              <select
                className="mt-1 w-full rounded border border-kumo-line bg-kumo-base px-2 py-1 text-kumo-default"
                value={blockRetroactive}
                onChange={(event) => {
                  const value = event.target.value;
                  setBlockRetroactive(
                    value === "trash" || value === "delete" || value === "none" ? value : "spam",
                  );
                }}
              >
                <option value="spam">Move to Spam</option>
                <option value="trash">Move to Trash</option>
                <option value="delete">Delete forever</option>
                <option value="none">Leave in place</option>
              </select>
            </label>
          )}
          {blockError && (
            <p role="alert" className="mb-4 text-sm text-kumo-danger">
              {blockError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={blockBusy} onClick={() => setBlocking(false)}>
              Cancel
            </Button>
            <Button
              variant={ruleAction === "mute" ? "primary" : "destructive"}
              loading={blockBusy}
              onClick={() => void submitBlock()}
            >
              {ruleAction === "mute" ? "Mute sender" : "Block sender"}
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
      <Dialog.Root
        role="alertdialog"
        open={spamKind !== null}
        onOpenChange={(open) => {
          if (!open && !spamBusy) {
            setSpamKind(null);
          }
        }}
      >
        <Dialog size="sm" className="p-6">
          <Dialog.Title className="mb-2 text-base font-semibold">
            {spamKind === "domain"
              ? `Report spam from ${senderDomain}?`
              : `Report spam from ${sender ?? ""}?`}
          </Dialog.Title>
          <Dialog.Description
            className="mb-6 text-sm text-kumo-subtle"
            render={
              <div>
                {spamKind === "domain"
                  ? `Every conversation from an address at ${senderDomain} (that exact domain only, no subdomains) in the inbox or archive${selection?.mailbox ? " of this mailbox" : ""} will move to Spam. A conversation moves whole, and one can come back alone with Not spam.`
                  : `Every conversation from ${sender ?? ""} in the inbox or archive${selection?.mailbox ? " of this mailbox" : ""} will move to Spam. A conversation moves whole, and one can come back alone with Not spam.`}
                <span className="mt-3 block" aria-live="polite">
                  {spamError
                    ? ""
                    : spamCount === null
                      ? "Counting conversations…"
                      : spamCount === 0
                        ? "No conversations to move."
                        : `${plural(spamCount, "conversation")} will move to Spam.`}
                </span>
              </div>
            }
          />
          {spamError && (
            <p role="alert" className="mb-4 text-sm text-kumo-danger">
              {spamError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={spamBusy} onClick={() => setSpamKind(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              loading={spamBusy}
              disabled={spamCount === null || spamCount === 0}
              onClick={() => void submitSpam()}
            >
              Report spam
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
      <ConfirmDialog
        isOpen={isAsking}
        title="Delete this conversation forever?"
        confirm="Delete forever"
        isDestructive
        onClose={() => setAsking(false)}
        onConfirm={() => triage.deleteForever([row])}
      >
        You can't get it back.
      </ConfirmDialog>
    </div>
  );
}

/** All of a title, but for a rounded fraction of a pixel. */
const WHOLE = 0.99;

const seenOf = ({ uuid, status, refused }: Message): SeenMessage => ({
  uuid,
  status,
  refused: refused.length,
});
const keyOf = (message: Message) => Object.values(seenOf(message)).join(" ");

/**
 * Marks an open conversation read once per message that turns unread, and only when someone could see
 * it: the page is visible, and every message that wasn't sent has had its outcome on the screen. Until
 * then the conversation stays unread, so whoever leaves it is still told.
 */
function useMarkRead(
  row: ProjectThread,
  messages: ReadonlyArray<Message>,
  isExpanded: (message: Message) => boolean,
  isUnfolded: boolean,
  scroller: RefObject<HTMLElement | null>,
): void {
  const { markOpened } = useThreadActions();
  const done = useRef(new Set<string>());
  const fresh = messages.filter((message) => !message.is_read);
  const problems = fresh.filter(
    (message) => message.direction === "outbound" && problemOf(message),
  );
  const unread = fresh.map(keyOf).join();
  const outcomes = problems.map((message) => `${keyOf(message)} ${isExpanded(message)}`).join();
  useEffect(() => {
    const titleOf = (message: Message) =>
      scroller.current?.querySelector(`[data-message="${message.uuid}"] [data-outcome]`);
    const isNew = (message: Message) => !done.current.has(keyOf(message));
    const unseen = new Map(
      problems.flatMap((message) => (isNew(message) ? [[message.uuid, titleOf(message)]] : [])),
    );
    // A full-page composer hides the conversation that stays below it.
    const isVisible = () =>
      document.visibilityState === "visible" && !!scroller.current?.getClientRects().length;
    const mark = () => {
      if (fresh.some(isNew) && unseen.size === 0 && isVisible()) {
        fresh.forEach((message) => done.current.add(keyOf(message)));
        void markOpened(row, fresh.map(seenOf));
      }
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, intersectionRatio } of entries) {
          if (intersectionRatio >= WHOLE && isVisible()) {
            for (const [uuid, title] of unseen) {
              if (title === target) {
                unseen.delete(uuid);
              }
            }
          }
        }
        mark();
      },
      { threshold: [0, WHOLE] },
    );
    // Observing again reports where each title is now.
    const look = () => {
      observer.disconnect();
      for (const title of [scroller.current, ...unseen.values()]) {
        if (title) {
          observer.observe(title);
        }
      }
      mark();
    };
    look();
    document.addEventListener("visibilitychange", look);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", look);
    };
  }, [unread, outcomes, isUnfolded]);
}

/** A message the reader opened or closed. Closed, it opens again when its status changes. */
interface Toggle {
  readonly isOpen: boolean;
  readonly status: Message["status"];
}

interface Run {
  readonly messages: ReadonlyArray<Message>;
  readonly isFolded: boolean;
}

/** Folds the middle of a long row of collapsed messages into one line. */
export function foldRuns(
  messages: ReadonlyArray<Message>,
  isExpanded: (message: Message) => boolean,
): ReadonlyArray<Run> {
  const start = messages.findIndex((message) => isExpanded(message) || message.status === "draft");
  const collapsed = start < 0 ? messages.length : start;
  if (collapsed < FOLD_FROM) {
    return [{ messages, isFolded: false }];
  }
  return [
    { messages: messages.slice(0, 1), isFolded: false },
    { messages: messages.slice(1, collapsed - 1), isFolded: true },
    { messages: messages.slice(collapsed - 1), isFolded: false },
  ];
}

function ThreadView({ slug, thread }: { readonly slug: string; readonly thread: Thread }) {
  const place = usePlace();
  const isPhone = useIsPhone();
  const compose = useCompose();
  const mailboxes = useMailboxes(slug);
  const own = ownAddresses(mailboxes.data ?? []);
  const { messages } = thread;
  const row: ProjectThread = { ...thread, project: slug };
  const newest = newestMessage(messages);
  const newestInbound = [...messages].reverse().find((message) => message.direction === "inbound");

  // What was here when the conversation opened; a message that arrives later opens by itself.
  const [initial] = useState(() => ({
    known: new Set(messages.map((message) => message.uuid)),
    open: new Set(
      messages
        .filter((message) => !message.is_read || message === newest)
        .map((message) => message.uuid),
    ),
  }));
  // One that turns unread later opens too, and stays open once it is read.
  const [turned, setTurned] = useState<ReadonlySet<string>>(initial.open);
  const more = messages.filter((message) => !message.is_read && !turned.has(message.uuid));
  if (more.length > 0) {
    setTurned(new Set([...turned, ...more.map((message) => message.uuid)]));
  }
  const [toggled, setToggled] = useState<ReadonlyMap<string, Toggle>>(new Map());
  const [isUnfolded, setUnfolded] = useState(false);
  const isExpanded = ({ uuid, status }: Message) => {
    const last = toggled.get(uuid);
    return last && (last.isOpen || last.status === status)
      ? last.isOpen
      : turned.has(uuid) || !initial.known.has(uuid);
  };

  const scroller = useRef<HTMLDivElement>(null);
  useMarkRead(row, messages, isExpanded, isUnfolded, scroller);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const first = messages.findIndex((message) => initial.open.has(message.uuid));
    if (first > 0) {
      scroller.current
        ?.querySelector(`[data-message="${messages[first]?.uuid}"]`)
        ?.scrollIntoView({ block: "start" });
    }
    heading.current?.focus({ preventScroll: true });
  }, []);

  const inline = place.compose && place.isAnswer && !isPhone ? place.compose : null;

  const show = (message: Message) => (
    <ThreadMessage
      key={message.uuid}
      slug={slug}
      message={message}
      own={own}
      isExpanded={isExpanded(message)}
      isBeingWritten={place.compose?.uuid === message.uuid}
      onToggle={() => {
        const next = { isOpen: !isExpanded(message), status: message.status };
        setToggled(new Map(toggled).set(message.uuid, next));
      }}
      onAnswer={(mode) => compose.answer(slug, message, mode)}
      onSendAgain={() => compose.sendAgain(slug, message)}
      onEditDraft={() => place.openCompose({ slug, uuid: message.uuid }, true)}
    />
  );

  const answers = !inline && newest && (
    <div
      role="group"
      aria-label="Answer"
      data-answers
      tabIndex={-1}
      className="safe-bottom flex shrink-0 gap-2 border-t border-kumo-line px-3 pt-2 outline-none [--edge:0.5rem] md:px-6"
    >
      <Button
        className="max-md:h-11 max-md:flex-1 max-md:justify-center"
        icon={<ArrowBendUpLeftIcon size={16} aria-hidden />}
        onClick={() => compose.answer(slug, newest, "reply")}
      >
        Reply
      </Button>
      {hasMoreRecipients(newest, own) && (
        <Button
          className="max-md:h-11 max-md:flex-1 max-md:justify-center"
          icon={<ArrowBendDoubleUpLeftIcon size={16} aria-hidden />}
          onClick={() => compose.answer(slug, newest, "reply-all")}
        >
          Reply all
        </Button>
      )}
      <Button
        className="max-md:h-11 max-md:flex-1 max-md:justify-center"
        icon={<ArrowBendUpRightIcon size={16} aria-hidden />}
        onClick={() => compose.answer(slug, newest, "forward")}
      >
        Forward
      </Button>
    </div>
  );

  return (
    <section aria-label="Conversation" className="flex h-full min-h-0 flex-col bg-kumo-base">
      <div className="safe-top shrink-0 border-b border-kumo-line px-1 pb-1 [--edge:0.25rem] md:flex md:h-13 md:items-center md:px-3 md:pt-0 md:pb-0">
        <Toolbar
          row={row}
          sender={newestInbound?.from.address || undefined}
          senderName={newestInbound?.from.name || undefined}
          sourceUuid={newestInbound?.uuid}
        />
      </div>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="flex items-start gap-2 px-4 pt-4 pb-3 md:px-6">
          <h2
            ref={heading}
            data-thread-title
            tabIndex={-1}
            className="min-w-0 flex-1 text-lg leading-snug font-semibold break-words text-kumo-default outline-none"
          >
            {thread.subject || "(no subject)"}
          </h2>
          {folderNames[thread.folder] && (
            <span className="mt-1 shrink-0 rounded bg-kumo-fill px-2 py-0.5 text-xs text-kumo-subtle">
              {folderNames[thread.folder]}
            </span>
          )}
        </div>
        {foldRuns(messages, isExpanded).map((run) =>
          run.isFolded && !isUnfolded ? (
            <button
              key="fold"
              type="button"
              className="flex w-full items-center gap-3 border-t border-kumo-line px-4 py-2 text-sm text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default max-md:min-h-11 md:px-6"
              onClick={() => setUnfolded(true)}
            >
              <span className="grid h-6 min-w-9 place-items-center rounded-full bg-kumo-fill px-2 text-xs font-semibold tabular-nums">
                {run.messages.length}
              </span>
              Show {plural(run.messages.length, "older message")}
            </button>
          ) : (
            run.messages.map(show)
          ),
        )}
        {inline && (
          <div className="px-6 pt-2 pb-8">
            <ErrorBoundary key={inline.uuid}>
              <Suspense fallback={<ComposerLoading />}>
                <Composer draft={inline} isInline />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}
      </div>
      {answers}
    </section>
  );
}

export function ComposerLoading() {
  return (
    <div className="grid h-full min-h-40 place-items-center bg-kumo-base">
      <Loader aria-label="Opening the editor" />
    </div>
  );
}

function ThreadSkeleton() {
  return (
    <div className="animate-pulse space-y-4 p-6" aria-hidden>
      <div className="h-5 w-2/3 rounded bg-kumo-fill" />
      <div className="flex items-center gap-3 pt-2">
        <div className="size-9 rounded-full bg-kumo-fill" />
        <div className="h-3 w-40 rounded bg-kumo-fill" />
      </div>
      {["w-full", "w-11/12", "w-4/5"].map((width) => (
        <div key={width} className={cn("h-3 rounded bg-kumo-fill", width)} />
      ))}
    </div>
  );
}

export function ThreadPanel({ thread: ref }: { readonly thread: ItemRef }) {
  const { closeThread, selection } = usePlace();
  const thread = useThread(ref.slug, ref.uuid, selection);
  if (thread.data && !hasStatus(thread.error, 404)) {
    return <ThreadView key={thread.data.uuid} slug={ref.slug} thread={thread.data} />;
  }
  const isGone = hasStatus(thread.error, 404);
  return (
    <section aria-label="Conversation" className="flex h-full flex-col bg-kumo-base">
      <div className="safe-top shrink-0 border-b border-kumo-line px-1 pb-1 [--edge:0.25rem] md:flex md:h-13 md:items-center md:px-3 md:pt-0 md:pb-0">
        <IconButton label="Back to the list" icon={ArrowLeftIcon} onClick={closeThread} />
      </div>
      {isOffline(thread.failureReason) ? (
        <div
          role="alert"
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
        >
          <p className="font-semibold text-kumo-default">
            This conversation isn't available offline
          </p>
          <p className="max-w-xs text-sm text-kumo-subtle">
            It opens here when you're connected again.
          </p>
          <Button className="mt-2 max-md:h-11" onClick={() => void thread.refetch()}>
            Try again
          </Button>
        </div>
      ) : thread.isError ? (
        <div
          role="alert"
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
        >
          <p className="font-semibold text-kumo-default">
            {isGone ? "This conversation is no longer here" : "The conversation didn't open"}
          </p>
          <p className="max-w-xs text-sm text-kumo-subtle">
            {isGone ? "It was deleted, or the link is wrong." : errorText(thread.error)}
          </p>
          <Button
            className="mt-2 max-md:h-11"
            onClick={() => (isGone ? closeThread() : void thread.refetch())}
          >
            {isGone ? "Back to the list" : "Try again"}
          </Button>
        </div>
      ) : (
        <ThreadSkeleton />
      )}
    </section>
  );
}
