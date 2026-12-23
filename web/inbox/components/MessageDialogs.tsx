// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { Button, Dialog, Loader } from "@cloudflare/kumo";
import { DownloadSimpleIcon, XIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { Attachment, Message } from "@/inbox/types";
import { IconButton } from "@/web/inbox/components/IconButton";
import { api, errorText } from "@/web/inbox/lib/api";

/** Enough for every header and a normal text; the download has all of it. */
const SHOWN_BYTES = 256 * 1024;

async function sourceText(slug: string, message: string, signal: AbortSignal): Promise<string> {
  const reader = (await api.raw(slug, message, signal)).body?.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let part = await reader?.read();
  while (part?.value && text.length < SHOWN_BYTES) {
    text += decoder.decode(part.value, { stream: true });
    part = text.length < SHOWN_BYTES ? await reader?.read() : undefined;
  }
  void reader?.cancel();
  return text.length < SHOWN_BYTES
    ? text
    : `${text.slice(0, SHOWN_BYTES)}\n\n[Shortened. Download it to see the rest.]`;
}

function DownloadLink({ href, name }: { readonly href: string; readonly name: string }) {
  return (
    <a
      href={href}
      download={name}
      className="inline-flex h-9 items-center gap-2 rounded-md border border-kumo-line px-3 text-sm font-medium text-kumo-default no-underline hover:bg-kumo-tint max-md:h-11"
    >
      <DownloadSimpleIcon size={16} aria-hidden />
      Download
    </a>
  );
}

function WideDialog({
  title,
  download,
  onClose,
  children,
}: {
  readonly title: string;
  readonly download: ReactNode;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog
        size="xl"
        className="flex max-h-[calc(var(--viewport-height,100dvh)-2rem)] w-[calc(100vw-2rem)] max-w-4xl flex-col p-0"
      >
        <header className="flex items-center gap-3 border-b border-kumo-line py-2 pr-2 pl-4">
          <Dialog.Title className="min-w-0 flex-1 truncate text-base font-semibold">
            {title}
          </Dialog.Title>
          {download}
          <IconButton label="Close" icon={XIcon} hasTooltip={false} onClick={onClose} />
        </header>
        <div className="min-h-0 flex-1 overflow-auto">{children}</div>
      </Dialog>
    </Dialog.Root>
  );
}

export function SourceDialog({
  slug,
  message,
  onClose,
}: {
  readonly slug: string;
  readonly message: Message;
  readonly onClose: () => void;
}) {
  const source = useQuery({
    queryKey: ["source", slug, message.uuid],
    queryFn: ({ signal }) => sourceText(slug, message.uuid, signal),
    staleTime: Infinity,
    gcTime: 0,
  });
  return (
    <WideDialog
      title="Original message"
      download={<DownloadLink href={api.rawUrl(slug, message.uuid)} name="message.eml" />}
      onClose={onClose}
    >
      {source.isPending ? (
        <div className="grid h-40 place-items-center">
          <Loader aria-label="Loading" />
        </div>
      ) : source.isError ? (
        <div className="space-y-3 p-6 text-center text-sm text-kumo-subtle">
          <p>{errorText(source.error)}</p>
          <Button onClick={() => void source.refetch()}>Try again</Button>
        </div>
      ) : (
        <pre
          tabIndex={0}
          className="p-4 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap text-kumo-default"
        >
          {source.data}
        </pre>
      )}
    </WideDialog>
  );
}

export function PictureDialog({
  slug,
  file,
  onClose,
}: {
  readonly slug: string;
  readonly file: Attachment;
  readonly onClose: () => void;
}) {
  const url = api.attachmentUrl(slug, file.uuid);
  return (
    <WideDialog
      title={file.filename}
      download={<DownloadLink href={url} name={file.filename} />}
      onClose={onClose}
    >
      <div className="grid place-items-center bg-kumo-recessed p-4">
        <img src={url} alt={file.filename} className="max-h-[75dvh] max-w-full object-contain" />
      </div>
    </WideDialog>
  );
}
