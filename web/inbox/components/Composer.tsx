// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { active } from "@/web/inbox/lib/access";
import { Banner, Button, cn, Loader, Select, useKumoToastManager } from "@cloudflare/kumo";
import { PaperclipIcon, PaperPlaneTiltIcon, TrashIcon, XIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { EditorContent } from "@tiptap/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import type { Draft, DraftFields, Message } from "@/inbox/types";
import { ConfirmDialog } from "@/web/inbox/components/ConfirmDialog";
import { DraftFiles } from "@/web/inbox/components/Attachments";
import { IconButton } from "@/web/inbox/components/IconButton";
import { RecipientInput } from "@/web/inbox/components/RecipientInput";
import type { RecipientField } from "@/web/inbox/components/RecipientInput";
import { emailHtml, FormattingToolbar, useRichText } from "@/web/inbox/components/RichText";
import { labelFiles, namedFiles, TOO_BIG } from "@/web/inbox/lib/files";
import { isAddress } from "@/web/inbox/lib/addresses";
import { api } from "@/web/inbox/lib/api";
import { canonicalHtml, splitQuote, textOf } from "@/web/inbox/lib/html";
import { usePlace } from "@/web/inbox/lib/navigation";
import type { ItemRef } from "@/web/inbox/lib/navigation";
import { invalidateProject, useProjects } from "@/web/inbox/lib/queries";
import type { ProjectMailboxes } from "@/web/inbox/lib/queries";
import { replaceSignature } from "@/web/inbox/lib/signature";
import { isStorageWorking } from "@/web/inbox/lib/storage";
import { rememberSender } from "@/web/inbox/state/compose";
import { messageDate } from "@/web/inbox/lib/format";
import { goneTexts, outcomeOf } from "@/web/inbox/state/outcome";
import { openDraft } from "@/web/inbox/state/draft";
import { useIsStorageWorking } from "@/web/inbox/state/storage";
import type { Closed, DraftSession, DraftState, Seen } from "@/web/inbox/state/draft";

const MAX_RECIPIENTS = 50;

const saveText: Record<DraftState["save"], string> = {
  saved: "Draft saved",
  unsaved: "",
  saving: "Saving…",
  offline: "Offline. Kept on this device",
  retrying: "Couldn't save. Trying again…",
  refused: "Not saved",
};

function titleOf(state: DraftState): string {
  if (state.forward) {
    return "Forward";
  }
  return state.replyTo ? "Reply" : "New message";
}

const UNSURE = "We don't know yet if this was sent";

function closedText(
  { isSaved, isNotSent, lost, unknown, removing }: Exclude<Closed, string>,
  { save, conflict, submitted }: DraftState,
) {
  if (conflict === "gone") {
    return {
      title: goneTexts(submitted).title,
      description: isStorageWorking()
        ? "Your text is kept on this device. Open it in Drafts to decide."
        : "Keep this window open, and open the draft again to decide about your text.",
      variant: "warning" as const,
    };
  }
  if (lost.length > 0) {
    return {
      title:
        unknown.length > 0
          ? `Not attached, or not known yet: ${[...new Set([...lost, ...unknown])].join(", ")}`
          : `Not attached: ${lost.join(", ")}`,
      description: isSaved
        ? "The rest of your draft is saved. Open it to attach the file again."
        : "The rest of your draft isn't saved yet.",
      variant: "error" as const,
    };
  }
  if (unknown.length > 0) {
    return {
      title: `We don't know yet if this was attached: ${unknown.join(", ")}`,
      description: "Open the draft when you're connected to see.",
      variant: "warning" as const,
    };
  }
  if (removing.length > 0) {
    return {
      title: `We don't know yet if this was removed: ${removing.join(", ")}`,
      description: "Open the draft when you're connected to see.",
      variant: "warning" as const,
    };
  }
  if (isSaved) {
    return { title: isNotSent ? "Not sent. Your draft is saved" : "Draft saved" };
  }
  const notSent = isNotSent ? "Not sent. " : "";
  if (!isStorageWorking()) {
    return {
      title: `${notSent}Draft not saved yet`,
      description: "Keep this window open, and open the draft again to save it.",
      variant: "warning" as const,
    };
  }
  return {
    title: `${notSent}Draft kept on this device`,
    description: conflict
      ? "It was changed elsewhere. Open it in Drafts to decide."
      : save === "refused"
        ? "The server didn't take it. Open it in Drafts to see why."
        : "It will be saved when you're connected again.",
  };
}

const whyNotAttached = ({ send, isMoving, conflict }: DraftState) =>
  conflict === "gone"
    ? "This draft is no longer here. Keep your text as a new draft first."
    : send === "unknown"
      ? "First we have to find out whether this message was sent."
      : isMoving
        ? "This draft is moving to another project. Try again in a moment."
        : "This message is being sent, so it can't change now.";

/** The original as it will be sent. It is never edited, so its tables and layout stay whole. */
function QuotedText({
  html,
  isRemoved,
  isLocked,
  onRemove,
  onRestore,
}: {
  readonly html: string;
  readonly isRemoved: boolean;
  readonly isLocked: boolean;
  readonly onRemove: () => void;
  readonly onRestore: () => void;
}) {
  const button = (label: string, onClick: () => void) => (
    <Button size="sm" className="max-md:h-11" disabled={isLocked} onClick={onClick}>
      {label}
    </Button>
  );
  if (isRemoved) {
    return (
      <p className="flex items-center gap-3 px-4 pb-3 text-sm text-kumo-subtle md:px-6">
        The quoted text is removed.
        {button("Put it back", onRestore)}
      </p>
    );
  }
  return (
    <section aria-label="Quoted text" className="border-t border-kumo-line px-4 py-3 md:px-6">
      <div className="flex items-center justify-between gap-3 text-sm text-kumo-subtle">
        <span>Quoted text, sent as shown (pictures are left out)</span>
        {button("Remove quoted text", onRemove)}
      </div>
      <div
        className="quoted-text text-[15px] text-kumo-subtle select-text"
        // Like in the editor, a link here doesn't lead away from what is being written.
        onClickCapture={(event) => event.preventDefault()}
        // `splitQuote` cleaned it.
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </section>
  );
}

/** Opens the draft named in the URL and keeps it when the composer goes away, however that happens. */
export function Composer({
  draft,
  isInline,
}: {
  readonly draft: ItemRef;
  readonly isInline: boolean;
}) {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const { slug, uuid } = draft;
  const [session, setSession] = useState<DraftSession | null>(null);
  useEffect(() => {
    const opened = openDraft({ slug, uuid });
    // oxlint-disable-next-line react/set-state-in-effect -- opening takes a lock and loads, so it can't happen while rendering
    setSession(opened);
    return () => {
      const { pending } = opened.state();
      const uploading = pending.some((file) => file.status === "uploading")
        ? toasts.add({ title: "Still uploading your file", description: "Keep this page open." })
        : null;
      void opened.close().then((result) => {
        if (uploading !== null) {
          toasts.close(uploading);
        }
        if (result === "changed") {
          toasts.add({
            title: "Draft kept",
            description: "It was changed somewhere else.",
          });
        } else if (result === "unsure") {
          toasts.add({
            title: UNSURE,
            description: "Look in Sent and in Drafts before you send it again.",
            variant: "warning",
          });
        } else if (result !== "nothing") {
          toasts.add(closedText(result, opened.state()));
        }
        void invalidateProject(client, slug);
      });
    };
  }, [slug, uuid]);
  return session ? (
    <ComposerPanel key={`${slug}/${uuid}`} session={session} isInline={isInline} />
  ) : null;
}

function ComposerPanel({
  session,
  isInline,
}: {
  readonly session: DraftSession;
  readonly isInline: boolean;
}) {
  const state = useSyncExternalStore(session.subscribe, session.state);
  const { closeCompose } = usePlace();
  const { projects } = useProjects(session.ref.slug);
  if (state.phase === "loading") {
    return (
      <div className="grid h-full min-h-40 place-items-center bg-kumo-base">
        <Loader aria-label="Opening the draft" />
      </div>
    );
  }
  if (state.phase !== "ready") {
    const isGone = state.phase === "gone";
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-kumo-base p-6 text-center">
        <p className="font-semibold text-kumo-default">
          {isGone ? "This draft is no longer here" : "The draft didn't open"}
        </p>
        <p className="max-w-xs text-sm text-kumo-subtle">
          {isGone ? goneTexts(state.submitted).found : state.error}
        </p>
        <div className="flex gap-2">
          {!isGone && <Button onClick={() => session.retryLoad()}>Try again</Button>}
          <Button variant="secondary" onClick={closeCompose}>
            Close
          </Button>
        </div>
      </div>
    );
  }
  return (
    <ComposerForm
      key={state.epoch}
      session={session}
      state={state}
      projects={projects}
      isInline={isInline}
    />
  );
}

