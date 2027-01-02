// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { MessageAccess } from "@/web/inbox/components/Attribution";
import { Banner, Button, cn, DropdownMenu } from "@cloudflare/kumo";
import {
  ArrowBendDoubleUpLeftIcon,
  ArrowBendUpLeftIcon,
  ArrowBendUpRightIcon,
  CaretDownIcon,
  CodeIcon,
  DotsThreeVerticalIcon,
  ImageIcon,
  PencilSimpleIcon,
  ShieldWarningIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import { useState } from "react";
import { formatAddress } from "@/inbox/reply";
import type { Address, Attachment, FilterHit, Message } from "@/inbox/types";
import { AttachmentList } from "@/web/inbox/components/Attachments";
import { EmailFrame } from "@/web/inbox/components/EmailFrame";
import { Notice } from "@/web/inbox/components/Notice";
import { IconButton } from "@/web/inbox/components/IconButton";
import { PictureDialog, SourceDialog } from "@/web/inbox/components/MessageDialogs";
import { hasMoreRecipients } from "@/web/inbox/lib/addresses";
import { api } from "@/web/inbox/lib/api";
import { displayName, domainOf, fullDate, messageDate } from "@/web/inbox/lib/format";
import type { ReplyMode } from "@/web/inbox/state/compose";

interface ThreadMessageProps {
  readonly slug: string;
  readonly message: Message;
  readonly own: ReadonlySet<string>;
  readonly isExpanded: boolean;
  /** Written in the composer right now. */
  readonly isBeingWritten: boolean;
  readonly onToggle: () => void;
  readonly onAnswer: (mode: ReplyMode) => void;
  readonly onSendAgain: () => Promise<void>;
  readonly onEditDraft: () => void;
}

export function Avatar({
  person,
  isMe,
  className,
}: {
  readonly person: Address | undefined;
  readonly isMe: boolean;
  readonly className?: string;
}) {
  const letter = person ? /[\p{L}\p{N}]/u.exec(displayName(person))?.[0] : undefined;
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-9 shrink-0 place-items-center rounded-full text-sm font-semibold",
        isMe ? "bg-kumo-brand text-white" : "bg-kumo-fill text-kumo-default",
        className,
      )}
    >
      {letter?.toLocaleUpperCase() ?? "?"}
    </span>
  );
}

const nameOrMe = (person: Address, own: ReadonlySet<string>) =>
  own.has(person.address) ? "me" : displayName(person);

function Recipients({
  message,
  own,
}: {
  readonly message: Message;
  readonly own: ReadonlySet<string>;
}) {
  const [isOpen, setOpen] = useState(false);
  const people = [...message.to, ...message.cc, ...message.bcc];
  const lines: ReadonlyArray<[string, ReadonlyArray<Address>]> = [
    ["From", [message.from]],
    ["To", message.to],
    ["Cc", message.cc],
    ["Bcc", message.bcc],
    ["Reply to", message.reply_to.filter((person) => person.address !== message.from.address)],
  ];
  return (
    <div className="min-w-0 text-xs text-kumo-subtle">
      <button
        type="button"
        aria-expanded={isOpen}
        className="relative flex max-w-full items-center gap-1 rounded before:absolute before:-inset-x-1 before:-inset-y-3.5 before:content-[''] hover:text-kumo-default"
        onClick={() => setOpen(!isOpen)}
      >
        <span className="truncate">
          {people.length > 0
            ? `to ${people.map((person) => nameOrMe(person, own)).join(", ")}`
            : "no recipients"}
        </span>
        <CaretDownIcon
          size={12}
          className={cn("shrink-0", isOpen && "rotate-180")}
          aria-label="Details"
        />
      </button>
      {isOpen && (
        <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md border border-kumo-line p-3 break-words select-text">
          {lines.map(
            ([label, list]) =>
              list.length > 0 && (
                <div key={label} className="contents">
                  <dt>{label}</dt>
                  <dd className="min-w-0 text-kumo-default">
                    {list.map(formatAddress).join(", ")}
                  </dd>
                </div>
              ),
          )}
          <dt>Date</dt>
          <dd className="text-kumo-default">{fullDate(message.message_at)}</dd>
        </dl>
      )}
    </div>
  );
}

/** What went wrong with a message we sent, as a title and the reasons. */
export function problemOf(message: Message): readonly [string, string] | undefined {
  const { status, status_detail: detail, refused } = message;
  const people = refused.map((person) => `${person.address}: ${person.reason}`);
  const explain = (...reasons: ReadonlyArray<string>) =>
    [...reasons.filter(Boolean), ...people].join("\n");
  // A refusal of the whole message ends with the reply that its recipient has too.
  const isRepeated =
    status === "failed" && refused.some(({ reason }) => reason && detail.endsWith(reason));
  const lines = explain(isRepeated ? "" : detail);
  const texts: Partial<Record<Message["status"], readonly [string, string]>> = {
    failed: ["This message wasn't sent", lines],
    bounced: ["This message didn't reach everyone", lines],
    unknown: [
      "We don't know if this message was sent",
      explain(
        detail ||
          "The mail server stopped answering while we were sending. Check with the recipient before you send it again: they may already have it.",
      ),
    ],
    sent:
      refused.length > 0
        ? [
            refused.length === 1
              ? "One person didn't get this message"
              : `${refused.length} people didn't get this message`,
            lines,
          ]
        : detail
          ? ["There was a problem with a recipient", detail]
          : undefined,
  };
  return texts[status];
}

