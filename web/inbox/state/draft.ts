// One open draft. The rules it keeps (docs/design/16-inbox.md, section 11):
// - Files and drafts are deleted only when the writer asks for exactly that. The server's list of
//   files is the truth: it is shown, and nothing goes out before the writer has seen it.
// - Text the server has and this editor doesn't know is a question, never overwritten.
// - Each editor keeps its own copy on this device and clears it once the server has that text.
import type { Attachment, Draft, DraftFields, DraftSend, Message } from "@/inbox/types";
import { api, ApiError, errorText, hasStatus, isOffline } from "@/web/inbox/lib/api";
import { totalSize } from "@/web/inbox/lib/format";
import { canonicalHtml } from "@/web/inbox/lib/html";
import type { ItemRef } from "@/web/inbox/lib/navigation";
import { forget, isStorageWorking, remember } from "@/web/inbox/lib/storage";
import {
  claim,
  forgetAllMissing,
  forgetMissing,
  handMissing,
  missingPrefix,
  hasUnkeptCopies,
  leftovers,
  nameOf,
  newCopyKey,
  readCopy,
  recallMissing,
  rememberMissing,
  storedCopies,
} from "@/web/inbox/state/draft-copies";
import type { LocalCopy, MissingFile } from "@/web/inbox/state/draft-copies";
import type { Submitted } from "@/web/inbox/state/outcome";

const LOCAL_MS = 250;
const SAVE_MS = 1200;
const RETRY_MS = 10_000;
export const MAX_ATTACHMENTS = 25 * 1024 * 1024;

export interface Upload {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  /** 0 to 1. */
  readonly progress: number;
  readonly error: string | null;
}

/** A file that isn't attached, or may not be. */
export interface AbsentFile {
  readonly id: string;
  readonly name: string;
  /** The upload got no answer, and the server couldn't be asked yet. */
  readonly isUnknown: boolean;
}

/** An upload on its way. */
interface Flight {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly controller: AbortController;
  /** Attachments that are certainly not this one. */
  readonly others: Set<string>;
  /** Set before the request leaves, so the server may have the file whatever became of it. */
  isAsked: boolean;
  /** The writer gave it up. */
  isDropped: boolean;
}

/** The server cleans names like this, and forms carry quotes encoded. */
const cleanName = (name: string) =>
  name
    .replaceAll("%22", '"')
    .replaceAll(/[\p{Cc}\p{Bidi_Control}]/gu, "")
    .trim();

const isSameFile = (a: Pick<Flight, "name" | "size">, b: Pick<Flight, "name" | "size">) =>
  a.size === b.size && cleanName(a.name) === cleanName(b.name);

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
  /**
   * Files that belong to this draft and aren't attached, or may not be: the upload failed before the
   * composer was closed or got no answer, or the draft they were in was deleted. The writer adds them
   * again or goes without them.
   */
  readonly missing: ReadonlyArray<AbsentFile>;
  readonly uploads: ReadonlyArray<Upload>;
  readonly save: SaveState;
  readonly saveError: string;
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
  missing: [],
  uploads: [],
  save: "saved",
  saveError: "",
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
    };

/** What was on the screen at a click on Send or Delete. */
export interface Seen {
  /** By uuid, with their names. */
  readonly files: ReadonlyMap<string, string>;
  /** Files on their way, which count as seen once they are attached. */
  readonly uploads: ReadonlyArray<string>;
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
  #uploads = new Map<string, Flight>();
  #removing = new Set<string>();
  /** Uploads and removals on their way. */
  #fileWork = new Set<Promise<void>>();
  /** Goes up when one of them ends, so a list of files read before that isn't shown. */
  #fileChanges = 0;
  /** What became of finished uploads. */
  #uploaded = new Map<string, Attachment>();
  /** Lost uploads that the server's list of files was compared with since. */
  #checked = new Set<string>();
  #checkTimer: ReturnType<typeof setTimeout> | undefined;
  /** The error that a change of the files settles. */
  #fileError = "";
  #wake: () => void = () => undefined;
  #isLeaving = false;
  #isClosed = false;

