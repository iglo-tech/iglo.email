import { Banner, Button, useKumoToastManager } from "@cloudflare/kumo";
import { ShieldWarningIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { formatAddress } from "@/inbox/reply";
import { ADDRESS_MOVED } from "@/inbox/types";
import type { UnroutedMessage, WaitingMessage } from "@/inbox/types";
import { ConfirmDialog } from "@/web/inbox/components/ConfirmDialog";
import { EmailFrame } from "@/web/inbox/components/EmailFrame";
import { LoadError, Loading } from "@/web/inbox/components/Loading";
import { SourceDialog } from "@/web/inbox/components/MessageDialogs";
import { Notice } from "@/web/inbox/components/Notice";
import { api, errorText } from "@/web/inbox/lib/api";
import { domainOf, messageDate } from "@/web/inbox/lib/format";
import { settingsPath } from "@/web/inbox/lib/navigation";
import { keys, useSummary } from "@/web/inbox/lib/queries";

/** Mail that arrived over ten minutes ago, or failed, and isn't in every mailbox it is for. */
function WaitingMail({
  retry,
  busy,
}: {
  retry: (id: number, repair: boolean) => void;
  busy: number | null;
}) {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const count = useSummary().data?.waiting ?? 0;
  const waiting = useQuery({
    queryKey: keys.waiting,
    queryFn: api.waiting,
    enabled: count > 0,
  });
  const [doomed, setDoomed] = useState<WaitingMessage | null>(null);
  if (count === 0) {
    return null;
  }
  const dismiss = async (message: WaitingMessage) => {
    try {
      await api.dismissWaiting(message.id);
      toasts.add({ title: "Dismissed" });
    } catch (error) {
      toasts.add({ title: "That didn't work", description: errorText(error), variant: "error" });
    }
    await Promise.all([
      client.invalidateQueries({ queryKey: keys.waiting }),
      client.invalidateQueries({ queryKey: keys.summary }),
    ]);
  };
  return (
    <section className="mb-10" aria-labelledby="late-mail">
      <h2 id="late-mail" className="mb-1 text-base font-semibold">
        Late mail
      </h2>
      <p className="mb-4 text-sm text-kumo-subtle">
        This mail reached the server, but isn't in every mailbox it should be in. The reason is
        given with each message. The ID helps you find it in Amazon S3.
      </p>
      {waiting.isPending ? (
        <Loading label="Loading" />
      ) : waiting.isError ? (
        <LoadError error={waiting.error} onRetry={() => void waiting.refetch()} />
      ) : (
        <ul className="divide-y divide-kumo-line rounded-lg border border-kumo-line">
          {waiting.data.map((message) => (
            <li key={message.id} className="px-4 py-3 text-sm">
              <div className="flex items-baseline justify-between gap-3">
                <p className="min-w-0 break-words font-medium">{waitingText(message.reason)}</p>
                <time className="shrink-0 text-xs text-kumo-subtle">
                  {messageDate(message.received_at)}
                </time>
              </div>
              {message.recipients?.length > 0 && (
                <p className="break-all text-kumo-subtle">
                  {message.retry_repair ? "Repair pending for" : "Still waiting for delivery to"}{" "}
                  {message.recipients.join(", ")}
                </p>
              )}
              <div className="mt-1 flex flex-wrap items-center gap-3">
                <p className="mr-auto min-w-0 break-all text-xs text-kumo-subtle">
                  ID {message.ses_id}
                </p>
                {(message.retry_repair || hasMoved(message)) && (
                  <Button
                    size="sm"
                    className="max-md:h-11"
                    loading={busy === message.id}
                    onClick={() => retry(message.id, message.retry_repair)}
                  >
                    Try again
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  className="max-md:h-11"
                  onClick={() => setDoomed(message)}
                >
                  {message.dismiss_label}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        isOpen={doomed !== null}
        title="Stop trying to deliver this?"
        confirm={doomed?.dismiss_label ?? "Dismiss"}
        isDestructive
        onClose={() => setDoomed(null)}
        onConfirm={async () => {
          if (doomed) {
            await dismiss(doomed);
          }
        }}
      >
        {doomed?.delete_from_s3
          ? "It isn't a mail message, so it's deleted from Amazon S3 too. You can't get it back."
          : "We won't try to deliver it again. This deletes nothing in Amazon S3."}
      </ConfirmDialog>
    </section>
  );
}

/**
 * Reads both lists again with every new summary: mail moves between them on the server, and the counts
 * can stay the same meanwhile.
 */
function useFreshLists(): void {
  const client = useQueryClient();
  const { dataUpdatedAt } = useSummary();
  const read = useRef(dataUpdatedAt);
  useEffect(() => {
    if (read.current !== dataUpdatedAt) {
      read.current = dataUpdatedAt;
      void client.invalidateQueries({ queryKey: keys.unrouted });
      void client.invalidateQueries({ queryKey: keys.waiting });
    }
  }, [client, dataUpdatedAt]);
}

/** The server's reason, with what became of the message where it doesn't say. */
function waitingText(reason: string): string {
  if (reason.startsWith(ADDRESS_MOVED)) {
    const failure = reason.slice(ADDRESS_MOVED.length).trim();
    return (
      ADDRESS_MOVED +
      " " +
      (failure === "Retrying"
        ? "Check S3 access and whether the project is on hold, then choose Try again."
        : failure)
    );
  }
  if (reason === "Retrying") {
    // The reason hides the cause, and neither of the two likely ones ends by itself. Once it does, mail
    // for an address that moved goes to the list below instead of a mailbox.
    return "It couldn't be delivered yet. The server keeps trying. If this stays, check S3 access and whether the project is on hold. If it then shows up below, it needs your decision there.";
  }
  if (reason === "Object missing") {
    return "It couldn't be delivered: the original is no longer in Amazon S3.";
  }
  if (reason.startsWith("Leave Message encryption off")) {
    return `It couldn't be delivered: the original is encrypted. For new mail: ${reason}`;
  }
  return reason.includes("Repair mail from S3")
    ? `${reason} You find that in the instance's settings, under Inbox.`
    : reason;
}

/** The server then delivers only on a retry, and only once a mailbox takes the address. */
const hasMoved = (message: UnroutedMessage | WaitingMessage) =>
  message.reason?.includes(ADDRESS_MOVED) ?? false;

function UnroutedRow({
  message,
  busy,
  retry,
  onDelete,
}: {
  readonly message: UnroutedMessage;
  readonly busy: number | null;
  readonly retry: (id: number) => void;
  readonly onDelete: (message: UnroutedMessage) => void;
}) {
  const [isOpen, setOpen] = useState(false);
  const [isSourceOpen, setSourceOpen] = useState(false);
  const [showImages, setShowImages] = useState(false);
  const preview = useQuery({
    queryKey: keys.unroutedPreview(message.id),
    queryFn: ({ signal }) => api.unroutedPreview(message.id, signal),
    enabled: isOpen,
    staleTime: Infinity,
  });
  const data = preview.data;
  return (
    <li className="px-4 py-3 text-sm">
      <div className="flex items-baseline justify-between gap-3">
        <p className="min-w-0 truncate font-medium">{message.subject || "(no subject)"}</p>
        <time className="shrink-0 text-xs text-kumo-subtle">
          {messageDate(message.received_at)}
        </time>
      </div>
      <p className="break-words text-kumo-subtle">From {formatAddress(message.from)}</p>
      <p className="break-words text-kumo-subtle">
        To <span className="text-kumo-default">{message.recipients.join(", ")}</span>
      </p>
      {message.reason && <p className="mt-1 break-words">{message.reason}</p>}
      {hasMoved(message) && (
        <p className="mt-1 text-kumo-subtle">
          It waits until you choose "Try again". Before that, make sure that the right mailbox takes
          the address, or add the address if none does.
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="ghost"
          className="max-md:h-11"
          aria-expanded={isOpen}
          onClick={() => setOpen((value) => !value)}
        >
          {isOpen ? "Hide message" : "Read message"}
        </Button>
        <Button
          size="sm"
          className="max-md:h-11"
          loading={busy === message.id}
          onClick={() => retry(message.id)}
        >
          Try again
        </Button>
        {!hasMoved(message) && (
          <Link
            to={`${settingsPath("mailboxes")}?${new URLSearchParams({ edit: "", address: message.recipients[0] ?? "" })}`}
            className="inline-flex h-7 items-center rounded-md px-2 font-medium text-kumo-link no-underline hover:underline max-md:h-11"
          >
            Add this address
          </Link>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto max-md:h-11"
          onClick={() => onDelete(message)}
        >
          Delete
        </Button>
      </div>
      {isOpen && (
        <div className="mt-4">
          {preview.isError && !preview.isFetching && (
            <p className="text-sm text-kumo-subtle">
              {errorText(preview.error)}{" "}
              <button
                type="button"
                className="font-medium text-kumo-link hover:underline"
                onClick={() => void preview.refetch()}
              >
                Load again
              </button>
            </p>
          )}
          {data?.has_virus && (
            <Banner
              variant="error"
              icon={<ShieldWarningIcon size={18} weight="fill" aria-hidden />}
              title="This message contains a virus"
              description="Its files can't be opened. Don't follow its links, and delete it."
            />
          )}
          {data?.sender_check === "unverified" && (
            <Banner
              className="mt-3"
              variant="alert"
              icon={<WarningCircleIcon size={18} weight="fill" aria-hidden />}
              title={`We couldn't verify that this came from ${domainOf(message.from.address)}`}
              description="Someone may be pretending to be this sender. Be careful with links, files and requests for money."
            />
          )}
          {data?.has_remote_images && !showImages && (
            <Notice>
              <span className="min-w-0 flex-1 self-center">
                Images are hidden, so the sender can't see that you opened this.
              </span>
              <Button size="sm" className="max-md:h-11" onClick={() => setShowImages(true)}>
                Show images
              </Button>
            </Notice>
          )}
          {!data && preview.isFetching && <Loading label="Loading" />}
          {data && (
            <div className="mt-4">
              <EmailFrame
                key={String(showImages)}
                url={api.unroutedDocumentUrl(message.id, showImages)}
                title={`Message from ${formatAddress(message.from)}`}
                whenBlank={
                  !(data.has_remote_images && !showImages) &&
                  !data.has_virus && (
                    <Notice>
                      <span className="min-w-0 flex-1 self-center">
                        This message can't be shown here. Its text may be in the original.
                      </span>
                    </Notice>
                  )
                }
              />
            </div>
          )}
          {data && data.attachments.length > 0 && (
            <p className="mt-3 break-words text-kumo-subtle">
              Attachments: {data.attachments.map((file) => file.filename).join(", ")}
            </p>
          )}
          {data && !data.has_virus && (
            <Button
              size="sm"
              variant="ghost"
              className="mt-3 max-md:h-11"
              onClick={() => setSourceOpen(true)}
            >
              Show original
            </Button>
          )}
          {isSourceOpen && (
            <SourceDialog
              url={api.unroutedRawUrl(message.id)}
              onClose={() => setSourceOpen(false)}
            />
          )}
        </div>
      )}
    </li>
  );
}

export function UnroutedSettings() {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  useFreshLists();
  const unrouted = useQuery({ queryKey: keys.unrouted, queryFn: api.unrouted });
  const [doomed, setDoomed] = useState<UnroutedMessage | null>(null);
  const [busy, setBusy] = useState<number | null>(null);

  const change = async (message: { readonly id: number }, run: () => Promise<string>) => {
    setBusy(message.id);
    try {
      toasts.add({ title: await run() });
    } catch (error) {
      toasts.add({ title: "That didn't work", description: errorText(error), variant: "error" });
    }
    setBusy(null);
    await Promise.all([
      client.invalidateQueries({ queryKey: keys.unrouted }),
      client.invalidateQueries({ queryKey: keys.waiting }),
      client.invalidateQueries({ queryKey: keys.summary }),
    ]);
  };

  const retry = (id: number, repair = false) =>
    void change({ id }, async () => {
      const { delivered } = await api.retryUnrouted(id);
      if (repair) {
        return "The server checked the message.";
      }
      return delivered ? "Delivered to the mailbox" : "It isn't delivered yet";
    });
  return (
    <div>
      <WaitingMail retry={retry} busy={busy} />
      <h2 className="mb-1 text-base font-semibold">Mail without a mailbox</h2>
      <p className="mb-5 text-sm text-kumo-subtle">
        This mail reached the server, but isn't in a mailbox for the address below. Add a new
        address and its mail is delivered by itself. Where a reason is given, read it first. Choose
        "Read message" to see a message before deciding about it.
      </p>
      {unrouted.isPending ? (
        <Loading label="Loading" />
      ) : unrouted.isError ? (
        <LoadError error={unrouted.error} onRetry={() => void unrouted.refetch()} />
      ) : unrouted.data.length === 0 ? (
        <p className="rounded-lg border border-dashed border-kumo-line px-4 py-10 text-center text-sm text-kumo-subtle">
          Nothing here. All your mail has a mailbox.
        </p>
      ) : (
        <ul className="divide-y divide-kumo-line rounded-lg border border-kumo-line">
          {unrouted.data.map((message) => (
            <UnroutedRow
              key={message.id}
              message={message}
              busy={busy}
              retry={retry}
              onDelete={setDoomed}
            />
          ))}
        </ul>
      )}
      <ConfirmDialog
        isOpen={doomed !== null}
        title="Delete this message?"
        confirm="Delete"
        isDestructive
        onClose={() => setDoomed(null)}
        onConfirm={async () => {
          if (doomed) {
            await change(doomed, async () => {
              await api.discardUnrouted(doomed.id);
              return "Message deleted";
            });
          }
        }}
      >
        You can't get it back. A copy that already reached another mailbox stays there.
      </ConfirmDialog>
    </div>
  );
}