/** What happened to a message we sent, and what to do about it. */
function SendState({
  message,
  onSendAgain,
}: {
  readonly message: Message;
  readonly onSendAgain: () => Promise<void>;
}) {
  const [isBusy, setBusy] = useState(false);
  const { status } = message;
  if (status === "sending") {
    return <p className="mt-2 text-sm text-kumo-subtle">Sending…</p>;
  }
  const text = problemOf(message);
  if (!text) {
    return null;
  }
  const label = message.resend_draft_uuid
    ? "Continue your draft"
    : status === "unknown"
      ? "Send again anyway"
      : "Send again";
  return (
    <Banner
      className="mt-3"
      variant={status === "unknown" || status === "sent" ? "alert" : "error"}
      icon={<WarningCircleIcon size={18} weight="fill" aria-hidden />}
      description={
        <>
          <p data-outcome className="text-base leading-snug font-medium">
            {text[0]}
          </p>
          <p className="mt-0.5 break-words whitespace-pre-line">{text[1]}</p>
        </>
      }
      action={
        // Whoever was refused is only part of the recipients: sending again would reach the others twice.
        status !== "sent" && (
          <Button
            size="sm"
            className="max-md:h-11"
            loading={isBusy}
            onClick={() => {
              setBusy(true);
              void onSendAgain().finally(() => setBusy(false));
            }}
          >
            {label}
          </Button>
        )
      }
    />
  );
}

