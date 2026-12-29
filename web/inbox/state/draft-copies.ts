// What this device keeps of drafts (docs/design/16-inbox.md, section 11): one copy per editor, so two
// windows on one draft never write or clear each other's text.
import type { Attachment, DraftFields } from "@/inbox/types";
import { storagePrefix } from "@/web/inbox/lib/access";
import { TOO_BIG } from "@/web/inbox/lib/files";
import type { NamedFile } from "@/web/inbox/lib/files";
import type { ItemRef } from "@/web/inbox/lib/navigation";
import { forget, recall, remember, rememberedKeys, unkeptKeys } from "@/web/inbox/lib/storage";

export const nameOf = (draft: ItemRef) => `${draft.slug}/${draft.uuid}`;
export const newCopyKey = (draft: ItemRef) =>
  `${storagePrefix("iglo-inbox-draft")}${nameOf(draft)}/${crypto.randomUUID()}`;

/** A file that belongs to a draft and isn't attached, may not be, or shouldn't be. */
export interface MissingFile {
  /** The attachment's uuid, should the server have it. */
  readonly id: string;
  readonly name: string;
  readonly size: number;
  /** The server wasn't asked since. */
  readonly isUnknown: boolean;
  readonly reason: string;
  /** The writer removed it, and the server hasn't confirmed that yet. */
  readonly isUnwanted: boolean;
}

export const missingPrefix = (draft: ItemRef) =>
  `${storagePrefix("iglo-inbox-missing")}${nameOf(draft)}/`;

/** What every window on this device found missing, as it is now. */
export const recallMissing = (draft: ItemRef): ReadonlyArray<MissingFile> =>
  rememberedKeys(missingPrefix(draft))
    .flatMap((key) => {
      const value = recall(key);
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- only this module writes the key
      const file: MissingFile | null = value === null ? null : JSON.parse(value);
      return file ? [file] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));

/**
 * Each file has its own key, so a window adds or clears one without knowing about the others. False
 * when it would be lost with the window.
 */
export const rememberMissing = (draft: ItemRef, file: MissingFile): boolean =>
  remember(missingPrefix(draft) + file.id, JSON.stringify(file));

export const forgetMissing = (draft: ItemRef, id: string): void =>
  forget(missingPrefix(draft) + id);

const removedPrefix = (draft: ItemRef) => `${storagePrefix("iglo-inbox-removed")}${nameOf(draft)}/`;

/**
 * The server confirmed that this file is removed, which ends its id for good. So every window leaves
 * it out of any list of files, however old the list is.
 */
export function rememberRemoved(draft: ItemRef, id: string): void {
  remember(removedPrefix(draft) + id, "1");
  forgetMissing(draft, id);
}

export const recallRemoved = (draft: ItemRef): ReadonlySet<string> =>
  new Set(
    rememberedKeys(removedPrefix(draft)).map((key) => key.slice(removedPrefix(draft).length)),
  );

/** For a draft that is no more, or that never came to be. */
export function forgetAllFiles(draft: ItemRef): void {
  for (const key of [missingPrefix(draft), removedPrefix(draft)].flatMap(rememberedKeys)) {
    forget(key);
  }
}

/** Hands a list to a new draft: all of it, or false and nothing. */
export function handMissing(
  draft: ItemRef,
  files: ReadonlyArray<NamedFile & { readonly reason?: string }>,
): boolean {
  const isKept = files.every(({ id, name, size, reason }) =>
    rememberMissing(draft, {
      id,
      name,
      size,
      isUnknown: false,
      // Any other reason was about the old draft.
      reason: reason === TOO_BIG ? reason : "",
      isUnwanted: false,
    }),
  );
  if (!isKept) {
    forgetAllFiles(draft);
  }
  return isKept;
}

/** What one editor has that the server doesn't, or may not have. */
export interface LocalCopy {
  readonly fields: DraftFields;
  /** Null until the server is known to have the draft. */
  readonly revision: number | null;
  /** Set before the first POST leaves, so the server may have the draft whatever became of it. */
  readonly may_exist: boolean;
  readonly reply_to_message: string | null;
  readonly forward_message: string | null;
  /** False for a composer that was opened and not used. */
  readonly touched: boolean;
  readonly changed_at: string;
  readonly attachments: ReadonlyArray<Attachment>;
  /** `contentKey` of every version the server may have from this editor. */
  readonly known: ReadonlyArray<string>;
}

export function readCopy(key: string): LocalCopy | null {
  const value = recall(key);
  if (!value) {
    return null;
  }
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- only this module writes the key
  const parsed: LocalCopy = JSON.parse(value);
  return parsed;
}

export interface StoredCopy {
  readonly key: string;
  readonly ref: ItemRef;
  readonly copy: LocalCopy;
}

/** Every copy on this device, the newest first. */
export const storedCopies = (): Array<StoredCopy> =>
  rememberedKeys(storagePrefix("iglo-inbox-draft"))
    .flatMap((key) => {
      const [slug = "", uuid = ""] = key.slice(storagePrefix("iglo-inbox-draft").length).split("/");
      const copy = readCopy(key);
      return copy ? [{ key, ref: { slug, uuid }, copy }] : [];
    })
    .sort((a, b) => b.copy.changed_at.localeCompare(a.copy.changed_at));

/** Whether closing the window would lose something that was written, also in a closed composer. */
export const hasUnkeptCopies = (): boolean =>
  unkeptKeys(storagePrefix("iglo-inbox-draft")).some((key) => readCopy(key)?.touched) ||
  unkeptKeys(storagePrefix("iglo-inbox-missing")).length > 0;

/** Copies whose editor is in this window. A browser that denies storage can deny locks too. */
const claimed = new Set<string>();

/** Copies whose editor is gone: an open one holds a lock named like its copy. */
export async function leftovers(): Promise<Array<StoredCopy>> {
  const locks = await navigator.locks.query().catch(() => null);
  const open = new Set([...claimed, ...(locks?.held?.map((lock) => lock.name) ?? [])]);
  return storedCopies().filter(({ key }) => !open.has(key));
}

/** Takes the lock of a copy for as long as its editor lives. Null when another editor has it. */
export function claim(key: string): Promise<(() => void) | null> {
  if (claimed.has(key)) {
    return Promise.resolve(null);
  }
  claimed.add(key);
  return new Promise((resolve) => {
    const letGo = () => claimed.delete(key);
    navigator.locks
      .request(key, { ifAvailable: true }, async (lock) => {
        if (lock) {
          await new Promise<void>((release) => {
            resolve(() => {
              letGo();
              release();
            });
          });
        } else {
          letGo();
          resolve(null);
        }
      })
      // Without locks there is no storage either, so no other window has this copy.
      .catch(() => resolve(letGo));
  });
}

export interface DeviceDraft extends ItemRef {
  readonly mailbox: string;
  readonly from: string;
  readonly subject: string;
  readonly changed_at: string;
  /** False when the server has the draft, and only its last changes are missing there. */
  readonly isNew: boolean;
}

/** Drafts this device holds that the server doesn't have in full. */
export function localDrafts(): Array<DeviceDraft> {
  const newest = new Map<string, DeviceDraft>();
  for (const { ref, copy } of storedCopies()) {
    if (copy.touched && !newest.has(nameOf(ref))) {
      newest.set(nameOf(ref), {
        ...ref,
        mailbox: copy.fields.mailbox,
        from: copy.fields.from,
        subject: copy.fields.subject,
        changed_at: copy.changed_at,
        isNew: copy.revision === null,
      });
    }
  }
  return [...newest.values()];
}
