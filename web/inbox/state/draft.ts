// One open draft: kept on this device at every change, saved to the server a moment later, and sent
// from there. What this device holds is deleted as soon as the server has it.
import type { Attachment, Draft, DraftCreate, DraftFields, Message } from "@/inbox/types";
import { api, ApiError, errorText, hasStatus, isOffline } from "@/web/inbox/lib/api";
import { totalSize } from "@/web/inbox/lib/format";
import { wordingOf } from "@/web/inbox/lib/html";
import type { ItemRef } from "@/web/inbox/lib/navigation";
import { forget, recall, remember, rememberedKeys } from "@/web/inbox/lib/storage";

const LOCAL_MS = 250;
const SAVE_MS = 1200;
const RETRY_MS = 10_000;
export const MAX_ATTACHMENTS = 25 * 1024 * 1024;

const PREFIX = "iglo-inbox-draft/";
const storageKey = (draft: ItemRef) => `${PREFIX}${draft.slug}/${draft.uuid}`;

/** What this device keeps until the server has it. */
interface LocalDraft {
  readonly fields: DraftFields;
  /** Null until the server is known to have the draft. */
  readonly revision: number | null;
  readonly reply_to_message: string | null;
  readonly forward_message: string | null;
  /** False for a composer that was opened and not typed in. */
  readonly touched: boolean;
  readonly changed_at: string;
  /** `contentKey` of every version the server may have from this device. */
  readonly saved?: ReadonlyArray<string>;
}

export interface Upload {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  /** 0 to 1. */
  readonly progress: number;
  readonly error: string | null;
}

export type SaveState = "saved" | "unsaved" | "saving" | "offline" | "retrying" | "refused";

export interface DraftState {
  readonly phase: "loading" | "ready" | "gone" | "error";
  readonly fields: DraftFields;
  readonly replyTo: string | null;
  readonly forward: string | null;
  readonly attachments: ReadonlyArray<Attachment>;
  readonly uploads: ReadonlyArray<Upload>;
  readonly save: SaveState;
  readonly saveError: string;
  /** Another window's version, or `gone` when it was sent or deleted there. */
  readonly conflict: Draft | "gone" | null;
  readonly isSending: boolean;
  /** False when this device has no room for a copy, so only the server keeps the draft. */
  readonly isKept: boolean;
  readonly error: string;
  /** Goes up when the text was replaced from outside, so the editor loads it again. */
  readonly epoch: number;
}

const emptyFields: DraftFields = {
  mailbox: "",
  from: "",
  to: [],
  cc: [],
  bcc: [],
  subject: "",
  html: "",
};

const initial: DraftState = {
  phase: "loading",
  fields: emptyFields,
  replyTo: null,
  forward: null,
  attachments: [],
  uploads: [],
  save: "saved",
  saveError: "",
  conflict: null,
  isSending: false,
  isKept: true,
  error: "",
  epoch: 0,
};

const fieldsOf = ({ mailbox, from, to, cc, bcc, subject, html }: DraftFields): DraftFields => ({
  mailbox,
  from,
  to,
  cc,
  bcc,
  subject,
  html,
});