/** The sender picker: every address of the mailbox, and for a new message every other mailbox. */
function SenderSelect({
  session,
  state,
  projects,
  onChange,
}: {
  readonly session: DraftSession;
  readonly state: DraftState;
  readonly projects: ReadonlyArray<ProjectMailboxes>;
  readonly onChange: (slug: string, mailbox: string, from: string) => void;
}) {
  const { slug } = session.ref;
  const isFixed = state.replyTo !== null || state.forward !== null;
  const hasFiles =
    state.attachments.length > 0 || state.pending.some((file) => file.status === "uploading");
  const groups = projects
    .filter((project) => project.slug === slug || !(isFixed || hasFiles))
    .map((project) => ({
      project,
      addresses: project.mailboxes
        .filter((mailbox) => !isFixed || mailbox.uuid === state.fields.mailbox)
        .flatMap((mailbox) =>
          [
            ...(mailbox.address
              ? [{ address: mailbox.address, display_name: mailbox.display_name }]
              : []),
            ...mailbox.aliases,
          ].map((item) => ({
            value: `${project.slug}/${mailbox.uuid}/${item.address}`,
            address: item.address,
            name: item.display_name,
          })),
        ),
    }))
    .filter((group) => group.addresses.length > 0);
  const all = groups.flatMap((group) => group.addresses);
  const current = `${slug}/${state.fields.mailbox}/${state.fields.from}`;
  const label = (value: string) => {
    const found = all.find((item) => item.value === value);
    return found?.name
      ? `${found.name} <${found.address}>`
      : (found?.address ?? (active() ? "Choose a sender" : state.fields.from));
  };
  return (
    <div className="flex items-center gap-2 border-b border-kumo-line px-4 py-1.5 md:px-6">
      <span className="w-14 shrink-0 text-sm text-kumo-subtle" aria-hidden>
        From
      </span>
      {all.length > 1 || (active() && !all.some((item) => item.value === current)) ? (
        <Select
          aria-label="From"
          size="sm"
          className="min-w-0 max-w-full border-0 bg-transparent px-1 shadow-none ring-0 max-md:h-11"
          value={current}
          renderValue={(value: string | null) => (
            <span className="truncate">{label(value ?? current)}</span>
          )}
          onValueChange={(value: string | null) => {
            const [nextSlug, mailbox, ...parts] = value?.split("/") ?? [];
            const from = parts.join("/");
            if (nextSlug !== undefined && mailbox && from) {
              onChange(nextSlug, mailbox, from);
            }
          }}
        >
          {groups.map(({ project, addresses }) => (
            <Select.Group key={project.slug}>
              {groups.length > 1 && <Select.GroupLabel>{project.name}</Select.GroupLabel>}
              {addresses.map((item) => (
                <Select.Option key={item.value} value={item.value}>
                  {label(item.value)}
                </Select.Option>
              ))}
            </Select.Group>
          ))}
        </Select>
      ) : (
        <span className="truncate py-1.5 text-sm text-kumo-default max-md:py-2.5">
          {label(current)}
        </span>
      )}
    </div>
  );
}

