// One open draft. The rules it keeps (docs/design/16-inbox.md, section 11):
// - Files and drafts are deleted only when the writer asks for exactly that. The server's list of
//   files is the truth: it is shown, and nothing goes out before the writer has seen it.
// - Text the server has and this editor doesn't know is a question, never overwritten.
// - Each editor keeps its own copy on this device and clears it once the server has that text.
import type { Attachment, Draft, DraftFields, DraftSend, Message } from "@/inbox/types";
import { active } from "@/web/inbox/lib/access";
import { api, ApiError, errorText, hasStatus, isOffline } from "@/web/inbox/lib/api";
import { labelFiles, namedFiles, newFileId, TOO_BIG } from "@/web/inbox/lib/files";
import type { NamedFile } from "@/web/inbox/lib/files";
import { totalSize } from "@/web/inbox/lib/format";
import { canonicalHtml } from "@/web/inbox/lib/html";
import type { ItemRef } from "@/web/inbox/lib/navigation";
import { forget, isStorageWorking, remember } from "@/web/inbox/lib/storage";
import {
  claim,
  forgetAllFiles,
  forgetMissing,
  handMissing,
  missingPrefix,
  hasUnkeptCopies,
  leftovers,
  nameOf,
  newCopyKey,
  readCopy,
  recallMissing,
  recallRemoved,
  rememberMissing,
  rememberRemoved,
  storedCopies,
} from "@/web/inbox/state/draft-copies";
import type { LocalCopy, MissingFile } from "@/web/inbox/state/draft-copies";
import { openNews } from "@/web/inbox/state/draft-news";
import type { DraftNews } from "@/web/inbox/state/draft-news";
import type { Submitted } from "@/web/inbox/state/outcome";
import { useUI } from "@/web/inbox/state/ui";

const LOCAL_MS = 250;
const SAVE_MS = 1200;
const RETRY_MS = 10_000;
export const MAX_ATTACHMENTS = 25 * 1024 * 1024;

/** A file the writer gave this draft that isn't among its attachments. */
export interface PendingFile {
  /** Becomes the attachment's uuid. */
  readonly id: string;
  readonly name: string;
  readonly size: number;
  /**
   * `unknown`: the upload got no answer, and the server couldn't be asked yet. `removing`: the writer
   * removed it, attached or not, and the server hasn't confirmed that.
   */
  readonly status: "uploading" | "failed" | "unknown" | "removing";
  /** 0 to 1. */
  readonly progress: number;
  readonly reason: string;
  /** This window still has the file, so it needn't be chosen again. */
  readonly canRetry: boolean;
}

/** An upload on its way. */
interface Flight {
  readonly file: File;
  readonly controller: AbortController;
  /** 0 to 1. */
  progress: number;
  /** Set before the request leaves, so the server may have the file whatever became of it. */
  isAsked: boolean;
  /** The writer gave it up. */
  isDropped: boolean;
}

/** What was known when the server was asked for the draft. */
interface Mark {
  readonly changes: number;
  /** Lost uploads that its answer settles. */
  readonly unknown: ReadonlySet<string>;
}

/** "adopted": nothing is saved yet, but the next try names the revision the server has now. */
type SaveResult = "saved" | "adopted" | "stopped";

export type SaveState = "saved" | "unsaved" | "saving" | "offline" | "retrying" | "refused";

/** What became of the last click on Send. The header, the notice and the toasts all go by this. */
export type SendState =
  | "idle"
  | "sending"
  /** The answer got lost, so the server may have sent it. */
  | "unknown"
  /** Certain: the server refused it, still has the draft, or was never asked. */
  | "notSent";

