import { Button, useKumoToastManager } from "@cloudflare/kumo";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import type { UnroutedMessage } from "@/inbox/types";
import { ConfirmDialog } from "@/web/inbox/components/ConfirmDialog";
import { LoadError, Loading } from "@/web/inbox/components/Loading";
import { formatAddress } from "@/web/inbox/lib/addresses";
import { api, errorText } from "@/web/inbox/lib/api";
import { messageDate, plural } from "@/web/inbox/lib/format";
import { settingsPath } from "@/web/inbox/lib/navigation";
import { keys, useSummary } from "@/web/inbox/lib/queries";

export function UnroutedSettings() {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const waiting = useSummary().data?.waiting ?? 0;
  const unrouted = useQuery({ queryKey: keys.unrouted, queryFn: api.unrouted });
  const [doomed, setDoomed] = useState<UnroutedMessage | null>(null);
  const [busy, setBusy] = useState<number | null>(null);

  const change = async (message: UnroutedMessage, run: () => Promise<string>) => {
    setBusy(message.id);
    try {
      toasts.add({ title: await run() });
    } catch (error) {
      toasts.add({ title: "That didn't work", description: errorText(error), variant: "error" });
    }
    setBusy(null);
    await Promise.all([
      client.invalidateQueries({ queryKey: keys.unrouted }),
      client.invalidateQueries({ queryKey: keys.summary }),
    ]);
  };

  return (
    <div>
      <p className="mb-5 text-sm text-kumo-subtle">
        This mail reached the server, but no mailbox takes the address it was sent to. Add the
        address and it's delivered by itself.
      </p>
      {waiting > 0 && (
        <p className="mb-5 text-sm text-kumo-subtle" role="status">
          {plural(waiting, "more message")} {waiting === 1 ? "is" : "are"} being delivered right
          now.
        </p>
      )}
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
            <li key={message.id} className="px-4 py-3 text-sm">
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
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  className="max-md:h-11"
                  loading={busy === message.id}
                  onClick={() =>
                    void change(message, async () =>
                      (await api.retryUnrouted(message.id)).delivered
                        ? "Delivered to the mailbox"
                        : "Still no mailbox takes this address",
                    )
                  }
                >
                  Try again
                </Button>
                <Link
                  to={`${settingsPath("mailboxes")}?${new URLSearchParams({ edit: "", address: message.recipients[0] ?? "" })}`}
                  className="inline-flex h-7 items-center rounded-md px-2 font-medium text-kumo-link no-underline hover:underline max-md:h-11"
                >
                  Add this address
                </Link>
                <Button
                  size="sm"
                  variant="ghost"
                  className="ml-auto max-md:h-11"
                  onClick={() => setDoomed(message)}
                >
                  Delete
                </Button>
              </div>
            </li>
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
        You can't get it back.
      </ConfirmDialog>
    </div>
  );
}
