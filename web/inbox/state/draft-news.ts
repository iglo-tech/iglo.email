// Removals told to a draft's other windows directly. Storage tells them too, unless it is full or
// this window can't write to it any more (docs/design/16-inbox.md, section 11).
import type { ItemRef } from "@/web/inbox/lib/navigation";
import { storagePrefix } from "@/web/inbox/lib/access";
import { nameOf } from "@/web/inbox/state/draft-copies";
import type { MissingFile } from "@/web/inbox/state/draft-copies";

/** A file somebody removed, or the question of a window that opened just now. */
type News = { readonly removed: MissingFile } | "what is removed?";

export interface DraftNews {
  tell(removed: MissingFile): void;
  close(): void;
}

/**
 * Asks the windows that are open already. `known` is what this one answers to later ones. Null when
 * the browser denies the channel, as it can along with storage.
 */
export function openNews(
  draft: ItemRef,
  known: () => ReadonlyArray<MissingFile>,
  hear: (removed: MissingFile) => void,
): DraftNews | null {
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(`${storagePrefix("iglo-inbox-draft")}${nameOf(draft)}`);
  } catch {
    return null;
  }
  const post = (news: News) => channel.postMessage(news);
  const tell = (removed: MissingFile) => post({ removed });
  channel.addEventListener("message", ({ data }: MessageEvent<News>) => {
    if (data === "what is removed?") {
      known().forEach(tell);
    } else {
      hear(data.removed);
    }
  });
  post("what is removed?");
  return { tell, close: () => channel.close() };
}