export interface DraftState {
  readonly phase: "loading" | "ready" | "gone" | "error";
  readonly fields: DraftFields;
  readonly replyTo: string | null;
  readonly forward: string | null;
  readonly attachments: ReadonlyArray<Attachment>;
  /** Each is attached, tried again or given up by the writer before the draft is sent. */
  readonly pending: ReadonlyArray<PendingFile>;
  readonly save: SaveState;
  readonly saveError: string;
  /** A forward of a deleted message: it can be neither saved nor sent, with or without files. */
  readonly isOriginalGone: boolean;
  /** Another window's version, or `gone` when it was submitted or deleted there. */
  readonly conflict: Draft | "gone" | null;
  /** What became of a draft that is gone: another version was submitted, or it was deleted. */
  readonly submitted: Submitted;
  readonly send: SendState;
  /** On its way to another project. */
  readonly isMoving: boolean;
  /** False when this device has no room for a copy, so only the server keeps the draft. */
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
  pending: [],
  save: "saved",
  saveError: "",
  isOriginalGone: false,
  conflict: null,
  submitted: null,
  send: "idle",
  isMoving: false,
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
  // Pairs and not the objects, whose keys can come in any order.
  const people = [to, cc, bcc].map((list) => list.map(({ name, address }) => [name, address]));
  const content = JSON.stringify([mailbox, from, people, subject, canonicalHtml(html)]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

const idsOf = (files: ReadonlyArray<Attachment>) => files.map((file) => file.uuid);

/** What became of a draft whose composer closed. */
export type Closed =
  /** Nothing to tell: it was never used, was sent or deleted, or is open again. */
  | "nothing"
  /** An unused one that stays, because someone changed it elsewhere. */
  | "changed"
  /** It was being sent, and the answer got lost. */
  | "unsure"
  | {
      readonly isSaved: boolean;
      readonly isNotSent: boolean;
      readonly lost: ReadonlyArray<string>;
      /** Files that may or may not be attached. */
      readonly unknown: ReadonlyArray<string>;
      /** Files that may or may not be removed. */
      readonly removing: ReadonlyArray<string>;
    };

/** What was on the screen at a click on Send or Delete: files by id, with their names. */
export interface Seen {
  readonly files: ReadonlyMap<string, string>;
  /** On their way. A send needs them attached, or given up by the writer. */
  readonly uploads: ReadonlyMap<string, string>;
  /** The writer chose to send without these, so they are removed first. */
  readonly without: ReadonlyMap<string, string>;
  readonly conflict: DraftState["conflict"];
}

export interface Moved {
  readonly draft: ItemRef;
  /** "gone" when the server had no draft any more: deleted elsewhere, or sent. */
  readonly source: "deleted" | "kept" | "gone";
}

/** Certain: the message that went out, or that none did. */
interface LookedUp {
  readonly message: Message | null;
}

export class DraftSession {
  #state: DraftState = initial;
  #listeners = new Set<() => void>();
  #copyKey: string;
  #release: Promise<(() => void) | null> | undefined;
  #loading: Promise<void>;
  #revision: number | null = null;
  /** Whether the server can have the draft, whatever text this window goes on from. */
  #mayExist = false;
  /** Whether anything was typed, attached or removed. */
  #touched = false;
  #isDirty = false;
  #changedAt = new Date().toISOString();
  /** What this window's own POST made, as proof that an unused draft is still only that. */
  #made: DraftSend | null = null;
  /** `contentKey` of what the server last answered, and of every save since, answered or not. */
  #known = new Set<string>();
  #saving: Promise<void> | null = null;
  #localTimer: ReturnType<typeof setTimeout> | undefined;
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** The server's list, also of files being removed. */
  #attached: ReadonlyArray<Attachment> = [];
  #flights = new Map<string, Flight>();
  /** Files that can be uploaded again. */
  #picked = new Map<string, File>();
  /** Files that were uploaded again, so other windows can list them, and remove them there. */
  #retried = new Set<string>();
  /** Null when this browser has no way to tell the draft's other windows. */
  #news: DraftNews | null;
  /**
   * Removals that other windows told. They stay out of storage: the news can arrive after the server
   * confirmed one, and a note of it then would bring it back everywhere.
   */
  #heard = new Map<string, MissingFile>();
  /** All that were told so far, confirmed or not. */
  #removedElsewhere = new Set<string>();
  /** Requests for that on their way. */
  #removals = new Map<string, Promise<void>>();
  /** What the writer removed in this window. */
  #removed = new Set<string>();
  /** Uploads and removals on their way. */
  #fileWork = new Set<Promise<void>>();
  /** Goes up when one of them ends, so a list of files read before that isn't shown. */
  #fileChanges = 0;
  #checkTimer: ReturnType<typeof setTimeout> | undefined;
  /** The error that the connection settles. */
  #offlineError = "";
  /** The error that a change of the files settles. */
  #fileError = "";
  /** The removals that error is about. */
  #fileErrorIds: ReadonlyArray<string> = [];
  /** From a send request until an answer that rules out that it was sent. */
  #mayBeSent = false;
  #wake: () => void = () => undefined;
  #isLeaving = false;
  #isClosed = false;

  constructor(
    readonly ref: ItemRef,
    start?: LocalCopy,
  ) {
    this.#copyKey = newCopyKey(ref);
    this.#show();
    this.#news = openNews(
      ref,
      () => this.#missing().filter((file) => file.isUnwanted),
      this.#onRemovedElsewhere,
    );
    window.addEventListener("pagehide", this.#onPageHide);
    window.addEventListener("storage", this.#onStorage);
    window.addEventListener("online", this.#onOnline);
    if (start) {
      this.#release = claim(this.#copyKey);
      this.#restore(start);
      this.#writeCopy();
    }
    this.#loading = (start ? this.save() : this.#load()).then(() => this.settleFiles());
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

  readonly #onPageHide = (event: PageTransitionEvent): void => {
    this.keepLocally();
    if (!event.persisted) {
      for (const [id, flight] of this.#flights) {
        if (!flight.isDropped) {
          this.#keepMissing(id, flight.file, flight.isAsked);
        }
      }
      // At once, so a reloaded page finds the copy free.
      this.#unlock();
    }
  };

  /** Another window attached a missing file, decided about one, or failed to attach one. */
  readonly #onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key.startsWith(missingPrefix(this.ref))) {
      this.#show();
      this.lookForFiles();
    }
  };

  /** The writer's removal counts here at once, whether or not that window could store it. */
  readonly #onRemovedElsewhere = (file: MissingFile): void => {
    if (!this.#isClosed) {
      this.#heard.set(file.id, file);
      this.#removedElsewhere.add(file.id);
      this.#show();
      this.#track(this.#removeUnwanted());
    }
  };

  readonly #onOnline = (): void => {
    this.#clearOfflineError();
    if (this.#isDirty && (this.#state.save === "offline" || this.#state.save === "retrying")) {
      void this.save();
    }
    this.settleFiles();
  };

  /** A file on its way exists only in this window. */
  isUploading(): boolean {
    return this.#flights.size > 0;
  }