const nameOfProject = (projects: ReadonlyArray<ProjectMailboxes>, slug: string) =>
  projects.find((project) => project.slug === slug)?.name ?? slug;

const signatureOf = (projects: ReadonlyArray<ProjectMailboxes>, slug: string, mailbox: string) =>
  projects.find((project) => project.slug === slug)?.mailboxes.find((item) => item.uuid === mailbox)
    ?.signature_html;

function ComposerForm({
  session,
  state,
  projects,
  isInline,
}: {
  readonly session: DraftSession;
  readonly state: DraftState;
  readonly projects: ReadonlyArray<ProjectMailboxes>;
  readonly isInline: boolean;
}) {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const place = usePlace();
  const { slug } = session.ref;
  const { fields, conflict } = state;
  const missing = state.pending.filter(({ status }) => status === "failed" || status === "unknown");
  const isSending = state.send === "sending";
  const isUnsure = state.send === "unknown";
  const isLocked = isSending || isUnsure || state.isMoving;
  const isStoring = useIsStorageWorking();
  const [isCopyShown, setCopyShown] = useState(fields.cc.length + fields.bcc.length > 0);
  const [question, setQuestion] = useState<{
    readonly about: "discard" | "subject";
    readonly seen: Seen;
  } | null>(null);
  const [problem, setProblem] = useState("");
  /** Goes up with everything that didn't happen, to bring its reason into view. */
  const [blocked, setBlocked] = useState({ times: 0, isInField: false });
  const notices = useRef<HTMLDivElement>(null);
  const isShown = useRef(false);
  useEffect(() => {
    isShown.current = true;
    return () => {
      isShown.current = false;
    };
  }, []);
  const [isDragged, setDragged] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  /** The missing file that the picker was opened for. */
  const isPickedFor = useRef<string | null>(null);
  const toField = useRef<RecipientField>(null);
  const ccField = useRef<RecipientField>(null);
  const bccField = useRef<RecipientField>(null);

  const pick = (missingFile: string | null) => {
    isPickedFor.current = missingFile;
    picker.current?.click();
  };

  const attach = (files: ReadonlyArray<File>, instead: string | null = null) => {
    if (!session.addFiles(files, instead)) {
      toasts.add({
        title: files.length === 1 ? "Your file wasn't attached" : "Your files weren't attached",
        description: whyNotAttached(session.state()),
        variant: "warning",
      });
    }
  };

  // Another version of the draft comes with a new `epoch`, and so with a new form.
  const [{ own, quote }] = useState(() => splitQuote(fields.html));
  const [isQuoteRemoved, setQuoteRemoved] = useState(false);
  const editor = useRichText({
    html: own,
    label: "Message",
    placeholder: "Write your message",
    autoFocus: fields.to.length > 0,
    className: cn(
      "px-4 py-3 md:px-6",
      isInline ? "min-h-40 scroll-mt-64 scroll-mb-16" : "min-h-52",
    ),
    onChange: (html) => session.change({ html: isQuoteRemoved ? html : html + quote }),
    onFiles: attach,
  });
  useEffect(() => {
    editor.setEditable(!isLocked, false);
    if (!isLocked) {
      return undefined;
    }
    // A locked editor takes no paste, so the page has to say what became of it.
    const onPaste = (event: ClipboardEvent) => {
      const files = [...(event.clipboardData?.files ?? [])];
      if (files.length > 0) {
        attach(files);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [editor, isLocked]);

  const setQuoteKept = (isKept: boolean) => {
    setQuoteRemoved(!isKept);
    session.change({ html: emailHtml(editor) + (isKept ? quote : "") });
  };

  useEffect(() => {
    if (isInline) {
      editor.view.dom.scrollIntoView({ block: "nearest" });
    }
  }, []);

  useEffect(() => {
    if (blocked.times > 0) {
      if (!blocked.isInField) {
        notices.current?.focus({ preventScroll: true });
      }
      notices.current?.scrollIntoView({ block: "nearest" });
    }
  }, [blocked]);

  const block = (isInField = false) => setBlocked(({ times }) => ({ times: times + 1, isInField }));

  const refuse = (isInField = false) => {
    session.refuseSend();
    block(isInField);
  };

  const change = (next: Partial<DraftFields>) => {
    setProblem("");
    session.change(next);
  };

  const changeSender = async (nextSlug: string, mailbox: string, from: string) => {
    const signature = signatureOf(projects, slug, fields.mailbox) ?? "";
    const next = signatureOf(projects, nextSlug, mailbox);
    const isNew = mailbox !== fields.mailbox && next !== undefined;
    const isReplaced = isNew && replaceSignature(editor, signature, next);
    if (nextSlug === slug) {
      change({ mailbox, from });
    } else {
      setProblem("");
      const moved = await session.move(nextSlug, { mailbox, from });
      if (!moved) {
        // Putting the signature back is a change, which clears the reason.
        const { error } = session.state();
        if (isReplaced) {
          replaceSignature(editor, next, signature);
        }
        setProblem(error);
        block();
        return;
      }
      const project = nameOfProject(projects, slug);
      if (moved.source !== "deleted") {
        toasts.add({
          title:
            moved.source === "kept"
              ? "There are two drafts now"
              : `The draft in ${project} is gone`,
          description:
            moved.source === "kept"
              ? `The one in ${project} was changed elsewhere or couldn't be reached, so it wasn't deleted.`
              : "It was deleted, or someone pressed Send in another window. Look in Sent there before you send this one.",
          variant: "warning",
        });
      }
      place.openCompose(moved.draft);
      void invalidateProject(client, slug);
      void invalidateProject(client, nextSlug);
    }
    rememberSender(nextSlug, from);
    if (isNew && !isReplaced) {
      toasts.add({
        title: "Check your signature",
        description: "You changed it, so it stayed as it was.",
      });
    }
  };

  const send = async (seen: Seen) => {
    setQuestion(null);
    const message = await session.send(seen);
    if (!message) {
      block();
      return;
    }
    rememberSender(slug, fields.from);
    announce(message);
    await invalidateProject(client, slug);
  };

  const announce = (message: Message) => {
    const thread = { slug, uuid: message.thread_uuid };
    const isOpen = place.thread?.uuid === thread.uuid;
    const isTrouble = message.status !== "sent" && message.status !== "sending";
    // The writer may have gone elsewhere before it was known.
    if (isShown.current) {
      if (isTrouble && !isOpen) {
        place.openThread(thread);
      } else {
        place.closeCompose();
      }
    }
    if (isTrouble) {
      toasts.add({
        ...outcomeOf(message).own,
        description: message.status_detail || "The conversation shows what you can do.",
      });
    } else {
      const toast = String(
        toasts.add({
          ...outcomeOf(message).own,
          actions: isOpen
            ? undefined
            : [
                {
                  children: "View",
                  size: "sm",
                  onClick: () => {
                    toasts.close(toast);
                    place.openThread(thread);
                  },
                },
              ],
        }),
      );
    }
  };

  /** The first field with something that isn't an address, so the caret can go there. */
  const wrongRecipient = ({ to, cc, bcc }: DraftFields) =>
    [
      { field: toField, people: to },
      { field: ccField, people: cc },
      { field: bccField, people: bcc },
    ]
      .map(({ field, people }) => ({
        field,
        person: people.find((person) => !isAddress(person.address)),
      }))
      .find(({ person }) => person);

  const trySend = (seen = session.look()) => {
    if (isLocked) {
      return;
    }
    // Not from `state`: a button may have just answered one of them.
    const now = session.state();
    const isOpen = now.pending.some(
      ({ id, status }) => (status === "failed" || status === "unknown") && !seen.without.has(id),
    );
    if (now.conflict || isOpen) {
      refuse();
      return;
    }
    for (const field of [toField, ccField, bccField]) {
      field.current?.commit();
    }
    // What the fields just took in isn't in `fields` yet.
    const current = session.state().fields;
    const count = current.to.length + current.cc.length + current.bcc.length;
    const wrong = wrongRecipient(current);
    if (
      active() &&
      !projects.some(
        (project) =>
          project.slug === slug &&
          project.mailboxes.some(
            (box) =>
              box.uuid === current.mailbox &&
              current.from &&
              (box.address === current.from ||
                box.aliases.some((alias) => alias.address === current.from)),
          ),
      )
    ) {
      setProblem("Choose a current sending address in From.");
      refuse();
    } else if (count === 0) {
      setProblem("Add at least one recipient.");
      toField.current?.focus();
      refuse(true);
    } else if (wrong?.person) {
      setProblem(`"${wrong.person.address}" isn't a full email address.`);
      wrong.field.current?.focus();
      refuse(true);
    } else if (count > MAX_RECIPIENTS) {
      setProblem(
        `One message can go to ${MAX_RECIPIENTS} people at most. Send a campaign to reach more.`,
      );
      refuse();
    } else if (current.subject.trim()) {
      void send(seen);
    } else {
      setQuestion({ about: "subject", seen });
    }
  };

  const deleteDraft = async (seen: Seen) => {
    const result = await session.discard(seen);
    if (!result) {
      block();
      return;
    }
    place.closeCompose();
    if (result === "gone") {
      toasts.add({
        title: "This was no longer a draft",
        description: "It was deleted before, or someone pressed Send. Look in Sent to be sure.",
        variant: "warning",
      });
    } else if (result === "absent") {
      toasts.add({
        title: "The server doesn't have this draft",
        description: "If it shows up in Drafts later, delete it there.",
        variant: "warning",
      });
    } else if (!session.isUntouched()) {
      toasts.add({ title: "Draft deleted" });
    }
    await invalidateProject(client, slug);
  };

  const discard = () => {
    const seen = session.look();
    const hasNothing =
      session.isUntouched() ||
      (!fields.subject && fields.to.length === 0 && textOf(fields.html).length === 0);
    if (hasNothing && !conflict && state.attachments.length + state.pending.length === 0) {
      void deleteDraft(seen);
    } else {
      setQuestion({ about: "discard", seen });
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      trySend();
    } else if (event.key === "Escape" && !event.nativeEvent.isComposing) {
      // The editor claims every Escape, though it does nothing with it. A list of suggestions does.
      if (event.defaultPrevented && !editor.isFocused) {
        return;
      }
      event.preventDefault();
      place.closeCompose();
    }
  };

  const labels = labelFiles(namedFiles(state));
  const titlesOf = (status: "failed" | "unknown") =>
    missing.flatMap((file) =>
      file.status === status ? [labels.get(file.id)?.title ?? file.name] : [],
    );
  const absent = titlesOf("failed");
  const unknown = titlesOf("unknown");
  const areTooBig = missing.every(
    ({ status, reason }) => status === "unknown" || reason === TOO_BIG,
  );
  // Files that look exactly the same leave the decision to the buttons beside them.
  const isLookalike = missing.some((file) => !labels.get(file.id)?.isUnique);
  const shownProblem = problem || state.error || (state.save === "refused" ? state.saveError : "");
  const hasProblem = Boolean(conflict || shownProblem || missing.length > 0);
  // What stopped a send can settle by itself; the message still waits for the writer.
  const isStillUnsent = state.send === "notSent" && !hasProblem;
  const isEmpty = session.isUntouched() && state.save === "saved";
  const status = isSending
    ? "Sending…"
    : isUnsure
      ? UNSURE
      : state.isMoving
        ? "Moving…"
        : conflict === "gone" && state.submitted && state.submitted !== "deleted"
          ? goneTexts(state.submitted).header
          : hasProblem || isStillUnsent
            ? state.send === "notSent"
              ? "Not sent"
              : conflict || state.save === "refused"
                ? "Not saved"
                : "Needs your attention"
            : isEmpty
              ? ""
              : state.save === "offline" && !isStoring
                ? "Offline. Not saved"
                : saveText[state.save];
  const sendButton = (className: string) => (
    <Button
      variant="primary"
      icon={PaperPlaneTiltIcon}
      loading={isSending}
      disabled={isLocked}
      className={className}
      onClick={() => trySend()}
    >
      {isSending ? "Sending…" : "Send"}
    </Button>
  );

  return (
    <section
      aria-label={titleOf(state)}
      className={cn(
        "relative flex min-h-0 flex-col bg-kumo-base",
        isInline ? "rounded-lg border border-kumo-line shadow-sm" : "h-full",
      )}
      onKeyDown={onKeyDown}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          setDragged(true);
        }
      }}
      onDragLeave={(event) => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a drag's related target is always a node
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragged(false);
        }
      }}
      onDrop={(event) => {
        setDragged(false);
        if (event.dataTransfer.files.length > 0 && !event.defaultPrevented) {
          event.preventDefault();
          attach([...event.dataTransfer.files]);
        }
      }}
    >
      <header className="safe-top flex shrink-0 items-center gap-2 border-b border-kumo-line px-2 pb-2 [--edge:0.5rem] md:h-13 md:pr-3 md:pl-6">
        <IconButton
          label="Close and keep the draft"
          icon={XIcon}
          className="md:order-last"
          disabled={isSending || state.isMoving}
          onClick={place.closeCompose}
        />
        <div className="min-w-0 flex-1 md:flex md:items-baseline md:gap-3">
          <h2 className="truncate text-base font-semibold text-kumo-default">{titleOf(state)}</h2>
          <p role="status" data-testid="save-state" className="truncate text-xs text-kumo-subtle">
            {status}
          </p>
        </div>
        {sendButton("h-11 md:hidden")}
      </header>

      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col",
          !isInline && "overflow-y-auto overscroll-contain",
        )}
      >
        {isUnsure && (
          <div className="px-4 pt-3 md:px-6" role="alert">
            <Banner
              variant="alert"
              title={UNSURE}
              description={
                <div>
                  We didn't get a clear answer from the server. We're checking whether it was sent.
                  It won't be sent twice.
                  <div className="mt-2">
                    <Button size="sm" className="max-md:h-11" onClick={() => session.checkNow()}>
                      Check now
                    </Button>
                  </div>
                </div>
              }
            />
          </div>
        )}
        {(hasProblem || isStillUnsent) && (
          <div
            ref={notices}
            role="group"
            aria-label="What needs your attention"
            tabIndex={-1}
            className="shrink-0 outline-none"
          >
            {conflict && (
              <ConflictBanner session={session} state={state} onMoved={place.openCompose} />
            )}
            {!conflict && !state.isOriginalGone && missing.length > 0 && (
              <div className="px-4 pt-3 md:px-6" role="alert">
                <Banner
                  variant="alert"
                  title={
                    absent.length === 0
                      ? `We don't know yet if ${unknown.length === 1 ? unknown.join("") : "these files"} ${unknown.length === 1 ? "was" : "were"} attached`
                      : absent.length === 1
                        ? "A file is missing from this draft"
                        : "Files are missing from this draft"
                  }
                  description={
                    <div>
                      {areTooBig &&
                        absent.length > 0 &&
                        `Attachments can be 25 MB together, so ${absent.join(", ")} ${absent.length === 1 ? "isn't" : "aren't"} attached. ${isLookalike ? `Remove ${absent.length === 1 ? "it" : "them"} below` : `Send without ${absent.length === 1 ? "it" : "them"}`}, or attach something smaller. `}
                      {!areTooBig &&
                        absent.length === 1 &&
                        `${absent.join("")} isn't attached. Attach it again below, or ${isLookalike ? "remove it there" : "send without it"}. `}
                      {!areTooBig &&
                        absent.length > 1 &&
                        `These aren't attached: ${absent.join(", ")}. Attach them again below, or ${isLookalike ? "remove them there" : "send without them"}. `}
                      {unknown.length > 0 &&
                        `The upload got no answer${absent.length > 0 || unknown.length > 1 ? `: ${unknown.join(", ")}` : ""}. We're checking whether the server has it.`}
                      <div className="mt-2 flex flex-wrap gap-2">
                        {unknown.length > 0 && (
                          <Button
                            size="sm"
                            className="max-md:h-11"
                            onClick={() => session.settleFiles()}
                          >
                            Check now
                          </Button>
                        )}
                        {!isLookalike && (
                          <Button
                            size="sm"
                            className="max-md:h-11"
                            disabled={isLocked}
                            onClick={() => trySend(session.look(true))}
                          >
                            {missing.length === 1
                              ? "Send without this file"
                              : "Send without these files"}
                          </Button>
                        )}
                      </div>
                    </div>
                  }
                />
              </div>
            )}
            {isStillUnsent && (
              <div className="px-4 pt-3 md:px-6" role="alert">
                <Banner
                  variant="alert"
                  description="Your message wasn't sent. Press Send again when you're ready."
                />
              </div>
            )}
            {shownProblem && (
              <div className="px-4 pt-3 md:px-6" role="alert">
                <Banner variant="error" description={shownProblem} />
              </div>
            )}
          </div>
        )}
        <fieldset disabled={isLocked} className="contents">
          <legend className="sr-only">Message details</legend>
          <SenderSelect
            session={session}
            state={state}
            projects={projects}
            onChange={(...sender) => void changeSender(...sender)}
          />
          <RecipientInput
            ref={toField}
            label="To"
            slug={slug}
            mailbox={fields.mailbox}
            value={fields.to}
            autoFocus={fields.to.length === 0}
            onChange={(to) => change({ to })}
          >
            {!isCopyShown && (
              <button
                type="button"
                className="shrink-0 rounded px-1 py-1.5 text-sm text-kumo-subtle hover:text-kumo-default max-md:h-11 max-md:px-2"
                onClick={() => setCopyShown(true)}
              >
                Cc, Bcc
              </button>
            )}
          </RecipientInput>
          {isCopyShown && (
            <>
              <RecipientInput
                ref={ccField}
                label="Cc"
                slug={slug}
                mailbox={fields.mailbox}
                value={fields.cc}
                onChange={(cc) => change({ cc })}
              />
              <RecipientInput
                ref={bccField}
                label="Bcc"
                slug={slug}
                mailbox={fields.mailbox}
                value={fields.bcc}
                onChange={(bcc) => change({ bcc })}
              />
            </>
          )}
          <label className="flex items-center gap-2 border-b border-kumo-line px-4 py-1.5 md:px-6">
            <span className="w-14 shrink-0 text-sm text-kumo-subtle">Subject</span>
            <input
              type="text"
              maxLength={900}
              autoComplete="off"
              className="min-w-0 flex-1 bg-transparent py-1.5 text-sm font-medium text-kumo-default outline-none max-md:h-11"
              value={fields.subject}
              onChange={(event) => change({ subject: event.target.value })}
            />
          </label>
        </fieldset>
        {/* As tall as the free space, so a tap anywhere below the text reaches it. */}
        <EditorContent
          editor={editor}
          className="flex grow shrink-0 basis-auto flex-col [&>.ProseMirror]:grow"
        />
        {conflict !== "gone" && (
          <DraftFiles
            files={state.attachments}
            pending={state.pending}
            isLocked={isLocked}
            canAttach={!state.isOriginalGone}
            urlOf={(file) => api.attachmentUrl(slug, file.uuid)}
            onRemove={(id) => session.removeFile(id)}
            onRetry={(id) => session.retryFile(id)}
            onChoose={pick}
          />
        )}
        {quote && (
          <QuotedText
            html={quote}
            isRemoved={isQuoteRemoved}
            isLocked={isLocked}
            onRemove={() => setQuoteKept(false)}
            onRestore={() => setQuoteKept(true)}
          />
        )}
      </div>

      <footer
        className={cn(
          "safe-bottom flex shrink-0 items-center gap-2 border-t border-kumo-line bg-kumo-base pt-1.5 [--edge:0.375rem] md:px-4 md:pt-2 md:[--edge:0.5rem]",
          isInline && "sticky bottom-0 z-10 rounded-b-lg",
        )}
      >
        {sendButton("max-md:hidden")}
        <FormattingToolbar
          editor={editor}
          isDisabled={isLocked}
          className="min-w-0 flex-1 md:flex-initial"
        >
          <IconButton
            side="top"
            label="Attach files"
            icon={PaperclipIcon}
            disabled={isLocked || conflict === "gone"}
            onClick={() => pick(null)}
          />
        </FormattingToolbar>
        <span className="flex-1 max-md:hidden" />
        <IconButton
          side="top"
          label="Delete draft"
          icon={TrashIcon}
          disabled={isLocked}
          className="max-md:mr-2"
          onClick={discard}
        />
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          aria-label="Attach files"
          onChange={(event) => {
            attach([...(event.target.files ?? [])], isPickedFor.current);
            event.target.value = "";
          }}
        />
      </footer>

      {isDragged && (
        <div className="pointer-events-none absolute inset-2 z-40 grid place-items-center rounded-lg border-2 border-dashed border-kumo-brand bg-kumo-base/90 text-sm font-medium text-kumo-default">
          {isLocked ? "Files can't be attached right now" : "Drop files to attach them"}
        </div>
      )}
      <ConfirmDialog
        isOpen={question?.about === "discard"}
        title="Delete this draft?"
        confirm="Delete draft"
        isDestructive
        onClose={() => setQuestion(null)}
        onConfirm={async () => {
          if (question) {
            await deleteDraft(question.seen);
          }
        }}
      >
        You can't get it back.
      </ConfirmDialog>
      <ConfirmDialog
        isOpen={question?.about === "subject"}
        title="Send without a subject?"
        confirm="Send"
        onClose={() => setQuestion(null)}
        onConfirm={() => {
          if (question) {
            void send(question.seen);
          }
        }}
      >
        People may take a message without a subject for spam.
      </ConfirmDialog>
    </section>
  );
}

