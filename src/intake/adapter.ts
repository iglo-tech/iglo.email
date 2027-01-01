import type { Verdicts } from "@/inbox/deliver";

export interface Notice {
  id: string;
  bucket: string;
  key: string;
  received: Date;
  unknownReceipt?: boolean;
  recipients: Array<string>;
  verdicts: Verdicts;
  /** The SES notice's envelope MAIL FROM (`mail.source`), normalized; empty for a sweep. */
  envelopeFrom: string;
  encrypted?: boolean;
}

export interface Transport {
  list(
    token?: string,
  ): Promise<{ objects: Array<{ key: string; modified: Date }>; next?: string | undefined }>;
  probe(key: string): Promise<boolean>;
  read(key: string): Promise<Uint8Array<ArrayBuffer> | null>;
  remove(key: string): Promise<void>;
}

export const encryptionHint =
  "Leave Message encryption off in the SES receipt rule. Use the S3 bucket’s server-side encryption.";
export const noHeaders =
  "No valid first mail header. Upload a corrected copy under a new name in the same S3 prefix. The sweep picks it up after 70 minutes. Dismissing this warning deletes the original from S3.";
export class UnsafeObjectError extends Error {
  constructor(readonly reason: "encrypted" | "headerless") {
    super(reason === "encrypted" ? encryptionHint : noHeaders);
  }
}
