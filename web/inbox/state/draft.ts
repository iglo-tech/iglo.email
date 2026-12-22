// One open draft: kept on this device at every change, saved to the server a moment later, and sent
// from there. What this device holds is deleted as soon as the server has it.
import type { Attachment, Draft, DraftCreate, DraftFields, Message } from "@/inbox/types";
import { api, ApiError, errorText, hasStatus, isOffline } from "@/web/inbox/lib/api";
import { totalSize } from "@/web/inbox/lib/format";
import { textOf } from "@/web/inbox/lib/html";
import type { ItemRef } from "@/web/inbox/lib/navigation";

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

/** The same words to the same people. The server cleans HTML, so markup can differ. */
const sameContent = (a: DraftFields, b: DraftFields): boolean =>
  a.subject === b.subject &&
  a.from === b.from &&
  JSON.stringify([a.to, a.cc, a.bcc]) === JSON.stringify([b.to, b.cc, b.bcc]) &&
  textOf(a.html) === textOf(b.html);

function readLocal(draft: ItemRef): LocalDraft | null {
  const value = localStorage.getItem(storageKey(draft));
  if (!value) {
    return null;
  }
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- only this module writes the key
  const parsed: LocalDraft = JSON.parse(value);
  return parsed;
}

const storedRefs = (): Array<ItemRef> =>
  Object.keys(localStorage)
    .filter((key) => key.startsWith(PREFIX))
    .map((key) => {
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
  #lastSent: DraftFields | null = null;
  #saving: Promise<void> | null = null;
  #localTimer: ReturnType<typeof setTimeout> | undefined;
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  #uploads = new Map<string, AbortController>();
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
      this.#take(draft);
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
      this.#set({ attachments });
    } catch {
      // Offline, or gone: saving finds out and says so.
    }
  }

  #take(draft: Draft): void {
    this.#revision = draft.revision;
    this.#touched = true;
    this.#isDirty = false;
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
    };
    localStorage.setItem(storageKey(this.ref), JSON.stringify(local));
  }

  #forgetLocally(): void {
    clearTimeout(this.#localTimer);
    localStorage.removeItem(storageKey(this.ref));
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
        this.#isDirty ||= isRepeated && !sameContent(draft, fields);
      } else {
        this.#lastSent = fields;
        draft = await api.updateDraft(slug, uuid, { ...fields, revision: this.#revision });
      }
      this.#revision = draft.revision;
      this.#set({ save: this.#isDirty ? "unsaved" : "saved", attachments: draft.attachments });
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

  /** The server has another revision: our own, when only its answer was lost, or someone else's. */
  async #compare(): Promise<boolean> {
    try {
      const theirs = await api.draft(this.ref.slug, this.ref.uuid);
      if (this.#lastSent && sameContent(theirs, this.#lastSent)) {
        this.#revision = theirs.revision;
        return true;
      }
      this.#set({ save: "unsaved", conflict: theirs });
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

  /** Resolves a conflict with what is written here. */
  keepMine(): void {
    const { conflict } = this.#state;
    if (conflict && conflict !== "gone") {
      this.#revision = conflict.revision;
      this.#set({ conflict: null });
      void this.save();
    }
  }

  takeTheirs(): void {
    const { conflict } = this.#state;
    if (conflict && conflict !== "gone") {
      this.#take(conflict);
      this.#forgetLocally();
    }
  }

  addFiles(files: ReadonlyArray<File>): void {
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
        void this.#upload(id, file);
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

  async removeAttachment(uuid: string): Promise<void> {
    const { attachments } = this.#state;
    this.#set({ attachments: attachments.filter((item) => item.uuid !== uuid) });
    try {
      await api.removeAttachment(this.ref.slug, this.ref.uuid, uuid);
    } catch (error) {
      this.#set({ attachments, error: `The file wasn't removed. ${errorText(error)}` });
    }
  }

  /** Sends what is written now. Null when it stays a draft; `state().error` says why. */
  async send(): Promise<Message | null> {
    if (this.#state.isSending) {
      return null;
    }
    this.#set({ isSending: true, error: "" });
    try {
      if (this.#revision === null) {
        this.#isDirty = true;
      }
      await this.save();
      if (this.#isDirty) {
        this.#set({
          error: this.#state.conflict
            ? ""
            : this.#state.save === "refused"
              ? this.#state.saveError
              : "Not sent: there's no connection. Your draft is safe on this device.",
        });
        return null;
      }
      const message = await api.sendDraft(this.ref.slug, this.ref.uuid);
      this.#finish();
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
  localStorage.setItem(storageKey(ref), JSON.stringify(local));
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