/** Stands for what a draft says, so two versions can be compared without keeping both. */
async function contentKey({ mailbox, from, to, cc, bcc, subject, html }: DraftFields) {
  const content = JSON.stringify([mailbox, from, to, cc, bcc, subject, wordingOf(html)]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return new Uint8Array(digest).toBase64();
}

function readLocal(draft: ItemRef): LocalDraft | null {
  const value = recall(storageKey(draft));
  if (!value) {
    return null;
  }
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- only this module writes the key
  const parsed: LocalDraft = JSON.parse(value);
  return parsed;
}

const storedRefs = (): Array<ItemRef> =>
  rememberedKeys(PREFIX).map((key) => {
    const [slug = "", uuid = ""] = key.slice(PREFIX.length).split("/");
    return { slug, uuid };
  });

/** Drafts this device holds that the server doesn't have in full. */
export function localDrafts(): Array<ItemRef & { subject: string; changed_at: string }> {
  return storedRefs()
    .flatMap((ref) => {
      const local = readLocal(ref);
      return local?.touched
        ? [{ ...ref, subject: local.fields.subject, changed_at: local.changed_at }]
        : [];
    })
    .sort((a, b) => b.changed_at.localeCompare(a.changed_at));
}

export class DraftSession {
  #state: DraftState = initial;
  #listeners = new Set<() => void>();
  #revision: number | null = null;
  #touched = false;
  /** Whether a POST may have reached the server without its answer reaching us. */
  #maybeCreated = false;
  #isDirty = false;
  /** Whether this round of saving already took over a revision the server raised by itself. */
  #hasAdopted = false;
  /** `contentKey` of what the server last answered, and of every save since, answered or not. */
  #ours = new Set<string>();
  #saving: Promise<void> | null = null;
  #localTimer: ReturnType<typeof setTimeout> | undefined;
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  #uploads = new Map<string, AbortController>();
  /** Uploads and removals on their way. */
  #fileWork = new Set<Promise<void>>();
  #hasFailedRemoval = false;
  /** False while the server may have files this window doesn't show. */
  #areFilesKnown = false;
  #isResolving = false;
  #isClosed = false;
  #release: (() => void) | undefined;

  constructor(readonly ref: ItemRef) {
    void this.#load();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly state = (): DraftState => this.#state;

  #set(change: Partial<DraftState>): void {
    this.#state = { ...this.#state, ...change };
    for (const listener of this.#listeners) {
      listener();
    }
  }

  /** Holds the draft for this window, so another one doesn't save this device's copy meanwhile. */
  hold(): void {
    if (!("locks" in navigator) || this.#release) {
      return;
    }
    const held = new Promise<void>((resolve) => {
      this.#release = resolve;
    });
    void navigator.locks.request(storageKey(this.ref), () => held);
  }

  async #load(): Promise<void> {
    const local = readLocal(this.ref);
    if (local) {
      this.#revision = local.revision;
      this.#ours = new Set(local.saved);
      this.#touched = local.touched;
      this.#maybeCreated = local.touched && local.revision === null;
      this.#isDirty = local.touched;
      this.#set({
        phase: "ready",
        fields: local.fields,
        replyTo: local.reply_to_message,
        forward: local.forward_message,
        save: local.touched ? "unsaved" : "saved",
      });
      if (local.revision !== null) {
        await this.#loadAttachments();
      } else if (local.forward_message) {
        // The server copies the original's files when it makes the draft.
        this.#isDirty = true;
      }
      if (this.#isDirty) {
        await this.save();
      }
      return;
    }
    try {
      const draft = await api.draft(this.ref.slug, this.ref.uuid);
      await this.#take(draft);
    } catch (error) {
      this.#set(
        hasStatus(error, 404) ? { phase: "gone" } : { phase: "error", error: errorText(error) },
      );
    }
  }

  retryLoad(): void {
    this.#set({ phase: "loading", error: "" });
    void this.#load();
  }

  async #loadAttachments(): Promise<void> {
    try {
      const { attachments } = await api.draft(this.ref.slug, this.ref.uuid);
      this.#areFilesKnown = true;
      this.#set({ attachments });
    } catch {
      // Offline, or gone: saving finds out and says so.
    }
  }

  async #take(draft: Draft): Promise<void> {
    this.#ours = new Set([await contentKey(draft)]);
    this.#revision = draft.revision;
    this.#touched = true;
    this.#isDirty = false;
    this.#areFilesKnown = true;
    this.#set({
      phase: "ready",
      fields: fieldsOf(draft),
      replyTo: draft.reply_to_message,
      forward: draft.forward_message,
      attachments: draft.attachments,
      save: "saved",
      conflict: null,
      epoch: this.#state.epoch + 1,
    });
  }

  change(change: Partial<DraftFields>): void {
    this.#touched = true;
    this.#isDirty = true;
    const { fields, save } = this.#state;
    this.#set({
      fields: { ...fields, ...change },
      error: "",
      save: save === "saved" || save === "refused" ? "unsaved" : save,
    });
    clearTimeout(this.#localTimer);
    this.#localTimer = setTimeout(() => this.keepLocally(), LOCAL_MS);
    this.#schedule(SAVE_MS);
  }

  #schedule(delay: number): void {
    clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => void this.save(), delay);
  }

  /** Writes what the server doesn't have yet to this device. Also called when the page is left. */
  keepLocally(): void {
    clearTimeout(this.#localTimer);
    if (!this.#isDirty || this.#isClosed) {
      return;
    }
    const local: LocalDraft = {
      fields: this.#state.fields,
      revision: this.#revision,
      reply_to_message: this.#state.replyTo,
      forward_message: this.#state.forward,
      touched: this.#touched,
      changed_at: new Date().toISOString(),
      saved: [...this.#ours],
    };
    const isKept = remember(storageKey(this.ref), JSON.stringify(local));
    if (isKept !== this.#state.isKept) {
      this.#set({ isKept });
    }
  }

  #forgetLocally(): void {
    clearTimeout(this.#localTimer);
    forget(storageKey(this.ref));
  }

  /** Saves until the server has everything typed so far, or can't. */
  save(): Promise<void> {
    clearTimeout(this.#saveTimer);
    this.#saving ??= this.#saveAll().finally(() => {
      this.#saving = null;
    });
    return this.#saving;
  }

  async #saveAll(): Promise<void> {
    this.#hasAdopted = false;
    let isGoingWell = true;
    while (this.#isDirty && isGoingWell && !this.#state.conflict && !this.#isClosed) {
      isGoingWell = await this.#saveOnce();
    }
  }

  async #saveOnce(): Promise<boolean> {
    const { slug, uuid } = this.ref;
    const { fields } = this.#state;
    this.keepLocally();
    this.#isDirty = false;
    this.#set({ save: "saving", saveError: "" });
    try {
      let draft: Draft;
      if (this.#revision === null) {
        const input: DraftCreate = {
          ...fields,
          uuid,
          reply_to_message: this.#state.replyTo ?? undefined,
          forward_message: this.#state.forward ?? undefined,
        };
        const isRepeated = this.#maybeCreated;
        this.#maybeCreated = true;
        draft = await api.createDraft(slug, input);
        // A repeated POST answers the draft as it was first made.
        this.#isDirty ||= isRepeated;
        this.#areFilesKnown = true;
        this.#set({ attachments: draft.attachments });
      } else {
        this.#ours.add(await contentKey(fields));
        draft = await api.updateDraft(slug, uuid, { ...fields, revision: this.#revision });
      }
      this.#revision = draft.revision;
      this.#ours = new Set([await contentKey(draft)]);
      // Files another window attached aren't shown here, so sending finds the difference and asks.
      this.#set({ save: this.#isDirty ? "unsaved" : "saved" });
      if (!this.#isDirty) {
        this.#forgetLocally();
      }
      return true;
    } catch (error) {
      this.#isDirty = true;
      return this.#saveFailed(error);
    }
  }

  async #saveFailed(error: unknown): Promise<boolean> {
    if (hasStatus(error, 409) || (hasStatus(error, 404) && this.#revision !== null)) {
      return this.#compare();
    }
    if (isOffline(error) || (error instanceof ApiError && error.status >= 500)) {
      this.#set({ save: isOffline(error) ? "offline" : "retrying" });
      this.#schedule(RETRY_MS);
    } else {
      this.#set({ save: "refused", saveError: errorText(error) });
    }
    return false;
  }

  /**
   * After a 409: takes the server's revision when the draft there is one from this window. The server
   * raises revisions by itself too, and by any number. Answers the draft when it is someone else's.
   */
  async #difference(): Promise<Draft | null> {
    const theirs = await api.draft(this.ref.slug, this.ref.uuid);
    const key = await contentKey(theirs);
    const files = new Set(this.#state.attachments.map((file) => file.uuid));
    const areFilesSame =
      // Until then the files differ by our own work, and sending compares them again.
      this.#fileWork.size > 0 ||
      !this.#areFilesKnown ||
      files.symmetricDifference(new Set(theirs.attachments.map((file) => file.uuid))).size === 0;
    if (areFilesSame && (this.#ours.has(key) || key === (await contentKey(this.#state.fields)))) {
      this.#revision = theirs.revision;
      return null;
    }
    return theirs;
  }

  /** Whether the save can be repeated after a 409 or 404. */
  async #compare(): Promise<boolean> {
    try {
      const theirs = await this.#difference();
      if (theirs) {
        this.#set({ save: "unsaved", conflict: theirs });
        return false;
      }
      if (!this.#hasAdopted) {
        this.#hasAdopted = true;
        return true;
      }
      this.#set({ save: "retrying" });
      this.#schedule(RETRY_MS);
    } catch (error) {
      if (hasStatus(error, 404)) {
        this.#set({ save: "unsaved", conflict: "gone" });
      } else {
        this.#set({ save: "offline" });
        this.#schedule(RETRY_MS);
      }
    }
    return false;
  }

  /** Resolves a conflict with what is written and attached here. */
  async keepMine(): Promise<void> {
    const { conflict } = this.#state;
    if (!conflict || conflict === "gone" || this.#isResolving) {
      return;
    }
    this.#isResolving = true;
    await this.#settleFiles();
    try {
      const theirs = await api.draft(this.ref.slug, this.ref.uuid);
      if (theirs.revision === conflict.revision) {
        this.#overwrite(theirs);
        await this.save();
      } else {
        this.#set({ conflict: theirs });
      }
    } catch (error) {
      this.#set(hasStatus(error, 404) ? { conflict: "gone" } : { error: errorText(error) });
    } finally {
      this.#isResolving = false;
    }
  }

  #overwrite(theirs: Draft): void {
    const shown = this.#areFilesKnown ? this.#state.attachments : theirs.attachments;
    const here = new Set(shown.map((file) => file.uuid));
    const there = new Set(theirs.attachments.map((file) => file.uuid));
    const lost = shown.filter((file) => !there.has(file.uuid));
    this.#revision = theirs.revision;
    this.#isDirty = true;
    this.#areFilesKnown = true;
    this.#set({
      conflict: null,
      attachments: shown.filter((file) => there.has(file.uuid)),
      error:
        lost.length > 0
          ? `Removed in the other window: ${lost.map((file) => file.filename).join(", ")}. Attach it again if you need it.`
          : "",
    });
    for (const file of theirs.attachments.filter((item) => !here.has(item.uuid))) {
      this.#track(this.#remove(file));
    }
  }

  async takeTheirs(): Promise<void> {
    const { conflict } = this.#state;
    if (conflict && conflict !== "gone") {
      await this.#take(conflict);
      this.#forgetLocally();
    }
  }

  /** Follows work on a file until it is over, so nothing is sent before that. */
  #track(work: Promise<void>): void {
    const followed = work.finally(() => this.#fileWork.delete(followed));
    this.#fileWork.add(followed);
  }

  async #settleFiles(): Promise<void> {
    while (this.#fileWork.size > 0) {
      await Promise.all(this.#fileWork);
    }
  }

  addFiles(files: ReadonlyArray<File>): void {
    if (this.#state.isSending) {
      return;
    }
    for (const file of files) {
      const id = crypto.randomUUID();
      const { attachments, uploads } = this.#state;
      const isTooBig =
        totalSize([...attachments, ...uploads.filter((item) => !item.error)]) + file.size >
        MAX_ATTACHMENTS;
      const upload: Upload = {
        id,
        name: file.name,
        size: file.size,
        progress: 0,
        error: isTooBig ? "Too big: attachments can be 25 MB together" : null,
      };
      this.#set({ uploads: [...uploads, upload] });
      if (!isTooBig) {
        this.#track(this.#upload(id, file));
      }
    }
  }

  #setUpload(id: string, change: Partial<Upload>): void {
    this.#set({
      uploads: this.#state.uploads.map((item) => (item.id === id ? { ...item, ...change } : item)),
    });
  }

  async #upload(id: string, file: File): Promise<void> {
    const controller = new AbortController();
    this.#uploads.set(id, controller);
    try {
      if (this.#revision === null) {
        this.#touched = true;
        this.#isDirty = true;
        await this.save();
      }
      if (this.#revision === null) {
        throw new ApiError(0, "No connection");
      }
      const attachment = await api.upload(
        this.ref.slug,
        this.ref.uuid,
        file,
        (progress) => this.#setUpload(id, { progress }),
        controller.signal,
      );
      this.#set({
        attachments: [...this.#state.attachments, attachment],
        uploads: this.#state.uploads.filter((item) => item.id !== id),
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        this.#setUpload(id, { error: isOffline(error) ? "No connection" : errorText(error) });
      }
    } finally {
      this.#uploads.delete(id);
    }
  }

  dropUpload(id: string): void {
    this.#uploads.get(id)?.abort();
    this.#set({ uploads: this.#state.uploads.filter((item) => item.id !== id) });
  }

  removeAttachment(uuid: string): void {
    const file = this.#state.attachments.find((item) => item.uuid === uuid);
    if (file && !this.#state.isSending) {
      this.#track(this.#remove(file));
    }
  }

  async #remove(file: Attachment): Promise<void> {
    const others = () => this.#state.attachments.filter((item) => item.uuid !== file.uuid);
    this.#set({ attachments: others() });
    try {
      await api.removeAttachment(this.ref.slug, this.ref.uuid, file.uuid);
    } catch (error) {
      if (!hasStatus(error, 404)) {
        this.#hasFailedRemoval = true;
        this.#set({
          attachments: [...others(), file],
          error: `${file.filename} wasn't removed. ${errorText(error)}`,
        });
      }
    }
  }

  #noConnection(): string {
    return this.#state.isKept
      ? "Not sent: there's no connection. Your draft is safe on this device."
      : "Not sent: there's no connection. Keep this window open.";
  }

  /** Whether the files on the screen are all the draft has. Says what is wrong when not. */
  async #areFilesReady(): Promise<boolean> {
    this.#hasFailedRemoval = false;
    await this.#settleFiles();
    if (this.#hasFailedRemoval) {
      return false;
    }
    if (this.#state.uploads.length > 0) {
      this.#set({ error: "Not sent: a file wasn't attached. Remove it or add it again." });
      return false;
    }
    if (this.#revision !== null && !this.#areFilesKnown) {
      await this.#loadAttachments();
      if (!this.#areFilesKnown || this.#state.attachments.length > 0) {
        this.#set({
          error: this.#areFilesKnown
            ? "Not sent: this draft has files that weren't shown before. Check them and send again."
            : this.#noConnection(),
        });
        return false;
      }
    }
    return true;
  }

  /** Sends what is written now. Null when it stays a draft; `state().error` says why. */
  async send(): Promise<Message | null> {
    if (this.#state.isSending) {
      return null;
    }
    this.#set({ isSending: true, error: "" });
    try {
      if (!(await this.#areFilesReady())) {
        return null;
      }
      if (this.#revision === null) {
        this.#isDirty = true;
      }
      await this.save();
      if (this.#isDirty || this.#revision === null) {
        this.#set({
          error: this.#state.conflict
            ? ""
            : this.#state.save === "refused"
              ? this.#state.saveError
              : this.#noConnection(),
        });
        return null;
      }
      const message = await this.#deliver(this.#revision);
      if (message) {
        this.#finish();
      }
      return message;
    } catch (error) {
      if (hasStatus(error, 404)) {
        this.#set({ conflict: "gone" });
      } else {
        this.#set({
          error: isOffline(error)
            ? "The connection dropped before we heard back. Press Send again to check: your message can't go out twice."
            : errorText(error),
        });
      }
      return null;
    } finally {
      this.#set({ isSending: false });
    }
  }

  #ask(revision: number): Promise<Message> {
    return api.sendDraft(this.ref.slug, this.ref.uuid, {
      revision,
      attachments: this.#state.attachments.map((file) => file.uuid),
    });
  }

  /** Null when the server has something else than the screen shows. */
  async #deliver(revision: number): Promise<Message | null> {
    try {
      return await this.#ask(revision);
    } catch (error) {
      if (!hasStatus(error, 409)) {
        throw error;
      }
    }
    const theirs = await this.#difference();
    if (theirs) {
      this.#set({ conflict: theirs });
      return null;
    }
    return this.#ask(this.#revision ?? revision);
  }

  async discard(): Promise<void> {
    await this.#saving;
    const isOnServer = this.#revision !== null || this.#maybeCreated;
    this.#finish();
    if (isOnServer) {
      try {
        await api.deleteDraft(this.ref.slug, this.ref.uuid);
      } catch (error) {
        if (!hasStatus(error, 404)) {
          throw error;
        }
      }
    }
  }

  /** Whether closing the window now would lose something. */
  isAtRisk(): boolean {
    return this.#isDirty && this.#touched && !this.#isClosed && !this.#state.isKept;
  }

  /** Whether nothing was written or attached, so closing leaves nothing behind. */
  isUntouched(): boolean {
    return !this.#touched;
  }

  #finish(): void {
    this.#forgetLocally();
    this.#isDirty = false;
    this.#isClosed = true;
    this.#stop();
  }

  #stop(): void {
    clearTimeout(this.#localTimer);
    clearTimeout(this.#saveTimer);
    for (const controller of this.#uploads.values()) {
      controller.abort();
    }
    this.#release?.();
    this.#release = undefined;
  }

  /** Closes the composer and keeps the draft: on the server, or on this device until that works. */
  async close(): Promise<"nothing" | "saved" | "local"> {
    if (this.#isClosed) {
      return "nothing";
    }
    if (this.isUntouched()) {
      await this.discard();
      return "nothing";
    }
    this.keepLocally();
    await this.save();
    const isSaved = !this.#isDirty;
    this.#isClosed = true;
    this.#stop();
    return isSaved ? "saved" : "local";
  }
}