const names = (list: ReadonlyArray<string>) => list.join(", ") || "none";
const addresses = (people: DraftFields["to"]) => names(people.map((person) => person.address));

const recipientFields = [
  { field: "to", label: "To" },
  { field: "cc", label: "Cc" },
  { field: "bcc", label: "Bcc" },
] as const;

function quoteDifference(mine: string, theirs: string): ReadonlyArray<string> {
  if (canonicalHtml(mine) === canonicalHtml(theirs)) {
    return [];
  }
  return [theirs ? `Quoted text: ${textOf(theirs).slice(0, 200)}` : "Quoted text: removed"];
}

/** What the other version has different, beside the words shown of it. */
function differences(state: DraftState, theirs: Draft): Array<string> {
  const { fields } = state;
  const mine = splitQuote(fields.html);
  const other = splitQuote(theirs.html);
  const isSameWording =
    fields.subject === theirs.subject &&
    textOf(mine.own) === textOf(other.own) &&
    canonicalHtml(mine.own) !== canonicalHtml(other.own);
  return [
    ...(fields.from === theirs.from ? [] : [`From: ${theirs.from}`]),
    ...recipientFields.flatMap(({ field, label }) =>
      addresses(fields[field]) === addresses(theirs[field])
        ? []
        : [`${label}: ${addresses(theirs[field])}`],
    ),
    ...quoteDifference(mine.quote, other.quote),
    ...(isSameWording ? ["The words are the same: only formatting or line breaks differ."] : []),
  ];
}

