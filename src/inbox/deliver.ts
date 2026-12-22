import type { StoredFile } from "@/inbox/files";
import type { InboxStore } from "@/inbox/store";
import type { Folder, Address } from "@/inbox/types";
import { MAX_RAW } from "@/inbox/mime";
import { parseInChild } from "@/inbox/parser";

export interface Verdicts {
  spam?: string;
  virus?: string;
  spf?: string;
  dkim?: string;
  dmarc?: string;
  policy?: string;
}
export interface DeliveryMeta {
  mailbox: string;
  deliveredTo?: string;
  verdicts?: Verdicts;
  imported?: boolean;
  folder?: Folder;
  read?: boolean;
  starred?: boolean;
  direction?: "outbound" | "inbound";
  receivedAt?: Date;
}
export interface Delivery {
  message: string;
  thread: string;
  duplicate: boolean;
  push: { from: Address; subject: string; snippet: string } | null;
}
export function spam(v: Verdicts) {
  return (
    v.spam === "FAIL" ||
    v.virus === "FAIL" ||
    (v.dmarc === "FAIL" && ["quarantine", "reject"].includes(v.policy?.toLowerCase() ?? ""))
  );
}
export class ParserSlot {
  private busy = false;
  private readonly live: Array<() => void> = [];
  private readonly imports: Array<() => void> = [];

  async run(imported: boolean, work: () => Promise<Delivery>) {
    if (this.busy) {
      const queue = imported ? this.imports : this.live;
      const waiting = Promise.withResolvers<void>();
      queue.push(waiting.resolve);
      await waiting.promise;
    }
    this.busy = true;
    try {
      return await work();
    } finally {
      const next = this.live.shift() ?? this.imports.shift();
      if (next) {
        next();
      } else {
        this.busy = false;
      }
    }
  }
}

export function createDelivery(
  store: InboxStore,
  command?: Array<string>,
  slot = new ParserSlot(),
) {
  const deliver = async (raw: Uint8Array | Blob, meta: DeliveryMeta): Promise<Delivery> => {
    store.checkActive();
    if ("arrayBuffer" in raw && raw.size > MAX_RAW) {
      throw new RangeError("Message too large");
    }
    const bytes = "arrayBuffer" in raw ? new Uint8Array(await raw.arrayBuffer()) : raw;
    store.checkActive();
    if (bytes.length > MAX_RAW) {
      throw new RangeError("Message too large");
    }
    const hash = "sha256:" + new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const replay = store.duplicate(meta, hash);
    if (replay) {
      return replay;
    }
    const mail = await parseInChild(bytes, store.clock, command);
    store.checkActive();
    const identity =
      mail.id && !mail.failed
        ? Bun.SHA256.hash(
            JSON.stringify([mail.id.toLowerCase(), mail.date, mail.from, mail.subject]),
            "hex",
          )
        : hash;
    const files: Array<StoredFile> = [];
    try {
      files.push(await store.files.put(bytes, true));
      for (const part of mail.attachments) {
        store.checkActive();
        files.push(await store.files.put(part.bytes));
      }
      store.checkActive();
      const result = store.receive(mail, meta, identity, hash, files, bytes.length);
      if (!result.duplicate) {
        files.length = 0;
      }
      return result;
    } finally {
      await store.files.discard(files.map((f) => f.name));
    }
  };
  return async (raw: Uint8Array | Blob, meta: DeliveryMeta) => {
    store.checkActive();
    return slot.run(!!meta.imported, () => deliver(raw, meta));
  };
}