  constructor(
    readonly ref: ItemRef,
    start?: LocalCopy,
  ) {
    this.#copyKey = newCopyKey(ref);
    this.#readMissing();
    window.addEventListener("pagehide", this.#onPageHide);
    window.addEventListener("storage", this.#onStorage);
    window.addEventListener("online", this.#onOnline);
    if (start) {
      this.#release = claim(this.#copyKey);
      this.#restore(start);
      this.#writeCopy();
    }
    this.#loading = start ? this.save() : this.#load();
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
      for (const flight of this.#uploads.values()) {
        if (!flight.isDropped) {
          this.#rememberFlight(flight, flight.isAsked);
        }
      }
      // At once, so a reloaded page finds the copy free.
      this.#unlock();
    }
  };

  /** Another window attached a missing file, decided about one, or failed to attach one. */
  readonly #onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key.startsWith(missingPrefix(this.ref))) {
      this.#readMissing();
      this.lookForFiles();
    }
  };

  readonly #onOnline = (): void => {
    if (this.#state.missing.some((file) => file.isUnknown)) {
      this.lookForFiles();
    }
  };

  /** A file on its way exists only in this window. */
  isUploading(): boolean {
    return this.#uploads.size > 0;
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
      const mark = this.#fileChanges;
      const draft = await api.draft(this.ref.slug, this.ref.uuid);
      this.#showFiles(draft, mark);
      await this.#take(draft);
    } catch (error) {
      this.#set(
        hasStatus(error, 404)
          ? { phase: "gone", submitted: await this.#askWhatBecameOfIt() }
          : { phase: "error", error: errorText(error) },
      );
    }
  }

  retryLoad(): void {
    this.#set({ phase: "loading", error: "" });
    this.#loading = this.#load();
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
    this.#set({
      phase: "ready",
      fields: copy.fields,
      replyTo: copy.reply_to_message,
      forward: copy.forward_message,
      attachments: copy.attachments,
      save: this.#touched ? "unsaved" : "saved",
    });
  }

  /** Puts the server's text on the screen. */
  async #take(draft: Draft): Promise<void> {
    this.#known = new Set([await contentKey(draft)]);
    this.#revision = draft.revision;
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
    const { fields, replyTo, forward, attachments } = this.#state;
    const copy: LocalCopy = {
      fields,
      revision: this.#revision,
      may_exist: this.#mayExist,
      reply_to_message: replyTo,
      forward_message: forward,
      touched: this.#touched,
      changed_at: this.#changedAt,
      attachments,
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
    this.#saving ??= this.#saveAll().finally(() => {
      this.#saving = null;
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
    const mark = this.#fileChanges;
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
    if (hasStatus(error, 409) || (hasStatus(error, 404) && this.#revision !== null)) {
      return this.#saveAgain(canAdopt);
    }
    if (
      isOffline(error) ||
      (error instanceof ApiError && (error.status === 429 || error.status >= 500))
    ) {
      this.#retryLater(error);
    } else {
      this.#writeCopy();
      this.#set({
        save: "refused",
        saveError: isStorageWorking()
          ? `${sentence(errorText(error))} What you wrote is kept on this device.`
          : errorText(error),
      });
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
    const mark = this.#fileChanges;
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

  /** The files that would be gone if this draft went on as a new one, by name. */
  lostFiles(): ReadonlyArray<string> {
    const { missing, attachments, uploads } = this.#state;
    return [
      ...missing.map((file) => file.name),
      ...attachments.map((file) => file.filename),
      ...uploads.map((file) => file.name),
    ];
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
    startDraft(ref, fields, { touched: true, replyTo: replyTo ?? undefined });
    this.dropText();
    return ref;
  }

  /** Lets go of what is only here. The server isn't asked for anything. */
  dropText(isDraftGone = true): void {
    this.#forgetCopy();
    if (isDraftGone) {
      forgetAllMissing(this.ref);
    }
    this.#set({ uploads: [], missing: [] });
    this.#stop();
  }

  /** Other windows add to the list and clear it too. This one's failed uploads are shown apart. */
  #readMissing(): void {
    const all = recallMissing(this.ref);
    const kept = new Set(all.map((file) => file.id));
    // A failed upload without its entry was settled in another window.
    const uploads = this.#state.uploads.filter((file) => !file.error || kept.has(file.id));
    const own = new Set(uploads.map((file) => file.id));
    const missing = all
      .filter((file) => !own.has(file.id))
      .map(({ id, name, others }) => ({
        id,
        name,
        isUnknown: others !== null && !this.#checked.has(id),
      }));
    this.#set({ uploads, missing });
    clearTimeout(this.#checkTimer);
    if (!this.#isClosed && missing.some((file) => file.isUnknown)) {
      this.#checkTimer = setTimeout(() => this.lookForFiles(), RETRY_MS);
    }
  }

  /** So the file is still asked about when the draft is opened again, here or in another window. */
  #rememberFlight({ id, name, size, others }: Flight, isLost: boolean): void {
    rememberMissing(this.ref, { id, name, size, others: isLost ? [...others] : null });
  }

  #forgetFile(id: string): void {
    forgetMissing(this.ref, id);
    this.#set({ uploads: this.#state.uploads.filter((file) => file.id !== id) });
    this.#readMissing();
    this.#clearFileError();
  }

  #setFileError(error: string): void {
    this.#fileError = error;
    this.#set({ error });
  }

  #clearFileError(): void {
    if (this.#state.error && this.#state.error === this.#fileError) {
      this.#set({ error: "" });
    }
  }

  /** A file that got there settles one failed upload of the same name. */
  #settleFailure(name: string): void {
    const failed = this.#state.uploads.filter((file) => file.error);
    const again = [...failed, ...recallMissing(this.ref)].find((file) => file.name === name);
    if (again) {
      this.#forgetFile(again.id);
    }
  }

  /** This attachment is accounted for, so no lost upload can be it. */
  #accountFor(uuid: string): void {
    for (const flight of this.#uploads.values()) {
      flight.others.add(uuid);
    }
    for (const file of recallMissing(this.ref)) {
      if (file.others && !file.others.includes(uuid)) {
        rememberMissing(this.ref, { ...file, others: [...file.others, uuid] });
      }
    }
  }

  /** The attachment that a lost upload made, if it did. */
  #findLost(file: MissingFile, attachments: ReadonlyArray<Attachment>): Attachment | undefined {
    const taken = new Set([...(file.others ?? []), ...idsOf([...this.#uploaded.values()])]);
    return attachments.find(
      (item) => !taken.has(item.uuid) && isSameFile(file, { name: item.filename, size: item.size }),
    );
  }

  /** Shows the server's list of files, and settles with it what became of lost uploads. */
  #showList(list: ReadonlyArray<Attachment>): void {
    const attachments = list.filter((file) => !this.#removing.has(file.uuid));
    this.#set({ attachments });
    const lost = recallMissing(this.ref).filter(
      (file) =>
        file.others !== null &&
        // The same file on its way again could be taken for the lost one.
        ![...this.#uploads.values()].some((flight) => flight.isAsked && isSameFile(flight, file)),
    );
    for (const file of lost) {
      this.#checked.add(file.id);
      const found = this.#findLost(file, attachments);
      if (found) {
        this.#uploaded.set(file.id, found);
        this.#forgetFile(file.id);
        this.#accountFor(found.uuid);
      }
    }
    this.#readMissing();
  }

  /** Shows the draft's files as the server has them, unless our own work on them ended meanwhile. */
  #showFiles({ attachments }: Draft, mark: number): void {
    if (mark === this.#fileChanges) {
      this.#showList(attachments);
    } else {
      this.lookForFiles();
    }
  }

  /** Asks the server which files the draft has. False without an answer. */
  async #readFiles(): Promise<boolean> {
    let mark = -1;
    let draft: Draft | null = null;
    let isReached = true;
    while (isReached && mark !== this.#fileChanges) {
      mark = this.#fileChanges;
      draft = await api.draft(this.ref.slug, this.ref.uuid).catch(() => null);
      isReached = draft !== null;
    }
    if (draft && !this.#isClosed) {
      this.#showList(draft.attachments);
      return true;
    }
    this.#readMissing();
    return false;
  }

  lookForFiles(): void {
    if (this.#revision !== null && this.#state.conflict !== "gone" && !this.#isClosed) {
      this.#track(this.#readFiles());
    }
  }

  /** Whether it is certain which of these are attached: a lost one can turn up until it is asked. */
  async #isCertain(files: ReadonlyArray<MissingFile>): Promise<boolean> {
    return files.every((file) => file.others === null) || this.#readFiles();
  }

  /**
   * The writer goes on without this file. When the server has it after all, it is removed there;
   * while that can't be known, it stays.
   */
  async dropMissing(id: string): Promise<void> {
    const file = recallMissing(this.ref).find((item) => item.id === id);
    if (file && !(await this.#isCertain([file]))) {
      this.#setFileError(
        `${file.name} wasn't removed: the server couldn't be asked if it was attached. Try again when you're connected.`,
      );
      return;
    }
    const found = this.#uploaded.get(id);
    if (found) {
      this.removeAttachment(found.uuid);
    } else {
      this.#forgetFile(id);
    }
  }

  /**
   * The writer wants to send without the files that are named on the screen. False when one of them is
   * attached after all, or that can't be known: the screen says so, and they decide again.
   */
  async goWithoutMissing(): Promise<boolean> {
    const named = new Set(this.#state.missing.map((file) => file.id));
    const files = recallMissing(this.ref).filter((file) => named.has(file.id));
    if (!(await this.#isCertain(files))) {
      this.#setFileError(
        "Not sent: the server couldn't be asked which files are attached. Try again when you're connected.",
      );
      return false;
    }
    const found = files.flatMap(({ id }) => this.#uploaded.get(id)?.filename ?? []);
    if (found.length > 0) {
      this.#setFileError(
        `Not sent yet: attached after all: ${found.join(", ")}. Remove what you don't want to send, then press Send.`,
      );
      return false;
    }
    for (const { id } of files) {
      forgetMissing(this.ref, id);
    }
    this.#readMissing();
    return true;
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

  async #settleFiles(): Promise<void> {
    while (this.#fileWork.size > 0) {
      await Promise.all(this.#fileWork);
    }
  }

  /** False, and nothing is added, while the draft is being sent or moved. */
  addFiles(files: ReadonlyArray<File>): boolean {
    if (this.#isBusy()) {
      return false;
    }
    this.#touched ||= files.length > 0;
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
      if (isTooBig) {
        rememberMissing(this.ref, { id, name: file.name, size: file.size, others: null });
      } else {
        this.#track(this.#upload(id, file));
      }
    }
    return true;
  }

  #setUpload(id: string, change: Partial<Upload>): void {
    this.#set({
      uploads: this.#state.uploads.map((item) => (item.id === id ? { ...item, ...change } : item)),
    });
  }

  /** A file attached again after its answer got lost may be there already. */
  async #isThereAlready(file: File): Promise<boolean> {
    const lost = recallMissing(this.ref).filter((item) => item.others && isSameFile(item, file));
    if (!(await this.#isCertain(lost))) {
      throw new ApiError(0, "Not attached");
    }
    return lost.some(({ id }) => this.#uploaded.has(id));
  }

  async #upload(id: string, file: File): Promise<void> {
    const flight: Flight = {
      id,
      name: file.name,
      size: file.size,
      controller: new AbortController(),
      others: new Set(),
      isAsked: false,
      isDropped: false,
    };
    this.#uploads.set(id, flight);
    try {
      if (await this.#isThereAlready(file)) {
        this.#forgetFile(id);
        return;
      }
      if (this.#revision === null) {
        this.#isDirty = true;
        await this.save();
      }
      if (this.#revision === null) {
        throw new ApiError(this.#state.save === "offline" ? 0 : 409, "Not attached");
      }
      if (flight.isDropped) {
        return;
      }
      for (const uuid of idsOf(this.#state.attachments)) {
        flight.others.add(uuid);
      }
      flight.isAsked = navigator.onLine;
      const attachment = await api.upload(
        this.ref.slug,
        this.ref.uuid,
        file,
        (progress) => this.#setUpload(id, { progress }),
        flight.controller.signal,
      );
      this.#fileChanges++;
      this.#uploaded.set(id, attachment);
      const { attachments, uploads } = this.#state;
      this.#set({
        attachments: [...attachments.filter((item) => item.uuid !== attachment.uuid), attachment],
        uploads: uploads.filter((item) => item.id !== id),
      });
      this.#settleFailure(file.name);
      this.#accountFor(attachment.uuid);
      this.#clearFileError();
      if (flight.isDropped) {
        await this.#remove(attachment);
      }
    } catch (error) {
      await this.#uploadFailed(flight, error);
    } finally {
      this.#uploads.delete(id);
    }
  }

  /** Without an answer the server may have the file, so nothing is said about it before asking. */
  async #uploadFailed(flight: Flight, error: unknown): Promise<void> {
    const { id, isAsked, isDropped, controller } = flight;
    const isLost =
      isAsked && (!(error instanceof ApiError) || error.status === 0 || error.status >= 500);
    this.#uploads.delete(id);
    if (this.#isClosed || (isDropped && !isLost)) {
      return;
    }
    this.#rememberFlight(flight, isLost);
    if (isLost) {
      this.#fileChanges++;
      const isRead = await this.#readFiles();
      const found = this.#uploaded.get(id);
      if (found) {
        if (isDropped) {
          await this.#remove(found);
        }
        return;
      }
      if (!isRead) {
        this.#set({ uploads: this.#state.uploads.filter((item) => item.id !== id) });
        this.#readMissing();
        return;
      }
      // Another window can have settled it meanwhile.
      if (isDropped || !recallMissing(this.ref).some((file) => file.id === id)) {
        this.#forgetFile(id);
        return;
      }
    }
    this.#setUpload(id, {
      error: controller.signal.aborted
        ? "Not attached"
        : isOffline(error)
          ? "No connection"
          : errorText(error),
    });
  }

  dropUpload(id: string): void {
    const flight = this.#uploads.get(id);
    if (flight) {
      flight.isDropped = true;
      flight.controller.abort();
      this.#set({ uploads: this.#state.uploads.filter((item) => item.id !== id) });
    } else {
      this.#track(this.dropMissing(id));
    }
  }

  removeAttachment(uuid: string): void {
    const file = this.#state.attachments.find((item) => item.uuid === uuid);
    if (file && !this.#isBusy()) {
      this.#touched = true;
      this.#track(this.#remove(file));
    }
  }

  async #remove(file: Attachment): Promise<void> {
    const others = () => this.#state.attachments.filter((item) => item.uuid !== file.uuid);
    this.#removing.add(file.uuid);
    this.#set({ attachments: others() });
    this.#clearFileError();
    try {
      await api.removeAttachment(this.ref.slug, this.ref.uuid, file.uuid);
    } catch (error) {
      if (!hasStatus(error, 404)) {
        this.#set({
          attachments: [...others(), file],
          error: `${file.filename} wasn't removed. ${errorText(error)}`,
        });
      }
    }
    this.#removing.delete(file.uuid);
    this.#fileChanges++;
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
  look(): Seen {
    const { attachments, uploads, conflict } = this.#state;
    return {
      files: new Map(attachments.map((file) => [file.uuid, file.filename])),
      uploads: uploads.filter((file) => !file.error).map((file) => file.id),
      conflict,
    };
  }

  /**
   * Whether the files are the ones the writer saw, however they changed since: with a new draft, a
   * save's answer, another revision or another window. Says what is different.
   */
  #areFilesSeen(seen: Seen, what: string): boolean {
    const files = new Map(seen.files);
    for (const id of seen.uploads) {
      const file = this.#uploaded.get(id);
      if (file) {
        files.set(file.uuid, file.filename);
      }
    }
    const { attachments } = this.#state;
    const here = new Set(idsOf(attachments));
    const added = attachments.flatMap((file) => (files.has(file.uuid) ? [] : [file.filename]));
    const gone = [...files].flatMap(([uuid, name]) => (here.has(uuid) ? [] : [name]));
    if (added.length + gone.length === 0) {
      return true;
    }
    const names = attachments.map((file) => file.filename);
    const twice = added.filter((name) => names.indexOf(name) !== names.lastIndexOf(name));
    this.#setFileError(
      [
        `Not ${what} yet: check the files.`,
        ...(added.length > 0 ? [`You haven't seen: ${added.join(", ")}.`] : []),
        ...(twice.length > 0 ? [`Attached twice: ${[...new Set(twice)].join(", ")}.`] : []),
        ...(gone.length > 0 ? [`No longer attached: ${gone.join(", ")}.`] : []),
      ].join(" "),
    );
    return false;
  }

  /** The version on the screen, for the server to compare with its own. */
  #shown(): DraftSend {
    const { conflict, attachments } = this.#state;
    const revision = conflict && conflict !== "gone" ? conflict.revision : this.#revision;
    return { revision: revision ?? 0, attachments: idsOf(attachments) };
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
    this.#set({
      error: this.#state.conflict
        ? ""
        : this.#state.save === "refused"
          ? this.#state.saveError
          : this.#notReached(what),
    });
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
    this.#readMissing();
    const { error, uploads, missing } = this.#state;
    if (error) {
      return null;
    }
    if (uploads.length > 0) {
      const names = uploads.map((file) => file.name).join(", ");
      this.#setFileError(`Not sent. Not attached: ${names}. Remove it or add it again.`);
      return null;
    }
    if (!this.#areFilesSeen(seen, "sent") || missing.length > 0) {
      return null;
    }
    if (!navigator.onLine) {
      this.#set({
        error:
          "Not sent: there's no connection. Your draft is saved. Press Send again when you're online.",
      });
      return null;
    }
    return this.#shown();
  }

  async #sendSaved(seen: Seen): Promise<Message | null> {
    if (!(await this.#isSaved("sent"))) {
      return null;
    }
    await this.#settleFiles();
    let shown = this.#shown();
    // From a request until an answer that rules out that it was sent.
    let isUnclear = false;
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
        isUnclear = true;
        try {
          return await api.sendDraft(this.ref.slug, this.ref.uuid, shown);
        } catch (error) {
          isUnclear = !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
          throw error;
        }
      });
      return message && this.#ownOrGone(message, shown);
    } catch (error) {
      if (isUnclear) {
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
    for (const { controller } of this.#uploads.values()) {
      controller.abort();
    }
    clearTimeout(this.#saveTimer);
    this.#set({ error: "", send: "idle" });
    await this.#saving;
    await this.#settleFiles();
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
    this.#readMissing();
    const missing = this.#state.missing.map((file) => file.name);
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
        forgetAllMissing(draft);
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
    await this.#settleFiles();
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
    const { uploads, missing } = this.#state;
    return {
      isSaved,
      isNotSent,
      lost: uploads.map((file) => file.name),
      unknown: missing.flatMap((file) => (file.isUnknown ? [file.name] : [])),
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
  return hasUnkeptCopies() || open.some((session) => session.isUploading());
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
 * the server's draft has left behind stays here, and is a question when the draft is opened.
 */
export async function saveLeftovers(open: ItemRef | null): Promise<void> {
  for (const { ref } of await leftovers()) {
    if (ref.uuid !== open?.uuid && !sessions.has(nameOf(ref))) {
      await openDraft(ref).close();
    }
  }
}
