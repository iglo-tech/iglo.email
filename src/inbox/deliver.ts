import type { InboxStore } from "@/inbox/store";
import type { Folder, Address } from "@/inbox/types";
import { MAX_RAW } from "@/inbox/mime";
import type { ParsedMail } from "@/inbox/mime";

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
export async function parseInWorker(raw: Uint8Array) {
  if (raw.length > MAX_RAW) {
    throw new RangeError("Message too large");
  }
  const worker = new Worker(new URL("mime-worker.ts", import.meta.url));
  try {
    return await new Promise<ParsedMail>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<ParsedMail>) => resolve(e.data);
      worker.onerror = (e) => {
        e.preventDefault();
        reject(new Error("Inbox parser stopped"));
      };
      worker.postMessage(raw);
    });
  } finally {
    worker.terminate();
  }
}
export function createDelivery(store: InboxStore) {
  return async (raw: Uint8Array | Blob, meta: DeliveryMeta): Promise<Delivery> => {
    store.checkActive();
    if ("arrayBuffer" in raw && raw.size > MAX_RAW) {
      throw new RangeError("Message too large");
    }
    const bytes = "arrayBuffer" in raw ? new Uint8Array(await raw.arrayBuffer()) : raw;
    store.checkActive();
    const mail = await parseInWorker(bytes);
    store.checkActive();
    const hash = "sha256:" + new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const identity = mail.id
      ? Bun.SHA256.hash(JSON.stringify([mail.id, mail.date, mail.from, mail.subject]), "hex")
      : hash;
    const replay = store.duplicate(meta, identity);
    if (replay) {
      return replay;
    }
    const files: Array<string> = [];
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
      await store.files.discard(files);
    }
  };
}
