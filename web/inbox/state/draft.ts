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
import { forget, remember } from "@/web/inbox/lib/storage";
import {
  claim,
  leftovers,
  nameOf,
  newCopyKey,
  readCopy,
  recallMissing,
  rememberMissing,
  storedCopies,
} from "@/web/inbox/state/draft-copies";
import type { LocalCopy } from "@/web/inbox/state/draft-copies";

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

export type SaveState = "saved" | "unsaved" | "saving" | "offline" | "retrying" | "refused";

export interface DraftState {
  readonly phase: "loading" | "ready" | "gone" | "error";
  readonly fields: DraftFields;
  readonly replyTo: string | null;
  readonly forward: string | null;
  readonly attachments: ReadonlyArray<Attachment>;
  /** Files of the deleted draft this one replaces: attached again, or left out by the writer. */
  readonly missing: ReadonlyArray<string>;
  readonly uploads: ReadonlyArray<Upload>;
  readonly save: SaveState;
  readonly saveError: string;
  /** Another window's version, or `gone` when it was sent or deleted there. */
  readonly conflict: Draft | "gone" | null;
  readonly isSending: boolean;
  /** On its way to another project. */
  readonly isMoving: boolean;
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
  missing: [],
  uploads: [],
  save: "saved",
  saveError: "",
  conflict: null,
  isSending: false,
  isMoving: false,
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
  // Pairs and not the objects, whose keys can come in any order.
  const people = [to, cc, bcc].map((list) => list.map(({ name, address }) => [name, address]));
  const content = JSON.stringify([mailbox, from, people, subject, canonicalHtml(html)]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const idsOf = (files: ReadonlyArray<Attachment>) => files.map((file) => file.uuid);

/** What became of a draft whose composer closed. */
export type Closed =
  /** Nothing to tell: it was never used, was sent or deleted, or is open again. */
  | "nothing"
  /** An unused one that stays, because someone changed it elsewhere. */
  | "changed"
  | { readonly isSaved: boolean; readonly lost: ReadonlyArray<string> };

export interface Moved {
  readonly draft: ItemRef;
  /** "gone" when the server had no draft any more: deleted elsewhere, or sent. */
  readonly source: "deleted" | "kept" | "gone";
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
  /** Whether this round of saving already took over a revision the server raised by itself. */
  #hasAdopted = false;
  /** `contentKey` of what the server last answered, and of every save since, answered or not. */
  #known = new Set<string>();
  #saving: Promise<void> | null = null;
  #localTimer: ReturnType<typeof setTimeout> | undefined;
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  #uploads = new Map<string, AbortController>();
  #removing = new Set<string>();
  /** Uploads and removals on their way. */
  #fileWork = new Set<Promise<void>>();
  /** Goes up when one of them ends, so a list of files read before that isn't shown. */
  #fileChanges = 0;
  /** What was on the screen at the last click on Send or Delete: files by uuid, and a question. */
  #seenFiles = new Map<string, string>();
  #seenConflict: DraftState["conflict"] = null;
  #isLeaving = false;
  #isClosed = false;

  constructor(
    readonly ref: ItemRef,
    start?: LocalCopy,
  ) {
    this.#copyKey = newCopyKey(ref);
    this.#set({ missing: recallMissing(ref) });
    window.addEventListener("pagehide", this.#onPageHide);
    window.addEventListener("beforeunload", this.#onBeforeUnload);
    if (start) {
      this.#release = claim(this.#copyKey);
      this.#restore(start);
      this.#writeCopy();
    }
    this.#loading = start ? this.#saveIfDirty() : this.#load();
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
      // At once, so a reloaded page finds the copy free.
      this.#unlock();
    }
  };

  readonly #onBeforeUnload = (event: BeforeUnloadEvent): void => {
    this.keepLocally();
    // A file on its way exists only in this window.
    if (this.#uploads.size > 0 || (this.#isDirty && this.#touched && !this.#state.isKept)) {
      event.preventDefault();
    }
  };

  async #load(): Promise<void> {
    const copy = await this.#adoptLeftover();
    if (copy) {
      this.#restore(copy);
      await this.#saveIfDirty();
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
        hasStatus(error, 404) ? { phase: "gone" } : { phase: "error", error: errorText(error) },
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

  async #saveIfDirty(): Promise<void> {
    if (this.#isDirty) {
      await this.save();
    }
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
    const isKept = remember(this.#copyKey, JSON.stringify(copy));
    if (isKept !== this.#state.isKept) {
      this.#set({ isKept });
    }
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
    this.#hasAdopted = false;
    let isGoingWell = true;
    while (this.#isDirty && isGoingWell && !this.#state.conflict && !this.#isClosed) {
      isGoingWell = await this.#saveOnce();
    }
  }

  async #saveOnce(): Promise<boolean> {
    const { fields } = this.#state;
    this.#isDirty = false;
    this.#set({ save: "saving", saveError: "" });
    try {
      const isSaved = await this.#put(fields);
      this.#isDirty ||= !isSaved;
      this.#set({ save: this.#isDirty ? "unsaved" : "saved" });
      if (!this.#isDirty) {
        this.#forgetCopy();
      }
      return isSaved;
    } catch (error) {
      this.#isDirty = true;
      return this.#saveFailed(error);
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

  async #saveFailed(error: unknown): Promise<boolean> {
    if (hasStatus(error, 409) || (hasStatus(error, 404) && this.#revision !== null)) {
      return this.#saveAgain();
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
        saveError: this.#state.isKept
          ? `${errorText(error)} What you wrote is kept on this device.`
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
  async #saveAgain(): Promise<boolean> {
    try {
      if (!(await this.#recheck())) {
        this.#set({ save: "unsaved" });
      } else if (this.#hasAdopted) {
        this.#retryLater(null);
      } else {
        this.#hasAdopted = true;
        return true;
      }
    } catch (error) {
      if (hasStatus(error, 404)) {
        this.#set({ save: "unsaved", conflict: "gone" });
      } else {
        this.#retryLater(error);
      }
    }
    return false;
  }

  /** Whether a draft says what this editor knows the server to have, or what the screen shows. */
  async #isKnown(draft: Draft): Promise<boolean> {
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
      this.#set({ conflict: null });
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

  /** Answers the question about a deleted draft: its text goes on in a new one, without files. */
  keepText(): ItemRef {
    const { fields, replyTo, missing, attachments, uploads } = this.#state;
    const copy = startDraft(this.ref.slug, fields, {
      touched: true,
      replyTo: replyTo ?? undefined,
      missing: [
        ...missing,
        ...attachments.map((file) => file.filename),
        ...uploads.map((file) => file.name),
      ],
    });
    this.dropText();
    return copy;
  }

  /** Lets go of what is only here. The server isn't asked for anything. */
  dropText(): void {
    this.#forgetCopy();
    this.#setMissing([]);
    this.#stop();
  }

  #setMissing(missing: ReadonlyArray<string>): void {
    rememberMissing(this.ref, missing);
    this.#set({ missing });
  }

  /** The writer chose to go on without the files a deleted draft had. */
  goWithoutMissing(): void {
    this.#setMissing([]);
  }

  /** Shows the draft's files as the server has them, unless our own work on them ended meanwhile. */
  #showFiles({ attachments }: Draft, mark: number): void {
    if (mark === this.#fileChanges) {
      this.#set({ attachments: attachments.filter((file) => !this.#removing.has(file.uuid)) });
    } else {
      this.#track(this.#loadFiles());
    }
  }

  async #loadFiles(): Promise<void> {
    const mark = this.#fileChanges;
    try {
      this.#showFiles(await api.draft(this.ref.slug, this.ref.uuid), mark);
    } catch {
      // Sending names the files shown here, so the server finds the difference.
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
    if (this.#isBusy()) {
      return;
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
        this.#isDirty = true;
        await this.save();
      }
      if (this.#revision === null) {
        throw new ApiError(this.#state.save === "offline" ? 0 : 409, "Not attached");
      }
      const attachment = await api.upload(
        this.ref.slug,
        this.ref.uuid,
        file,
        (progress) => this.#setUpload(id, { progress }),
        controller.signal,
      );
      this.#fileChanges++;
      this.#seenFiles.set(attachment.uuid, attachment.filename);
      const { attachments, uploads, missing } = this.#state;
      this.#set({
        attachments: [...attachments.filter((item) => item.uuid !== attachment.uuid), attachment],
        uploads: uploads.filter((item) => item.id !== id),
      });
      const again = missing.indexOf(file.name);
      if (again >= 0) {
        this.#setMissing(missing.toSpliced(again, 1));
      }
    } catch (error) {
      this.#setUpload(id, {
        error: controller.signal.aborted
          ? "Not attached"
          : isOffline(error)
            ? "No connection"
            : errorText(error),
      });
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
    if (file && !this.#isBusy()) {
      this.#touched = true;
      this.#track(this.#remove(file));
    }
  }

  async #remove(file: Attachment): Promise<void> {
    const others = () => this.#state.attachments.filter((item) => item.uuid !== file.uuid);
    this.#removing.add(file.uuid);
    this.#set({ attachments: others() });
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
    return this.#state.isSending || this.#state.isMoving;
  }