  async #load(): Promise<void> {
    const copy = await this.#adoptLeftover();
    if (copy) {
      this.#restore(copy);
      await this.save();
      return;
    }
    this.#release ??= claim(this.#copyKey);
    try {
      const mark = this.#mark();
      const draft = await api.openDraft(this.ref.slug, this.ref.uuid);
      this.#showFiles(draft, mark);
      await this.#take(draft);
    } catch (error) {
      const isWaiting = storedCopies().some(
        ({ ref, copy }) => nameOf(ref) === nameOf(this.ref) && copy.revision === null,
      );
      if (hasStatus(error, 404) && isWaiting) {
        this.#set({
          phase: "error",
          error: "It's open in another window and isn't saved yet. Go on writing there.",
        });
        return;
      }
      this.#set(
        hasStatus(error, 404)
          ? { phase: "gone", submitted: await this.#askWhatBecameOfIt() }
          : { phase: "error", error: errorText(error) },
      );
    }
  }

  retryLoad(): void {
    this.#set({ phase: "loading", error: "" });
    this.#loading = this.#load().then(() => this.settleFiles());
  }

  /** Goes on with the newest copy a closed editor left. Older ones wait for the next time. */
  async #adoptLeftover(): Promise<LocalCopy | null> {
    const found = (await leftovers()).filter(({ ref }) => nameOf(ref) === nameOf(this.ref));
    for (const { key } of found) {
      const release = await claim(key);
      const copy = readCopy(key);
      if (release && copy) {
        this.#copyKey = key;
        this.#release = Promise.resolve(release);
        return copy;
      }
      release?.();
    }
    return null;
  }

  #restore(copy: LocalCopy): void {
    this.#revision = copy.revision;
    this.#mayExist = copy.may_exist;
    this.#touched = copy.touched;
    this.#changedAt = copy.changed_at;
    this.#known = new Set(copy.known);
    // The server copies the original's files when it makes a forward, so that doesn't wait.
    this.#isDirty = copy.touched || copy.may_exist || copy.forward_message !== null;
    this.#attached = copy.attachments;
    this.#set({
      phase: "ready",
      fields: copy.fields,
      replyTo: copy.reply_to_message,
      forward: copy.forward_message,
      save: this.#touched ? "unsaved" : "saved",
    });
    this.#show();
  }

  /** Puts the server's text on the screen. */
  async #take(draft: Draft): Promise<void> {
    this.#known = new Set([await contentKey(draft)]);
    this.#revision = draft.revision;
    this.#mayExist = true;
    this.#touched = true;
    this.#isDirty = false;
    this.#set({
      phase: "ready",
      fields: fieldsOf(draft),
      replyTo: draft.reply_to_message,
      forward: draft.forward_message,
      save: "saved",
      conflict: null,
      send: "idle",
      epoch: this.#state.epoch + 1,
    });
  }

  change(change: Partial<DraftFields>): void {
    this.#touched = true;
    this.#changedAt = new Date().toISOString();
    this.#isDirty = true;
    const { fields, save } = this.#state;
    this.#set({
      fields: { ...fields, ...change },
      error: "",
      send: "idle",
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

  /** Writes what the server doesn't have yet to this device. */
  keepLocally(): void {
    clearTimeout(this.#localTimer);
    if (this.#isDirty && !this.#isClosed) {
      this.#writeCopy();
    }
  }

  #writeCopy(): void {
    const { fields, replyTo, forward } = this.#state;
    const copy: LocalCopy = {
      fields,
      revision: this.#revision,
      may_exist: this.#mayExist,
      reply_to_message: replyTo,
      forward_message: forward,
      touched: this.#touched,
      changed_at: this.#changedAt,
      attachments: this.#attached,
      known: [...this.#known],
    };
    remember(this.#copyKey, JSON.stringify(copy));
  }

  #forgetCopy(): void {
    clearTimeout(this.#localTimer);
    forget(this.#copyKey);
  }

  /** Saves until the server has everything typed so far, or can't. */
  save(): Promise<void> {
    clearTimeout(this.#saveTimer);
    const isFirst = this.#revision === null;
    this.#saving ??= this.#saveAll().finally(() => {
      this.#saving = null;
      if (isFirst) {
        this.#track(this.#removeUnwanted());
      }
    });
    return this.#saving;
  }

  async #saveAll(): Promise<void> {
    // The server raises revisions by itself, so one round takes over one such revision.
    let canAdopt = true;
    let result: SaveResult = "saved";
    while (this.#isDirty && result !== "stopped" && !this.#state.conflict && !this.#isClosed) {
      result = await this.#saveOnce(canAdopt);
      canAdopt &&= result !== "adopted";
    }
  }

  async #saveOnce(canAdopt: boolean): Promise<SaveResult> {
    const { fields } = this.#state;
    if (!navigator.onLine) {
      this.#writeCopy();
      this.#retryLater(new ApiError(0, "No connection"));
      return "stopped";
    }
    this.#isDirty = false;
    this.#set({ save: "saving", saveError: "" });
    try {
      const isSaved = await this.#put(fields);
      this.#isDirty ||= !isSaved;
      this.#set({ save: this.#isDirty ? "unsaved" : "saved" });
      if (!this.#isDirty) {
        this.#forgetCopy();
        this.#clearOfflineError();
      }
      return isSaved ? "saved" : "stopped";
    } catch (error) {
      this.#isDirty = true;
      return (await this.#saveFailed(error, canAdopt)) ? "adopted" : "stopped";
    }
  }

  /** One POST or PUT. False when the server's draft is someone else's text. */
  async #put(fields: DraftFields): Promise<boolean> {
    const { slug, uuid } = this.ref;
    const revision = this.#revision;
    const isUnclear = revision === null && this.#mayExist;
    this.#known.add(await contentKey(fields));
    this.#mayExist = true;
    this.#writeCopy();
    const mark = this.#mark();
    let draft: Draft;
    if (revision === null) {
      draft = await api.createDraft(slug, {
        ...fields,
        uuid,
        reply_to_message: this.#state.replyTo ?? undefined,
        forward_message: this.#state.forward ?? undefined,
      });
      if (!isUnclear) {
        this.#made = { revision: draft.revision, attachments: idsOf(draft.attachments) };
      }
    } else {
      draft = await api.updateDraft(slug, uuid, { ...fields, revision });
    }
    this.#showFiles(draft, mark);
    if (isUnclear) {
      // A repeated POST answers the draft as it is now, which may be another device's work.
      if (!(await this.#isKnown(draft))) {
        this.#set({ conflict: draft });
        return false;
      }
      this.#isDirty = true;
    }
    this.#revision = draft.revision;
    this.#known = new Set([await contentKey(draft)]);
    return true;
  }

  /** Whether the save can be repeated at once. */
  async #saveFailed(error: unknown, canAdopt: boolean): Promise<boolean> {
    if (hasStatus(error, 404) && this.#revision === null) {
      return this.#notCreated(error);
    }
    if (hasStatus(error, 409) || hasStatus(error, 404)) {
      return this.#saveAgain(canAdopt);
    }
    if (
      isOffline(error) ||
      (error instanceof ApiError && (error.status === 429 || error.status >= 500))
    ) {
      this.#retryLater(error);
    } else {
      this.#refused(errorText(error));
    }
    return false;
  }

  #refused(reason: string): void {
    this.#writeCopy();
    this.#set({
      save: "refused",
      saveError: isStorageWorking()
        ? `${sentence(reason)} What you wrote is kept on this device.`
        : reason,
    });
  }

  /** After a 404 to the first save: the draft was submitted, or the message it answers is gone. */
  async #notCreated(error: unknown): Promise<boolean> {
    const submitted = await this.#askWhatBecameOfIt();
    const { replyTo, forward } = this.#state;
    if (submitted === null) {
      this.#retryLater(null);
    } else if (submitted !== "deleted") {
      this.#isGone(submitted);
    } else if (active() && (replyTo || forward)) {
      this.#set({ isOriginalGone: true });
      this.#refused("The original message is unavailable. This draft cannot be saved or sent.");
    } else if (replyTo) {
      this.#set({
        replyTo: null,
        error: "The message you're replying to was deleted. This goes on as a new message.",
      });
      return true;
    } else {
      this.#set({ isOriginalGone: forward !== null });
      this.#refused(
        forward
          ? "The message you're forwarding was deleted, so its files can't be sent. Copy your text to a new message."
          : errorText(error),
      );
    }
    return false;
  }

  #retryLater(error: unknown): void {
    this.#set({ save: isOffline(error) ? "offline" : "retrying" });
    this.#schedule(RETRY_MS);
  }

  /** Whether the save can be repeated at once after a 409 or 404. */
  async #saveAgain(canAdopt: boolean): Promise<boolean> {
    try {
      if (!(await this.#recheck())) {
        this.#set({ save: "unsaved" });
      } else if (canAdopt) {
        return true;
      } else {
        this.#retryLater(null);
      }
    } catch (error) {
      if (hasStatus(error, 404)) {
        this.#isGone(await this.#askWhatBecameOfIt());
      } else {
        this.#retryLater(error);
      }
    }
    return false;
  }

  /** Whether a draft says what this editor knows the server to have, or what the screen shows. */
  async #isKnown(draft: DraftFields): Promise<boolean> {
    const key = await contentKey(draft);
    return this.#known.has(key) || key === (await contentKey(this.#state.fields));
  }

  /**
   * Reads the server's draft and shows its files. Its revision is taken over when the text is known
   * here, since the server raises revisions by itself too; other text becomes the question.
   */
  async #recheck(): Promise<boolean> {
    const mark = this.#mark();
    const theirs = await api.draft(this.ref.slug, this.ref.uuid);
    this.#showFiles(theirs, mark);
    if (await this.#isKnown(theirs)) {
      // Only a save of this window makes the server's text exactly the one on the screen.
      this.#isDirty ||= this.#revision !== theirs.revision;
      this.#revision = theirs.revision;
      return true;
    }
    this.#set({ conflict: theirs });
    return false;
  }

  /** Answers the question with the text on the screen, over exactly the version that was shown. */
  async keepMine(): Promise<void> {
    const { conflict } = this.#state;
    if (conflict && conflict !== "gone") {
      this.#revision = conflict.revision;
      this.#isDirty = true;
      this.#set({ conflict: null, send: "idle" });
      await this.save();
    }
  }

  async takeTheirs(): Promise<void> {
    const { conflict } = this.#state;
    if (conflict && conflict !== "gone") {
      await this.#take(conflict);
      this.#forgetCopy();
    }
  }

  /** The files that would be gone if this draft went on as a new one. */
  lostFiles(): ReadonlyArray<NamedFile> {
    const { attachments, pending } = this.#state;
    return namedFiles({
      attachments,
      pending: pending.filter((file) => file.status !== "removing"),
    });
  }

  /** A file's name, with what tells it from another one of that name. */
  #titleOf(id: string): string {
    return labelFiles(namedFiles(this.#state)).get(id)?.title ?? "";
  }

  /**
   * Answers the question about a deleted draft: its text goes on in a new one, without files. Null
   * when the list of files can't outlive the window: the writer then has to decide about them first.
   */
  keepText(isWithoutFiles: boolean): ItemRef | null {
    const { fields, replyTo } = this.#state;
    const ref = newDraft(this.ref.slug);
    if (!isWithoutFiles && !handMissing(ref, this.lostFiles())) {
      return null;
    }
    startDraft(ref, fields, {
      touched: true,
      replyTo: replyTo ?? undefined,
      forward: active() ? (this.#state.forward ?? undefined) : undefined,
    });
    this.dropText();
    return ref;
  }

  /** Lets go of what is only here. The server isn't asked for anything. */
  dropText(isDraftGone = true): void {
    this.#forgetCopy();
    if (isDraftGone) {
      forgetAllFiles(this.ref);
    }
    this.#set({ pending: [] });
    this.#stop();
  }

  /**
   * Shows the files: the server's list, and beside it every file that isn't in it. Failed and lost
   * ones are kept on this device, where other windows add to them and settle them too.
   */
  #show(): void {
    if (this.#isClosed) {
      return;
    }
    const removed = recallRemoved(this.ref);
    this.#attached = this.#attached.filter((file) => !removed.has(file.uuid));
    if (this.#fileErrorIds.some((id) => removed.has(id))) {
      this.#clearFileError();
    }
    const stored = this.#missing();
    const unwanted = new Set(stored.flatMap((file) => (file.isUnwanted ? [file.id] : [])));
    const isAttached = (id: string) => this.#attached.some((file) => file.uuid === id);
    const missing = stored
      .filter(({ id }) => unwanted.has(id) || (!isAttached(id) && !this.#flights.has(id)))
      .map(({ id, name, size, isUnknown, isUnwanted, reason }) => ({
        id,
        name,
        size,
        status: isUnwanted
          ? ("removing" as const)
          : isUnknown
            ? ("unknown" as const)
            : ("failed" as const),
        progress: 0,
        reason,
        canRetry: this.#picked.has(id),
      }));
    const uploading = [...this.#flights].flatMap(([id, { file, progress, isDropped }]) =>
      isDropped || unwanted.has(id) || isAttached(id)
        ? []
        : [
            {
              id,
              name: file.name,
              size: file.size,
              status: "uploading" as const,
              progress,
              reason: "",
              canRetry: false,
            },
          ],
    );
    this.#set({
      attachments: this.#attached.filter((file) => !unwanted.has(file.uuid)),
      pending: [...missing, ...uploading],
    });
    clearTimeout(this.#checkTimer);
    if (missing.some((file) => file.status !== "failed")) {
      this.#checkTimer = setTimeout(() => this.settleFiles(), RETRY_MS);
    }
  }

  /** What this device and the draft's other windows know to be missing. */
  #missing(): ReadonlyArray<MissingFile> {
    const removed = recallRemoved(this.ref);
    const heard = [...this.#heard.values()].filter(({ id }) => !removed.has(id));
    return [...recallMissing(this.ref).filter(({ id }) => !this.#heard.has(id)), ...heard];
  }

  #stored(id: string): MissingFile | undefined {
    return this.#missing().find((file) => file.id === id);
  }

  /** Unless the writer removed it, here or in another window. */
  #keepMissing(id: string, { name, size }: File, isUnknown: boolean, reason = ""): void {
    if (!this.#stored(id)?.isUnwanted && !recallRemoved(this.ref).has(id)) {
      rememberMissing(this.ref, { id, name, size, isUnknown, reason, isUnwanted: false });
    }
  }

  #forgetFile(id: string): void {
    forgetMissing(this.ref, id);
    this.#heard.delete(id);
    this.#picked.delete(id);
    this.#clearFileError();
  }

  #setFileError(error: string, removals: ReadonlyArray<string> = []): void {
    this.#fileError = error;
    this.#fileErrorIds = removals;
    this.#set({ error });
  }

  #setOfflineError(error: string): void {
    this.#offlineError = error;
    this.#set({ error });
  }

  #clearOfflineError(): void {
    if (this.#state.error && this.#state.error === this.#offlineError) {
      this.#set({ error: "" });
    }
  }

  #clearFileError(): void {
    if (this.#state.error && this.#state.error === this.#fileError) {
      this.#set({ error: "" });
    }
  }

  #mark(): Mark {
    const unknown = recallMissing(this.ref).filter((file) => file.isUnknown);
    return { changes: this.#fileChanges, unknown: new Set(unknown.map((file) => file.id)) };
  }

  /** Takes over the draft's files as the server has them, unless our own work on them ended meanwhile. */
  #showFiles({ attachments }: Draft, { changes, unknown }: Mark): void {
    if (changes !== this.#fileChanges) {
      this.lookForFiles();
      return;
    }
    this.#attached = attachments;
    const here = new Set(idsOf(attachments));
    for (const file of this.#missing()) {
      if (file.isUnwanted) {
        // Only the answer to a removal settles it: an upload can still be on its way there.
      } else if (here.has(file.id)) {
        this.#forgetFile(file.id);
      } else if (unknown.has(file.id)) {
        rememberMissing(this.ref, { ...file, isUnknown: false });
      }
    }
    this.#show();
  }

  /** Asks the server which files the draft has. False without an answer, and when it is gone. */
  async #readFiles(): Promise<boolean> {
    try {
      let mark = this.#mark();
      let draft = await api.draft(this.ref.slug, this.ref.uuid);
      while (mark.changes !== this.#fileChanges) {
        mark = this.#mark();
        draft = await api.draft(this.ref.slug, this.ref.uuid);
      }
      if (!this.#isClosed) {
        this.#showFiles(draft, mark);
      }
      return !this.#isClosed;
    } catch (error) {
      if (hasStatus(error, 404)) {
        await this.#findGone();
      }
      return false;
    }
  }

  /** The server says it has no such draft. While a send is out, that one's answer says why. */
  async #findGone(): Promise<void> {
    if (this.#state.conflict !== "gone" && !this.#mayBeSent && !this.#isClosed) {
      this.#isGone(await this.#askWhatBecameOfIt());
    }
  }

  lookForFiles(): void {
    if (this.#revision !== null && this.#state.conflict !== "gone" && !this.#isClosed) {
      this.#track(this.#readFiles());
    }
  }

  /** Asks the server about everything that isn't certain, and again for removals it didn't confirm. */
  settleFiles(): void {
    if (this.#state.pending.some((file) => file.status === "unknown")) {
      this.lookForFiles();
    }
    this.#track(this.#removeUnwanted());
  }

  /** Follows work on a file until it is over, so nothing is sent before that. */
  #track(work: Promise<unknown>): void {
    const followed = work
      .then(() => undefined)
      .finally(() => {
        this.#fileWork.delete(followed);
      });
    this.#fileWork.add(followed);
  }

  async #filesAreDone(): Promise<void> {
    while (this.#fileWork.size > 0) {
      await Promise.all(this.#fileWork);
    }
  }

  /**
   * `instead` names a missing file that the first of these takes the place of. False, and nothing is
   * added, while the draft is being sent or moved, and once it is gone.
   */
  addFiles(files: ReadonlyArray<File>, instead: string | null = null): boolean {
    if (this.#isBusy() || this.#state.conflict === "gone") {
      return false;
    }
    this.#touched ||= files.length > 0;
    if (instead && files.length > 0) {
      this.removeFile(instead);
    }
    for (const file of files) {
      this.#start(newFileId(), file);
    }
    return true;
  }

  /**
   * The same file under the same id, so it can't be there twice. Until it is attached it stays on the
   * list of missing files, for the other windows.
   */
  retryFile(id: string): void {
    const file = this.#picked.get(id);
    if (file && !this.#isBusy()) {
      this.#clearFileError();
      this.#retried.add(id);
      this.#start(id, file);
      if (!this.#flights.has(id)) {
        this.#setFileError(`${file.name} is still too big. Attachments can be 25 MB together.`);
      }
    }
  }

  #start(id: string, file: File): void {
    const { attachments, pending } = this.#state;
    const uploading = pending.filter((item) => item.status === "uploading");
    this.#picked.set(id, file);
    if (totalSize([...attachments, ...uploading]) + file.size > MAX_ATTACHMENTS) {
      this.#keepMissing(id, file, false, TOO_BIG);
      if (this.#revision === null) {
        this.#isDirty = true;
        void this.save();
      }
    } else {
      const controller = new AbortController();
      const flight = { file, controller, progress: 0, isAsked: false, isDropped: false };
      this.#flights.set(id, flight);
      this.#track(this.#upload(id, flight));
    }
    this.#show();
  }

  async #upload(id: string, flight: Flight): Promise<void> {
    let isDraftGone = false;
    try {
      if (this.#revision === null) {
        this.#isDirty = true;
        await this.save();
      }
      if (this.#revision === null) {
        throw new ApiError(this.#state.save === "offline" ? 0 : 400, "Not attached");
      }
      if (!navigator.onLine) {
        throw new ApiError(0, "No connection");
      }
      if (!flight.isDropped) {
        flight.isAsked = true;
        const attachment = await api.upload(
          this.ref.slug,
          this.ref.uuid,
          id,
          flight.file,
          (progress) => {
            flight.progress = progress;
            this.#show();
          },
          flight.controller.signal,
          this.#revision,
        );
        this.#attached = [...this.#attached.filter((file) => file.uuid !== id), attachment];
        if (!this.#stored(id)?.isUnwanted) {
          this.#forgetFile(id);
        }
      }
    } catch (error) {
      if (!this.#isClosed && (!flight.isDropped || flight.isAsked)) {
        this.#uploadFailed(id, flight, error);
      }
      isDraftGone = hasStatus(error, 404);
    }
    this.#flights.delete(id);
    this.#fileChanges++;
    this.#show();
    await this.#removeUnwanted();
    if (isDraftGone) {
      await this.#findGone();
    } else if (this.#state.pending.some((file) => file.status === "unknown")) {
      await this.#readFiles();
    }
  }

  /** Without an answer the server may have the file, so nothing is said about it before asking. */
  #uploadFailed(id: string, { file, isAsked, controller }: Flight, error: unknown): void {
    if (hasStatus(error, 409)) {
      // The writer removed it in another window, which ends its id.
      if (!this.#stored(id)?.isUnwanted) {
        this.#forgetFile(id);
        this.#setFileError(`${file.name} was removed in another window.`);
      }
      return;
    }
    const isRefused = error instanceof ApiError && error.status > 0 && error.status < 500;
    const reason = controller.signal.aborted
      ? "Not attached"
      : isOffline(error)
        ? "No connection"
        : errorText(error);
    this.#keepMissing(id, file, isAsked && !isRefused, reason);
  }

  /** The writer doesn't want this file, attached or not. An upload can be given up during a send. */
  removeFile(id: string): void {
    const flight = this.#flights.get(id);
    if (!flight && this.#isBusy()) {
      return;
    }
    this.#touched ||= !flight && this.#attached.some((file) => file.uuid === id);
    if (flight) {
      flight.isDropped = true;
    }
    if (!this.#isBusy()) {
      this.#set({ send: "idle" });
    }
    this.#dontWant(id, flight);
    flight?.controller.abort();
    this.#show();
    if (!flight) {
      this.#track(this.#removeUnwanted());
    }
  }

  /**
   * Notes that the writer doesn't want a file. That holds until the server confirms it, also after a
   * reload and in other windows: the file is never shown as attached again, and no send leaves. It
   * doesn't depend on what is known here, since another window can be uploading the file. Until
   * the first save leaves, no other window can have this draft, so it is settled here.
   */
  #dontWant(id: string, flight?: Flight): void {
    const attached = this.#attached.find((file) => file.uuid === id);
    const stored = this.#stored(id);
    this.#removed.add(id);
    if (!this.#mayExist) {
      this.#forgetFile(id);
      return;
    }
    const removed: MissingFile = {
      id,
      name: attached?.filename ?? flight?.file.name ?? stored?.name ?? "",
      size: attached?.size ?? flight?.file.size ?? stored?.size ?? 0,
      isUnknown: false,
      reason: "",
      isUnwanted: true,
    };
    rememberMissing(this.ref, removed);
    this.#news?.tell(removed);
  }

  /** Asks for every removal that isn't confirmed, except of uploads that are still ending here. */
  async #removeUnwanted(): Promise<void> {
    if (this.#state.conflict === "gone" || this.#isClosed) {
      return;
    }
    const unwanted = this.#missing().filter(
      (file) => file.isUnwanted && !this.#flights.has(file.id),
    );
    await Promise.all(unwanted.map((file) => this.#remove(file.id)));
  }

  #remove(id: string): Promise<void> {
    const removal =
      this.#removals.get(id) ?? this.#askToRemove(id).finally(() => this.#removals.delete(id));
    this.#removals.set(id, removal);
    return removal;
  }

  /** It can be repeated, and ends the id, so a file still on its way there doesn't turn up. */
  async #askToRemove(id: string): Promise<void> {
    const name = this.#titleOf(id);
    const isCreated = this.#revision !== null || this.#state.conflict !== null;
    try {
      if (!this.#state.isOriginalGone) {
        await api.removeAttachment(this.ref.slug, this.ref.uuid, id, this.#revision);
      }
      // Without the note, another window saw the draft end since.
      if (this.#stored(id)) {
        rememberRemoved(this.ref, id);
      }
      this.#attached = this.#attached.filter((file) => file.uuid !== id);
      this.#forgetFile(id);
      this.#show();
    } catch (error) {
      if (hasStatus(error, 404)) {
        if (isCreated) {
          await this.#findGone();
        } else if (this.#revision !== null) {
          // The first save arrived meanwhile.
          await this.#askToRemove(id);
        } else if (this.#state.save === "refused") {
          this.#forgetFile(id);
        }
        // Otherwise the first save can still arrive, so this is asked again.
        this.#show();
      } else if (!this.#isClosed) {
        const isRefused = error instanceof ApiError && error.status > 0 && error.status < 500;
        this.#setFileError(
          isRefused
            ? `${name} isn't removed yet. ${errorText(error)}`
            : `We don't know yet if ${name} was removed. We'll keep trying.`,
          [id],
        );
        this.#show();
      }
    }
  }

  #isBusy(): boolean {
    return this.#isAsking() || this.#state.isMoving;
  }

  #isAsking(): boolean {
    return this.#state.send === "sending" || this.#state.send === "unknown";
  }

  #notReached(what: string): string {
    const { save } = this.#state;
    const reason =
      save === "retrying" ? "the server is busy or had a problem" : "there's no connection";
    return `Not ${what}: ${reason}. ${isStorageWorking() ? "Your draft is safe on this device." : "Keep this window open."}`;
  }

  /** The writer looks at the draft and presses Send or Delete: this is what they mean. */
  look(isWithoutMissing = false): Seen {
    const { attachments, pending, conflict } = this.#state;
    const uploads = pending.filter((file) => file.status === "uploading");
    const missing = pending.filter(({ status }) => status === "failed" || status === "unknown");
    return {
      files: new Map(attachments.map((file) => [file.uuid, file.filename])),
      uploads: new Map(uploads.map((file) => [file.id, file.name])),
      without: new Map(isWithoutMissing ? missing.map((file) => [file.id, file.name]) : []),
      conflict,
    };
  }

  /**
   * Whether the files are the ones the writer saw, however they changed since: with a new draft, a
   * save's answer, another revision or another window. Says what is different.
   */
  #areFilesSeen(seen: Seen, what: "sent" | "deleted" | "moved"): boolean {
    const { attachments } = this.#state;
    const here = new Set(idsOf(attachments));
    const added = attachments.filter(
      ({ uuid }) => !seen.files.has(uuid) && (!seen.uploads.has(uuid) || this.#removed.has(uuid)),
    );
    const gone = [...seen.files, ...(what === "sent" ? seen.uploads : [])].flatMap(([id, name]) =>
      here.has(id) || this.#removed.has(id) ? [] : [{ id, name }],
    );
    const confirmed = recallRemoved(this.ref);
    const namesOf = (isElsewhere: boolean) =>
      gone
        .flatMap(({ id, name }) =>
          (this.#removedElsewhere.has(id) || confirmed.has(id)) === isElsewhere ? [name] : [],
        )
        .join(", ");
    const removed = namesOf(true);
    const lost = namesOf(false);
    if (added.length + gone.length === 0) {
      return true;
    }
    const unseen = added.map((file) => this.#titleOf(file.uuid)).join(", ");
    this.#setFileError(
      [
        `Not ${what} yet: check the files.`,
        ...(unseen ? [`You haven't seen: ${unseen}.`] : []),
        ...(removed ? [`Removed in another window: ${removed}.`] : []),
        ...(lost ? [`No longer attached: ${lost}.`] : []),
      ].join(" "),
    );
    return false;
  }

  /** The version this window knows, for the server to compare with its own. */
  #shown(): DraftSend {
    const { conflict } = this.#state;
    const revision = conflict && conflict !== "gone" ? conflict.revision : this.#revision;
    // A file being removed too. No send leaves with one, and deleting the draft deletes it.
    return { revision: revision ?? 0, attachments: idsOf(this.#attached) };
  }

  /**
   * Runs a request that names the revision and files on the screen. After a 409 it is repeated once
   * when only the revision changed. Null when the writer has to look again: the screen says at what.
   * `attempt` compares the files itself, each time.
   */
  async #confirmed<T>(attempt: () => Promise<T | null>): Promise<T | null> {
    try {
      return await attempt();
    } catch (error) {
      if (!hasStatus(error, 409)) {
        throw error;
      }
    }
    return (await this.#recheck()) ? attempt() : null;
  }

  /** Whether the server has everything that is on the screen. Says why not. */
  async #isSaved(what: string): Promise<boolean> {
    this.#isDirty ||= this.#revision === null;
    await this.save();
    if (!this.#isDirty && !this.#state.conflict) {
      return true;
    }
    const { conflict, save, saveError } = this.#state;
    if (conflict || save === "refused") {
      this.#set({ error: conflict ? "" : saveError });
    } else {
      this.#setOfflineError(this.#notReached(what));
    }
    return false;
  }

  /** Something on the screen stops the send before the server is asked. */
  refuseSend(): void {
    if (!this.#isBusy()) {
      this.#set({ send: "notSent" });
    }
  }

  /**
   * Sends what the writer saw, and answers once it is certain what became of it. Null when it stays a
   * draft: the screen says why.
   */
  async send(seen: Seen): Promise<Message | null> {
    if (this.#isBusy()) {
      return null;
    }
    this.#set({ send: "sending", error: "" });
    const message = await this.#sendSaved(seen);
    this.#mayBeSent = false;
    this.#set({ send: message ? "idle" : "notSent" });
    if (message) {
      this.dropText();
    }
    return message;
  }

  /**
   * What a send request says, or null when it can't leave: the screen says why. The only place that
   * approves files for a send. It never waits, and the request follows at once, so nothing changes in
   * between: every await before it can bring files or failures from another window.
   */
  #approved(seen: Seen): DraftSend | null {
    this.#show();
    const { error, conflict, pending } = this.#state;
    const removing = pending.flatMap((file) => (file.status === "removing" ? [file.id] : []));
    if (!error && !conflict && removing.length > 0) {
      const titles = removing.map((id) => this.#titleOf(id)).join(", ");
      this.#setFileError(`Not sent: still being removed: ${titles}.`, removing);
    }
    if (error || conflict || pending.length > 0 || !this.#areFilesSeen(seen, "sent")) {
      return null;
    }
    const unsure = this.#news ? [] : [...seen.uploads].filter(([id]) => this.#retried.has(id));
    if (unsure.length > 0) {
      const names = unsure.map(([, name]) => name).join(", ");
      this.#setFileError(
        `Not sent yet: this browser can't tell if ${names} was removed in another window. Check the files, then press Send again.`,
      );
      return null;
    }
    if (!navigator.onLine) {
      this.#setOfflineError(
        "Not sent: there's no connection. Your draft is saved. Press Send again when you're online.",
      );
      return null;
    }
    return this.#shown();
  }

  async #sendSaved(seen: Seen): Promise<Message | null> {
    if (!(await this.#isSaved("sent"))) {
      return null;
    }
    await this.#filesAreDone();
    if (!this.#state.error && !this.#state.conflict) {
      for (const id of seen.without.keys()) {
        this.#dontWant(id);
      }
    }
    await this.#removeUnwanted();
    let shown = this.#shown();
    try {
      const message = await this.#confirmed(async () => {
        if (this.#isDirty && !(await this.#isSaved("sent"))) {
          return null;
        }
        const approved = this.#approved(seen);
        if (!approved) {
          return null;
        }
        shown = approved;
        this.#mayBeSent = true;
        try {
          return await api.sendDraft(this.ref.slug, this.ref.uuid, shown);
        } catch (error) {
          this.#mayBeSent =
            !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
          throw error;
        }
      });
      return message && this.#ownOrGone(message, shown);
    } catch (error) {
      if (this.#mayBeSent) {
        return this.#findOut(shown, error);
      }
      if (hasStatus(error, 404)) {
        this.#isGone(await this.#askWhatBecameOfIt());
      } else {
        this.#set({ error: `Not sent. ${errorText(error)}` });
      }
      return null;
    }
  }

  /** The server has this text no more, or never had it: it is kept here until the writer decides. */
  #isGone(submitted: Submitted): void {
    this.#isDirty = true;
    this.#set({ conflict: "gone", submitted, save: "unsaved" });
    this.keepLocally();
  }

  /**
   * The message, when it is this window's version: the server submitted the revision that this
   * window's save returned, or that it opened and didn't change, with the files on the screen. A
   * second request for a draft answers what was submitted before, which can be another version.
   */
  #ownOrGone(message: Message, shown: DraftSend): Message | null {
    const files = new Set(shown.attachments);
    if (
      message.sent_revision === shown.revision &&
      message.attachments.length === files.size &&
      message.attachments.every((file) => files.has(file.uuid))
    ) {
      return message;
    }
    this.#isGone(message);
    return null;
  }

  /**
   * The message a draft that is no draft any more became. No draft has this revision, so the request
   * can't send anything.
   */
  async #askWhatBecameOfIt(): Promise<Submitted> {
    try {
      return await api.sendDraft(this.ref.slug, this.ref.uuid, { revision: 0, attachments: [] });
    } catch (error) {
      return hasStatus(error, 404) ? "deleted" : null;
    }
  }

  /** Looks until it is certain whether a send without an answer went out, or the composer closes. */
  async #findOut(shown: DraftSend, lost: unknown): Promise<Message | null> {
    this.#set({ send: "unknown" });
    let result = await this.#lookUp(shown, lost);
    while (!result && !this.#isClosed) {
      await this.#pause();
      result = this.#isClosed ? null : await this.#lookUp(shown, lost);
    }
    return result?.message ?? null;
  }

  /**
   * Saves the same text again. If that works, the server still had the draft, and its new revision
   * makes it refuse the lost request should that arrive late. Null when there is still no answer.
   */
  async #lookUp(shown: DraftSend, lost: unknown): Promise<LookedUp | null> {
    let isDraft: boolean | null;
    try {
      const draft = await api.updateDraft(this.ref.slug, this.ref.uuid, {
        ...this.#state.fields,
        revision: shown.revision,
      });
      this.#revision = draft.revision;
      this.#known = new Set([await contentKey(draft)]);
      isDraft = true;
    } catch (error) {
      isDraft = hasStatus(error, 404)
        ? false
        : hasStatus(error, 409)
          ? await this.#isStillDraft()
          : null;
    }
    if (isDraft === null) {
      return null;
    }
    if (isDraft) {
      return this.#notTaken(lost);
    }
    const submitted = await this.#askWhatBecameOfIt();
    if (submitted === "deleted") {
      this.#isGone(submitted);
      return { message: null };
    }
    return submitted && { message: this.#ownOrGone(submitted, shown) };
  }

  /** Null without an answer. */
  async #isStillDraft(): Promise<boolean | null> {
    try {
      await this.#recheck();
      return true;
    } catch (error) {
      return hasStatus(error, 404) ? false : null;
    }
  }

  #notTaken(lost: unknown): LookedUp {
    if (!this.#state.conflict) {
      this.#set({
        error: isOffline(lost)
          ? "Not sent: the connection dropped before the server took your message. Press Send again."
          : `Not sent. ${errorText(lost)}`,
      });
    }
    return { message: null };
  }

  /** Until the next look: some time, the connection, or `checkNow`. */
  #pause(): Promise<void> {
    return new Promise((resolve) => {
      const go = () => {
        clearTimeout(timer);
        window.removeEventListener("online", go);
        resolve();
      };
      const timer = setTimeout(go, RETRY_MS);
      window.addEventListener("online", go);
      this.#wake = go;
    });
  }

  checkNow(): void {
    this.#wake();
  }

  #delete(seen: Seen): Promise<boolean | null> {
    return this.#confirmed(async () => {
      if (!this.#areFilesSeen(seen, "deleted")) {
        return null;
      }
      await api.deleteDraft(this.ref.slug, this.ref.uuid, this.#shown());
      return true;
    });
  }

  /**
   * Deletes the draft the writer saw. "gone" when the server had it and has it no more: deleted
   * before, or sent. "absent" when it is unclear whether it ever got there. Null when it stays: the
   * screen says why.
   */
  async discard(seen: Seen): Promise<"deleted" | "gone" | "absent" | null> {
    for (const { controller } of this.#flights.values()) {
      controller.abort();
    }
    clearTimeout(this.#saveTimer);
    this.#set({ error: "", send: "idle" });
    await this.#saving;
    await this.#filesAreDone();
    const isExpected = this.#revision !== null;
    let result: "deleted" | "gone" | "absent" | null = null;
    try {
      if (this.#state.conflict === "gone") {
        result = "gone";
      } else if (!isExpected && !this.#mayExist) {
        result = "deleted";
      } else if (this.#state.conflict === seen.conflict) {
        const isRead = isExpected || this.#state.conflict !== null || (await this.#recheck());
        result = isRead && (await this.#delete(seen)) ? "deleted" : null;
      }
    } catch (error) {
      if (hasStatus(error, 404)) {
        result = isExpected ? "gone" : "absent";
      } else {
        this.#set({ error: `The draft wasn't deleted. ${errorText(error)}` });
      }
    }
    if (result) {
      this.dropText();
    } else if (this.#isDirty) {
      this.#schedule(SAVE_MS);
    }
    return result;
  }

  /**
   * Goes on in another project, since each keeps its own drafts. The draft here is deleted once the
   * new one is on the server, and only as it was on the screen. Null when nothing moved.
   */
  async move(slug: string, sender: Pick<DraftFields, "mailbox" | "from">): Promise<Moved | null> {
    if (this.#isBusy()) {
      return null;
    }
    const draft = newDraft(slug);
    this.#show();
    const missing = this.#state.pending.filter((file) => file.status !== "removing");
    if (!handMissing(draft, missing)) {
      this.#set({ error: "Not moved: decide about the missing files first." });
      return null;
    }
    if (this.#revision === null && !this.#mayExist) {
      startDraft(draft, { ...this.#state.fields, ...sender }, { touched: this.#touched });
      this.dropText();
      return { draft, source: "deleted" };
    }
    const seen = this.look();
    this.#set({ isMoving: true, error: "", send: "idle" });
    let moved: Moved | null = null;
    try {
      if (!(await this.#isSaved("moved")) || !this.#areFilesSeen(seen, "moved")) {
        return null;
      }
      const shown = this.#shown();
      await api.createDraft(slug, { ...this.#state.fields, ...sender, uuid: draft.uuid });
      // Asked once: whatever changed there since, both drafts stay.
      const source = await api.deleteDraft(this.ref.slug, this.ref.uuid, shown).then(
        () => "deleted" as const,
        (error: unknown) => (hasStatus(error, 404) ? ("gone" as const) : ("kept" as const)),
      );
      moved = { draft, source };
      this.dropText(source !== "kept");
    } catch (error) {
      this.#set({ error: `Not moved. ${errorText(error)}` });
    } finally {
      this.#set({ isMoving: false });
      if (!moved) {
        forgetAllFiles(draft);
      }
    }
    return moved;
  }

  /** Whether nothing was written, attached or removed. */
  isUntouched(): boolean {
    return !this.#touched;
  }

  #unlock(): void {
    void this.#release?.then((release) => release?.());
  }

  #stop(): void {
    this.#isDirty = false;
    this.#isClosed = true;
    clearTimeout(this.#localTimer);
    clearTimeout(this.#saveTimer);
    clearTimeout(this.#checkTimer);
    window.removeEventListener("pagehide", this.#onPageHide);
    window.removeEventListener("storage", this.#onStorage);
    this.#news?.close();
    window.removeEventListener("online", this.#onOnline);
    this.#wake();
    this.#unlock();
    if (sessions.get(nameOf(this.ref)) === this) {
      sessions.delete(nameOf(this.ref));
    }
  }

  /** The composer is open again before `close` was through. */
  stay(): void {
    this.#isLeaving = false;
  }

  #sendIsOver(): Promise<void> {
    return new Promise((resolve) => {
      const look = () => {
        if (this.#state.send !== "sending") {
          stop();
          resolve();
        }
      };
      const stop = this.subscribe(look);
      look();
    });
  }

  /** Closes the composer and keeps the draft, when uploads are done and the text is saved or can't be. */
  async close(): Promise<Closed> {
    this.#isLeaving = true;
    this.keepLocally();
    await this.#loading;
    await this.#sendIsOver();
    if (this.#isLeaving && this.#state.send === "unknown") {
      // The server has all of it, as a draft or sent.
      this.#stop();
      return "unsure";
    }
    await this.save();
    await this.#filesAreDone();
    await this.save();
    if (!this.#isLeaving || this.#isClosed) {
      return "nothing";
    }
    if (this.isUntouched()) {
      this.#forgetCopy();
      this.#stop();
      return this.#dropUnused();
    }
    this.keepLocally();
    const isSaved = !this.#isDirty;
    const isNotSent = this.#state.send === "notSent";
    this.#stop();
    const namesOf = (status: PendingFile["status"]) =>
      this.#state.pending.flatMap((file) =>
        file.status === status ? [this.#titleOf(file.id)] : [],
      );
    return {
      isSaved,
      isNotSent,
      lost: namesOf("failed"),
      unknown: namesOf("unknown"),
      removing: namesOf("removing"),
    };
  }

  /** Deletes a draft this window made and nobody used. The server refuses when it isn't that. */
  async #dropUnused(): Promise<Closed> {
    if (this.#made) {
      try {
        await api.deleteDraft(this.ref.slug, this.ref.uuid, this.#made);
      } catch (error) {
        return hasStatus(error, 409) ? "changed" : "nothing";
      }
    }
    return "nothing";
  }
}

/** The drafts open in this window, also while a closed composer still saves. */
const sessions = new Map<string, DraftSession>();

export function openDraft(ref: ItemRef): DraftSession {
  const session = sessions.get(nameOf(ref)) ?? new DraftSession(ref);
  sessions.set(nameOf(ref), session);
  session.stay();
  return session;
}

/** A reply to a message that has something written in it, from what this device knows by itself. */
export function replyHere(slug: string, message: string): ItemRef | null {
  const isIt = (draft: ItemRef, replyTo: string | null) =>
    draft.slug === slug && replyTo === message;
  const open = [...sessions.values()].find(
    (session) => !session.isUntouched() && isIt(session.ref, session.state().replyTo),
  );
  return (
    open?.ref ??
    storedCopies().find(({ ref, copy }) => copy.touched && isIt(ref, copy.reply_to_message))?.ref ??
    null
  );
}

interface DraftSource {
  readonly replyTo?: string | undefined;
  readonly forward?: string;
  readonly touched?: boolean;
}

export const newDraft = (slug: string): ItemRef => ({ slug, uuid: crypto.randomUUID() });

/** Whether leaving the page now would lose text or files, also of a composer already closed. */
export function hasUnsavedWork(): boolean {
  const open = [...sessions.values()];
  for (const session of open) {
    session.keepLocally();
  }
  return (
    useUI.getState().mailboxEdit !== null ||
    hasUnkeptCopies() ||
    open.some((session) => session.isUploading())
  );
}

/** Starts a draft on this device. The server hears of it once something is typed or attached. */
export function startDraft(
  ref: ItemRef,
  fields: Partial<DraftFields>,
  source: DraftSource = {},
): ItemRef {
  const session = new DraftSession(ref, {
    fields: { ...emptyFields, ...fields },
    revision: null,
    may_exist: false,
    reply_to_message: source.replyTo ?? null,
    forward_message: source.forward ?? null,
    touched: source.touched ?? false,
    changed_at: new Date().toISOString(),
    attachments: [],
    known: [],
  });
  sessions.set(nameOf(ref), session);
  return ref;
}

/**
 * Saves what closed editors left on this device. Each copy names the revision it was based on, so one
 * the server's draft has left behind stays here, and is a question when the draft is opened. True when
 * there were any: a list read before that is then out of date.
 */
export async function saveLeftovers(open: ItemRef | null): Promise<boolean> {
  let hadAny = false;
  for (const { ref } of await leftovers()) {
    if (ref.uuid !== open?.uuid && !sessions.has(nameOf(ref))) {
      hadAny = true;
      await openDraft(ref).close();
    }
  }
  return hadAny;
}
