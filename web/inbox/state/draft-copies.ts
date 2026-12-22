// What this device keeps of drafts (docs/design/16-inbox.md, section 11): one copy per editor, so two
// windows on one draft never write or clear each other's text.
import type { Attachment, DraftFields } from "@/inbox/types";
import type { ItemRef } from "@/web/inbox/lib/navigation";
import { forget, recall, remember, rememberedKeys } from "@/web/inbox/lib/storage";

const PREFIX = "iglo-inbox-draft/";
const MISSING = "iglo-inbox-missing/";
export const nameOf = (draft: ItemRef) => `${draft.slug}/${draft.uuid}`;
export const newCopyKey = (draft: ItemRef) => `${PREFIX}${nameOf(draft)}/${crypto.randomUUID()}`;

/** The files of the deleted draft that this one replaces, until the writer decides about them. */
export const recallMissing = (draft: ItemRef): ReadonlyArray<string> =>
  recall(MISSING + nameOf(draft))?.split("\n") ?? [];

export const rememberMissing = (draft: ItemRef, names: ReadonlyArray<string>): void =>
  names.length > 0
    ? void remember(MISSING + nameOf(draft), names.join("\n"))
    : forget(MISSING + nameOf(draft));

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
  rememberedKeys(PREFIX)
    .flatMap((key) => {
      const [slug = "", uuid = ""] = key.slice(PREFIX.length).split("/");
      const copy = readCopy(key);
      return copy ? [{ key, ref: { slug, uuid }, copy }] : [];
    })
    .sort((a, b) => b.copy.changed_at.localeCompare(a.copy.changed_at));

/** Copies whose editor is gone: an open one holds a lock named like its copy. */
export async function leftovers(): Promise<Array<StoredCopy>> {
  const { held = [] } = await navigator.locks.query();
  const open = new Set(held.map((lock) => lock.name));
  return storedCopies().filter(({ key }) => !open.has(key));
}

/** Takes the lock of a copy for as long as its editor lives. Null when another editor has it. */
export function claim(key: string): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    void navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
      if (lock) {
        await new Promise<void>((release) => {
          resolve(release);
        });
      } else {
        resolve(null);
      }
    });
  });
}

export interface DeviceDraft extends ItemRef {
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
        subject: copy.fields.subject,
        changed_at: copy.changed_at,
        isNew: copy.revision === null,
      });
    }
  }
  return [...newest.values()];
}