function ConflictBanner({
  session,
  state,
  onMoved,
}: {
  readonly session: DraftSession;
  readonly state: DraftState;
  readonly onMoved: (draft: ItemRef) => void;
}) {
  const { closeCompose, openThread } = usePlace();
  const isStoring = useIsStorageWorking();
  const [isAsking, setAsking] = useState(false);
  const message = state.submitted === "deleted" ? null : state.submitted;
  const isGone = state.conflict === "gone";
  const theirs = state.conflict === "gone" ? null : state.conflict;
  // A new draft remembers which files to ask about. When this device can't, that is decided here.
  const lost = isStoring ? [] : session.lostFiles();
  const lostFiles = [...labelFiles(lost).values()].map((label) => label.title);
  return (
    <div className="px-4 pt-3 md:px-6" role="alert">
      <Banner
        variant="alert"
        title={isGone ? goneTexts(state.submitted).title : "This draft was changed somewhere else"}
        description={
          <div>
            {isGone && message && (
              <blockquote className="my-2 border-l-2 border-kumo-line pl-3">
                <strong className="block">{message.subject || "(no subject)"}</strong>
                <time className="block" dateTime={message.message_at}>
                  {messageDate(message.message_at)}
                </time>
                {recipientFields.map(({ field, label }) =>
                  field === "to" || message[field].length > 0 ? (
                    <span key={field} className="block">
                      {label}: {addresses(message[field])}
                    </span>
                  ) : null,
                )}
              </blockquote>
            )}
            {isGone
              ? [
                  "Your text is still here.",
                  goneTexts(state.submitted).advice,
                  lostFiles.length > 0
                    ? `These files are lost: ${lostFiles.join(", ")}.`
                    : "A new draft keeps the text, but not the files.",
                ]
                  .filter(Boolean)
                  .join(" ")
              : "Below is the other version. Which do you want? The one you don't choose is lost. Attached files stay."}
            {theirs && (
              <blockquote
                aria-label="Other version"
                className="my-2 border-l-2 border-kumo-line pl-3"
              >
                <span className="block text-xs text-kumo-subtle">Other version</span>
                <strong className="block">{theirs.subject || "(no subject)"}</strong>
                <span className="line-clamp-3">
                  {textOf(splitQuote(theirs.html).own) || "(empty)"}
                </span>
                {differences(state, theirs).map((line) => (
                  <span key={line} className="block">
                    {line}
                  </span>
                ))}
              </blockquote>
            )}
            <div className="mt-2 flex flex-wrap gap-2">
              {isGone ? (
                <>
                  {message && (
                    <Button
                      size="sm"
                      className="max-md:h-11"
                      onClick={() =>
                        openThread({ slug: session.ref.slug, uuid: message.thread_uuid })
                      }
                    >
                      Open that message
                    </Button>
                  )}
                  <Button
                    size="sm"
                    className="max-md:h-11"
                    onClick={() => {
                      const draft = session.keepText(lostFiles.length > 0);
                      if (draft) {
                        onMoved(draft);
                      }
                    }}
                  >
                    {lostFiles.length > 0 ? "Keep without these files" : "Keep as a new draft"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="max-md:h-11"
                    onClick={() => setAsking(true)}
                  >
                    Delete what I wrote
                  </Button>
                </>
              ) : (
                <>
                  <Button size="sm" className="max-md:h-11" onClick={() => void session.keepMine()}>
                    Keep the text on this screen
                  </Button>
                  <Button
                    size="sm"
                    className="max-md:h-11"
                    onClick={() => void session.takeTheirs()}
                  >
                    Use the other version
                  </Button>
                </>
              )}
            </div>
          </div>
        }
      />
      <ConfirmDialog
        isOpen={isAsking}
        title="Delete what you wrote?"
        confirm="Delete text"
        isDestructive
        onClose={() => setAsking(false)}
        onConfirm={() => {
          session.dropText();
          closeCompose();
        }}
      >
        You can't get it back.
      </ConfirmDialog>
    </div>
  );
}
