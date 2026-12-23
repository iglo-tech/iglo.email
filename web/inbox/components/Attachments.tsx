// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { FileIcon, FilePdfIcon, ImageIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import type { Attachment } from "@/inbox/types";
import { fileSize } from "@/web/inbox/lib/format";
import type { AbsentFile, Upload } from "@/web/inbox/state/draft";

export const isPicture = (file: Attachment): boolean =>
  /^image\/(png|jpe?g|gif|webp|avif)$/.test(file.content_type);

function FileGlyph({ type }: { readonly type: string }) {
  const Glyph = type.startsWith("image/")
    ? ImageIcon
    : type === "application/pdf"
      ? FilePdfIcon
      : FileIcon;
  return <Glyph size={16} className="shrink-0 text-kumo-subtle" aria-hidden />;
}

const box =
  "flex min-w-0 max-w-full items-center gap-2 rounded-md border border-kumo-line px-3 py-2 text-sm max-md:min-h-11";

function Name({ children }: { readonly children: string }) {
  return (
    <span className="max-w-52 truncate font-medium text-kumo-default" title={children}>
      {children}
    </span>
  );
}

/** The files of a received or sent message: pictures open here, everything else downloads. */
export function AttachmentList({
  files,
  isBlocked,
  urlOf,
  onPreview,
}: {
  readonly files: ReadonlyArray<Attachment>;
  readonly isBlocked: boolean;
  readonly urlOf: (file: Attachment) => string;
  readonly onPreview: (file: Attachment) => void;
}) {
  if (files.length === 0) {
    return null;
  }
  return (
    <ul className="mt-4 flex flex-wrap gap-2" aria-label="Attachments">
      {files.map((file) => {
        const content = (
          <>
            <FileGlyph type={file.content_type} />
            <Name>{file.filename}</Name>
            <span className="shrink-0 text-kumo-subtle">{fileSize(file.size)}</span>
          </>
        );
        return (
          <li key={file.uuid} className="min-w-0 max-w-full">
            {isBlocked ? (
              <span className={`${box} opacity-60`}>{content}</span>
            ) : isPicture(file) ? (
              <button
                type="button"
                className={`${box} hover:bg-kumo-tint`}
                onClick={() => onPreview(file)}
              >
                {content}
              </button>
            ) : (
              <a
                className={`${box} no-underline hover:bg-kumo-tint`}
                href={urlOf(file)}
                download={file.filename}
              >
                {content}
              </a>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const removeButton = (name: string, onClick: () => void, isDisabled = false) => (
  <button
    type="button"
    aria-label={`Remove ${name}`}
    disabled={isDisabled}
    className="disabled:opacity-50 -mr-2 grid size-7 shrink-0 place-items-center rounded text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default max-md:size-10"
    onClick={onClick}
  >
    <XIcon size={14} aria-hidden />
  </button>
);

/** The files of a draft, with uploads on their way. */
export function DraftFiles({
  files,
  uploads,
  missing,
  isLocked,
  onRemove,
  onDropUpload,
  onDropMissing,
}: {
  readonly files: ReadonlyArray<Attachment>;
  readonly uploads: ReadonlyArray<Upload>;
  readonly missing: ReadonlyArray<AbsentFile>;
  /** The draft is being sent or moved. An upload that holds that up can still be given up. */
  readonly isLocked: boolean;
  readonly onRemove: (uuid: string) => void;
  readonly onDropUpload: (id: string) => void;
  readonly onDropMissing: (id: string) => void;
}) {
  if (files.length + uploads.length + missing.length === 0) {
    return null;
  }
  return (
    <ul className="flex flex-wrap gap-2 px-4 pb-3 md:px-6" aria-label="Attachments">
      {files.map((file) => (
        <li key={file.uuid} className={box}>
          <FileGlyph type={file.content_type} />
          <Name>{file.filename}</Name>
          <span className="shrink-0 text-kumo-subtle">{fileSize(file.size)}</span>
          {removeButton(file.filename, () => onRemove(file.uuid), isLocked)}
        </li>
      ))}
      {missing.map((file) => (
        <li key={file.id} className={`${box} ${file.isUnknown ? "" : "border-kumo-danger"}`}>
          <WarningCircleIcon
            size={16}
            className={`shrink-0 ${file.isUnknown ? "text-kumo-subtle" : "text-kumo-danger"}`}
            aria-hidden
          />
          <Name>{file.name}</Name>
          <span className={`shrink-0 ${file.isUnknown ? "text-kumo-subtle" : "text-kumo-danger"}`}>
            {file.isUnknown ? "Checking…" : "Not attached"}
          </span>
          {removeButton(file.name, () => onDropMissing(file.id), isLocked)}
        </li>
      ))}
      {uploads.map((upload) => (
        <li
          key={upload.id}
          className={`${box} relative overflow-hidden ${upload.error ? "border-kumo-danger" : ""}`}
        >
          {upload.error ? (
            <WarningCircleIcon size={16} className="shrink-0 text-kumo-danger" aria-hidden />
          ) : (
            <FileGlyph type="" />
          )}
          <Name>{upload.name}</Name>
          <span
            role={upload.error ? "alert" : undefined}
            className={upload.error ? "text-kumo-danger" : "shrink-0 text-kumo-subtle tabular-nums"}
          >
            {upload.error ?? `${Math.round(upload.progress * 100)}%`}
          </span>
          {removeButton(upload.name, () => onDropUpload(upload.id))}
          {!upload.error && (
            <span
              role="progressbar"
              aria-label={`Uploading ${upload.name}`}
              aria-valuenow={Math.round(upload.progress * 100)}
              className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-kumo-brand transition-transform"
              style={{ transform: `scaleX(${upload.progress})` }}
            />
          )}
        </li>
      ))}
    </ul>
  );
}
