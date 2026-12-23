// The one way an inbox route reads what a client sends, whether or not it declares its length.
import { HttpError } from "@/server/response";

/** What a body is given while it is held. */
export interface Room {
  /** Room for `bytes` more, without waiting; false when there is none. */
  grow(bytes: number): boolean;
  release(): void;
}
export interface BodyRules {
  /** More than this many bytes is 413, as soon as they are declared or have arrived. */
  readonly limit: number;
  /** Up to this many bytes need no room. */
  readonly free: number;
  /** Waits for the first room; null when there is none in time. */
  readonly enter: (bytes: number) => Promise<Room | null>;
  readonly busy: () => HttpError;
}

/**
 * The body's bytes. One with a declared length has its room before it is read; without a length the
 * room grows with what has arrived. `hold` gets the room, to release it when the request is done.
 */
export async function receive(
  request: Request,
  rules: BodyRules,
  hold: (room: Room) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(request.headers.get("content-length"));
  let room: Room | null = null;
  let covered = rules.free;
  const cover = async (size: number) => {
    if (size > rules.limit) {
      throw new HttpError(413);
    }
    if (size <= covered) {
      return;
    }
    if (room) {
      if (!room.grow(size - covered)) {
        throw rules.busy();
      }
    } else {
      room = await rules.enter(size);
      if (!room) {
        throw rules.busy();
      }
      hold(room);
    }
    covered = size;
  };
  await cover(declared);

  const reader = request.body?.getReader();
  const next = async () => {
    const part = await reader?.read().catch(() => {
      throw new HttpError(400);
    });
    return part?.value;
  };
  let bytes = new Uint8Array(declared);
  let size = 0;
  try {
    let part = await next();
    while (part) {
      const end = size + part.length;
      await cover(end);
      if (end > bytes.length) {
        // Doubling, not a list of parts: a client may send one byte at a time.
        const longer = new Uint8Array(Math.min(Math.max(end, 2 * bytes.length), rules.limit));
        longer.set(bytes.subarray(0, size));
        bytes = longer;
      }
      bytes.set(part, size);
      size = end;
      part = await next();
    }
  } finally {
    void reader?.cancel().catch(() => {});
  }
  return bytes.subarray(0, size);
}