  #notReached(what: string): string {
    const { save, isKept } = this.#state;
    const reason =
      save === "retrying" ? "the server is busy or had a problem" : "there's no connection";
    return `Not ${what}: ${reason}. ${isKept ? "Your draft is safe on this device." : "Keep this window open."}`;
  }

  /** The writer looked at the draft and pressed Send or Delete: that is what they mean. */
  see(): void {
    if (!this.#isBusy()) {
      this.#seenFiles = new Map(this.#state.attachments.map((file) => [file.uuid, file.filename]));
      this.#seenConflict = this.#state.conflict;
    }
  }

  /**
   * Whether the files are the ones the writer saw, however they changed since: with a new draft, a
   * save's answer, another revision or another window. Says what is different.
   */
  #areFilesSeen(what: string): boolean {
    const files = this.#seenFiles;
    const { attachments } = this.#state;
    const here = new Set(idsOf(attachments));
    const added = attachments.flatMap((file) => (files.has(file.uuid) ? [] : [file.filename]));
    const gone = [...files].flatMap(([uuid, name]) => (here.has(uuid) ? [] : [name]));
    if (added.length + gone.length === 0) {
      return true;
    }
    this.#set({
      error: [
        `Not ${what} yet: check the files.`,
        ...(added.length > 0 ? [`You haven't seen: ${added.join(", ")}.`] : []),
        ...(gone.length > 0 ? [`No longer attached: ${gone.join(", ")}.`] : []),
      ].join(" "),
    });
    return false;
  }

  /**
   * Runs a request that names the revision and files on the screen. After a 409 it is repeated once
   * when only the revision changed. Null when the writer has to look again: the screen says at what.
   */
  async #confirmed<T>(what: string, run: (shown: DraftSend) => Promise<T>): Promise<T | null> {
    const { conflict } = this.#state;
    const revision = conflict && conflict !== "gone" ? conflict.revision : this.#revision;
    try {
      return await run({ revision: revision ?? 0, attachments: idsOf(this.#state.attachments) });
    } catch (error) {
      if (!hasStatus(error, 409)) {
        throw error;
      }
    }
    if (!(await this.#recheck()) || !this.#areFilesSeen(what)) {
      return null;
    }
    return run({
      revision: this.#revision ?? 0,
      attachments: idsOf(this.#state.attachments),
    });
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

  /** Sends what `see` was called for. Null when it stays a draft: the screen says why. */
  async send(): Promise<Message | null> {
    if (this.#isBusy() || this.#state.missing.length > 0) {
      return null;
    }
    this.#set({ isSending: true, error: "" });
    try {
      if (!(await this.#isSaved("sent"))) {
        return null;
      }
      await this.#settleFiles();
      if (this.#state.uploads.length > 0) {
        this.#set({ error: "Not sent: a file wasn't attached. Remove it or add it again." });
      }
      if (this.#state.error || !this.#areFilesSeen("sent")) {
        return null;
      }
      const message = await this.#confirmed("sent", (shown) =>
        api.sendDraft(this.ref.slug, this.ref.uuid, shown),
      );
      if (message) {
        this.dropText();
      }
      return message;
    } catch (error) {
      this.#set(
        hasStatus(error, 404)
          ? { conflict: "gone" }
          : {
              error: isOffline(error)
                ? "The connection dropped before we heard back. Press Send again to check: your message can't go out twice."
                : errorText(error),
            },
      );
      return null;
    } finally {
      this.#set({ isSending: false });
    }
  }

  #delete(what: string): Promise<boolean | null> {
    return this.#confirmed(what, async (shown) => {
      await api.deleteDraft(this.ref.slug, this.ref.uuid, shown);
      return true;
    });
  }

  /**
   * Deletes the draft `see` was called for. "gone" when the server had none: it was deleted before,
   * or a send without an answer went out. Null when it stays: the screen says why.
   */
  async discard(): Promise<"deleted" | "gone" | null> {
    for (const controller of this.#uploads.values()) {
      controller.abort();
    }
    clearTimeout(this.#saveTimer);
    this.#set({ error: "" });
    await this.#saving;
    await this.#settleFiles();
    const isExpected = this.#revision !== null;
    let result: "deleted" | "gone" | null = null;
    try {
      if (this.#state.conflict === "gone") {
        result = "gone";
      } else if (!isExpected && !this.#mayExist) {
        result = "deleted";
      } else if (this.#state.conflict === this.#seenConflict) {
        const isRead = isExpected || this.#state.conflict !== null || (await this.#recheck());
        result =
          isRead && this.#areFilesSeen("deleted") && (await this.#delete("deleted"))
            ? "deleted"
            : null;
      }
    } catch (error) {
      if (hasStatus(error, 404)) {
        result = isExpected ? "gone" : "deleted";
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
    if (this.#revision === null && !this.#mayExist) {
      const fields = { ...this.#state.fields, ...sender };
      const { missing } = this.#state;
      const draft = startDraft(slug, fields, { touched: this.#touched, missing });
      this.dropText();
      return { draft, source: "deleted" };
    }
    this.see();
    this.#set({ isMoving: true, error: "" });
    try {
      if (!(await this.#isSaved("moved")) || !this.#areFilesSeen("moved")) {
        return null;
      }
      const { missing, fields } = this.#state;
      const uuid = crypto.randomUUID();
      await api.createDraft(slug, { ...fields, ...sender, uuid });
      const draft = { slug, uuid };
      rememberMissing(draft, missing);
      const source = await this.#delete("deleted").then(
        (isDeleted) => (isDeleted ? "deleted" : "kept"),
        (error: unknown) => (hasStatus(error, 404) ? "gone" : "kept"),
      );
      this.dropText();
      return { draft, source };
    } catch (error) {
      this.#set({ error: `Not moved. ${errorText(error)}` });
      return null;
    } finally {
      this.#set({ isMoving: false });
    }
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
    window.removeEventListener("pagehide", this.#onPageHide);
    window.removeEventListener("beforeunload", this.#onBeforeUnload);
    this.#unlock();
    if (sessions.get(nameOf(this.ref)) === this) {
      sessions.delete(nameOf(this.ref));
    }
  }

  /** The composer is open again before `close` was through. */
  stay(): void {
    this.#isLeaving = false;
  }

  /** Closes the composer and keeps the draft, when uploads are done and the text is saved or can't be. */
  async close(): Promise<Closed> {
    this.#isLeaving = true;
    this.keepLocally();
    await this.#loading;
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
    this.#stop();
    return { isSaved, lost: this.#state.uploads.map((file) => file.name) };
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
  readonly missing?: ReadonlyArray<string>;
}

/** Starts a draft on this device. The server hears of it once something is typed or attached. */
export function startDraft(
  slug: string,
  fields: Partial<DraftFields>,
  source: DraftSource = {},
): ItemRef {
  const ref = { slug, uuid: crypto.randomUUID() };
  rememberMissing(ref, source.missing ?? []);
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