/** What the antispam rules found, and whether that moved the message. */
function FilterNote({ hits }: { readonly hits: ReadonlyArray<FilterHit> }) {
  const isMoved = hits.some((hit) => hit.mode === "enforce");
  return (
    <details className="mt-3 text-xs text-kumo-subtle">
      <summary className="cursor-pointer max-md:py-3">
        {isMoved
          ? "An antispam rule caught this message"
          : `${hits.length === 1 ? "An antispam rule" : `${hits.length} antispam rules`} matched, only noted`}
      </summary>
      <ul className="mt-1 list-disc space-y-1 pl-5 break-words">
        {hits.map((hit) => (
          <li key={hit.rule}>
            <span className="font-medium text-kumo-default">{hit.rule}</span>
            {hit.mode === "shadow" ? " (watching)" : ""}: {hit.reason}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ThreadMessage({
  slug,
  message,
  own,
  isExpanded,
  isBeingWritten,
  onToggle,
  onAnswer,
  onSendAgain,
  onEditDraft,
}: ThreadMessageProps) {
  const [hasImages, setImages] = useState(false);
  const [picture, setPicture] = useState<Attachment | null>(null);
  const [isSourceOpen, setSourceOpen] = useState(false);
  const isMe = message.direction === "outbound";
  const isDraft = message.status === "draft";
  const sender = isMe ? "Me" : displayName(message.from);

  if (isDraft) {
    return isBeingWritten ? null : (
      <article
        data-message={message.uuid}
        aria-label="Your draft"
        className="flex items-center gap-3 border-t border-kumo-line px-4 py-3 md:px-6"
      >
        <div className="min-w-0 flex-1 text-sm">
          <p className="font-medium text-kumo-danger">Draft</p>
          <MessageAccess message={message} />
          <p className="truncate text-kumo-subtle">{message.snippet || "Nothing written yet"}</p>
        </div>
        <Button
          size="sm"
          className="max-md:h-11"
          icon={<PencilSimpleIcon size={16} aria-hidden />}
          onClick={onEditDraft}
        >
          Continue writing
        </Button>
      </article>
    );
  }

  if (!isExpanded) {
    const problem = isMe && problemOf(message);
    return (
      <article data-message={message.uuid} className="border-t border-kumo-line first:border-t-0">
        <button
          type="button"
          aria-expanded={false}
          className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-kumo-tint md:px-6"
          onClick={onToggle}
        >
          <Avatar person={message.from} isMe={isMe} />
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-2">
              <span className="truncate text-sm font-medium text-kumo-default">{sender}</span>
              <time className="ml-auto shrink-0 text-xs text-kumo-subtle">
                {messageDate(message.message_at)}
              </time>
            </span>
            <MessageAccess message={message} />
            {problem && (
              <span data-outcome className="block text-sm font-medium text-kumo-danger">
                {problem[0]}
              </span>
            )}
            <span className="block truncate text-sm text-kumo-subtle">{message.snippet}</span>
          </span>
        </button>
      </article>
    );
  }

  const canReplyAll = hasMoreRecipients(message, own);
  const blocked = message.has_virus || message.has_dangerous_attachment;
  return (
    <article
      data-message={message.uuid}
      aria-label={`Message from ${sender}, ${messageDate(message.message_at)}`}
      className="border-t border-kumo-line px-4 py-4 first:border-t-0 md:px-6"
    >
      <header className="flex items-start gap-3">
        <button
          type="button"
          aria-expanded
          aria-label="Collapse this message"
          className="relative shrink-0 rounded-full before:absolute before:-inset-1 before:content-['']"
          onClick={onToggle}
        >
          <Avatar person={message.from} isMe={isMe} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <h3 className="truncate text-sm font-semibold text-kumo-default">{sender}</h3>
            <span className="hidden min-w-0 truncate text-xs text-kumo-subtle lg:inline">
              {message.from.address}
            </span>
          </div>
          <Recipients message={message} own={own} />
          <MessageAccess message={message} />
        </div>
        <div className="-mt-1 -mr-2 flex shrink-0 items-center">
          <time
            className="mr-1 text-xs text-kumo-subtle"
            dateTime={message.message_at}
            title={fullDate(message.message_at)}
          >
            {messageDate(message.message_at)}
          </time>
          <IconButton
            label="Reply"
            icon={ArrowBendUpLeftIcon}
            className="max-md:hidden"
            onClick={() => onAnswer("reply")}
          />
          <DropdownMenu>
            <DropdownMenu.Trigger
              render={<IconButton label="More" icon={DotsThreeVerticalIcon} />}
            />
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item icon={ArrowBendUpLeftIcon} onClick={() => onAnswer("reply")}>
                Reply
              </DropdownMenu.Item>
              {canReplyAll && (
                <DropdownMenu.Item
                  icon={ArrowBendDoubleUpLeftIcon}
                  onClick={() => onAnswer("reply-all")}
                >
                  Reply all
                </DropdownMenu.Item>
              )}
              <DropdownMenu.Item icon={ArrowBendUpRightIcon} onClick={() => onAnswer("forward")}>
                Forward
              </DropdownMenu.Item>
              {!blocked && (
                <>
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item icon={CodeIcon} onClick={() => setSourceOpen(true)}>
                    Show original
                  </DropdownMenu.Item>
                </>
              )}
            </DropdownMenu.Content>
          </DropdownMenu>
        </div>
      </header>

      {isMe && <SendState message={message} onSendAgain={onSendAgain} />}
      {message.has_virus && (
        <Banner
          className="mt-3"
          variant="error"
          icon={<ShieldWarningIcon size={18} weight="fill" aria-hidden />}
          title="This message contains a virus"
          description="Its files can't be opened. Don't follow its links, and delete it."
        />
      )}
      {message.has_dangerous_attachment && !message.has_virus && (
        <Banner
          className="mt-3"
          variant="error"
          icon={<ShieldWarningIcon size={18} weight="fill" aria-hidden />}
          title="This message has a dangerous attachment"
          description="Its files can't be opened. Don't follow its links, and delete it."
        />
      )}
      {message.sender_check === "unverified" && (
        <Banner
          className="mt-3"
          variant="alert"
          icon={<ShieldWarningIcon size={18} weight="fill" aria-hidden />}
          title={`We couldn't verify that this came from ${domainOf(message.from.address)}`}
          description="Someone may be pretending to be this sender. Be careful with links, files and requests for money."
        />
      )}
      {message.filter_hits.length > 0 && <FilterNote hits={message.filter_hits} />}
      {message.has_remote_images && !hasImages && (
        <Notice>
          <ImageIcon size={18} className="mt-0.5 shrink-0 text-kumo-subtle" aria-hidden />
          <span className="min-w-0 flex-1 self-center">
            Images are hidden, so the sender can't see that you opened this.
          </span>
          <Button size="sm" className="max-md:h-11" onClick={() => setImages(true)}>
            Show images
          </Button>
        </Notice>
      )}
      <div className="mt-4">
        <EmailFrame
          key={String(hasImages)}
          url={api.documentUrl(slug, message.uuid, hasImages)}
          title={`Message from ${sender}`}
          whenBlank={
            message.snippet &&
            !(message.has_remote_images && !hasImages) &&
            !blocked && (
              <Notice>
                <span className="min-w-0 flex-1 self-center">
                  This message can't be shown here. Its text is in the original.
                </span>
                <Button size="sm" className="max-md:h-11" onClick={() => setSourceOpen(true)}>
                  Show original
                </Button>
              </Notice>
            )
          }
        />
      </div>
      <AttachmentList
        files={message.attachments}
        isBlocked={blocked}
        urlOf={(file) => api.attachmentUrl(slug, file.uuid)}
        onPreview={setPicture}
      />
      {picture && <PictureDialog slug={slug} file={picture} onClose={() => setPicture(null)} />}
      {isSourceOpen && (
        <SourceDialog url={api.rawUrl(slug, message.uuid)} onClose={() => setSourceOpen(false)} />
      )}
    </article>
  );
}