const sessions = new Map<string, DraftSession>();

export function openDraft(ref: ItemRef): DraftSession {
  const key = storageKey(ref);
  const session = sessions.get(key) ?? new DraftSession(ref);
  sessions.set(key, session);
  session.hold();
  return session;
}

export function forgetSession(session: DraftSession): void {
  if (sessions.get(storageKey(session.ref)) === session) {
    sessions.delete(storageKey(session.ref));
  }
}

/** Starts a draft on this device. The server hears of it once something is typed or attached. */
export function startDraft(
  slug: string,
  fields: Partial<DraftFields>,
  source: { replyTo?: string; forward?: string; touched?: boolean } = {},
): ItemRef {
  const ref = { slug, uuid: crypto.randomUUID() };
  const local: LocalDraft = {
    fields: { ...emptyFields, ...fields },
    revision: null,
    reply_to_message: source.replyTo ?? null,
    forward_message: source.forward ?? null,
    touched: source.touched ?? false,
    changed_at: new Date().toISOString(),
  };
  void remember(storageKey(ref), JSON.stringify(local));
  return ref;
}

/** Sends drafts an earlier visit left on this device, except those open in another window. */
export async function saveLeftovers(open: ItemRef | null): Promise<void> {
  if (!("locks" in navigator)) {
    return;
  }
  for (const draft of storedRefs()) {
    if (draft.uuid !== open?.uuid) {
      await navigator.locks.request(storageKey(draft), { ifAvailable: true }, async (lock) => {
        if (lock) {
          await new DraftSession(draft).close();
        }
      });
    }
  }
}
