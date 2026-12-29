export interface EmlFields {
  direction: "inbound" | "outbound";
  folder: "inbox" | "archive";
  read: boolean;
  starred: boolean;
  received_at?: string;
}
interface Entry extends EmlFields {
  sha256: string;
  size: number;
  received_at: string;
}
export interface Original {
  file: File;
  fields: EmlFields;
  digest: string;
}
const maxBytes = 40 * 1024 * 1024;
const invalid = "Choose a JSON array with one valid metadata record for each message.";
export class SelectionError extends Error {}
function entry(value: unknown): value is Entry {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 7 ||
    !(
      "sha256" in value &&
      typeof value.sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(value.sha256)
    ) ||
    !(
      "size" in value &&
      typeof value.size === "number" &&
      Number.isSafeInteger(value.size) &&
      value.size > 0 &&
      value.size <= maxBytes
    ) ||
    !("direction" in value && (value.direction === "inbound" || value.direction === "outbound")) ||
    !("folder" in value && (value.folder === "inbox" || value.folder === "archive")) ||
    !("read" in value && typeof value.read === "boolean") ||
    !("starred" in value && typeof value.starred === "boolean") ||
    !("received_at" in value && typeof value.received_at === "string")
  ) {
    return false;
  }
  const iso =
    value.received_at.length === 20 ? value.received_at.replace(/Z$/, ".000Z") : value.received_at;
  return (
    iso.length === 24 && Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString() === iso
  );
}
export async function metadata(file: File, count: number) {
  if (!file.size || file.size > maxBytes) {
    throw new SelectionError("Choose a nonempty metadata file up to 40 MiB.");
  }
  const text = await file.text();
  let rows: unknown;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new SelectionError(invalid);
  }
  if (!Array.isArray(rows) || rows.length !== count) {
    throw new SelectionError(invalid);
  }
  const byHash = new Map<string, Entry>();
  for (const row of rows) {
    if (!entry(row)) {
      throw new SelectionError(invalid);
    }
    if (byHash.has(row.sha256)) {
      throw new SelectionError("The metadata repeats a message digest.");
    }
    byHash.set(row.sha256, row);
  }
  return byHash;
}
export async function originalBytes(file: File) {
  if (!file.size || file.size > maxBytes) {
    throw new SelectionError("Each message must be nonempty and at most 40 MiB.");
  }
  const bytes = await file.arrayBuffer();
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const digest = Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
  return { bytes, digest };
}
export async function matchFiles(
  files: ReadonlyArray<File>,
  manifest: File | undefined,
  manual: EmlFields,
  signal: AbortSignal,
) {
  const records = manifest ? await metadata(manifest, files.length) : null;
  const seen = new Set<string>();
  const originals: Array<Original> = [];
  for (const file of files) {
    signal.throwIfAborted();
    const { digest } = await originalBytes(file);
    if (seen.has(digest)) {
      throw new SelectionError("Choose each original only once.");
    }
    seen.add(digest);
    const row = records?.get(digest);
    if (records && row?.size !== file.size) {
      throw new SelectionError(
        "The files do not match the metadata. Check the original bytes and sizes.",
      );
    }
    originals.push({ file, digest, fields: row ?? manual });
  }
  return originals;
}
