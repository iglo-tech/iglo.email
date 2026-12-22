import type { Verdicts } from "@/inbox/deliver";

export interface Notice {
  id: string;
  bucket: string;
  key: string;
  received: Date;
  recipients: Array<string>;
  verdicts: Verdicts;
  encrypted?: boolean;
}

export interface Transport {
  list(
    token?: string,
  ): Promise<{ objects: Array<{ key: string; modified: Date }>; next?: string | undefined }>;
  probe(key: string): Promise<boolean>;
  read(key: string): Promise<Uint8Array | null>;
  remove(key: string): Promise<void>;
}

export const encryptionHint =
  "Leave Message encryption off in the SES receipt rule. Use the S3 bucket’s server-side encryption.";
export const noHeaders = "No mail header found. Inspect the object before discarding it.";
export class UnsafeObjectError extends Error {
  constructor(readonly reason: "encrypted" | "headerless") {
    super(reason === "encrypted" ? encryptionHint : noHeaders);
  }
}
