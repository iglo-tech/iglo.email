import type { Verdicts } from "@/inbox/deliver";

export interface Notice {
  id: string;
  bucket: string;
  key: string;
  received: Date;
  recipients: Array<string>;
  verdicts: Verdicts;
}

export interface Transport {
  list(
    token?: string,
  ): Promise<{ objects: Array<{ key: string; modified: Date }>; next?: string | undefined }>;
  read(key: string): Promise<Uint8Array | null>;
  remove(key: string): Promise<void>;
}
