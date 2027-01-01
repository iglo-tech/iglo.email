import { Button, Dialog, DropdownMenu, useKumoToastManager } from "@cloudflare/kumo";
import {
  BellSlashIcon,
  GlobeIcon,
  ProhibitIcon,
  ShieldCheckIcon,
  UserGearIcon,
  WarningOctagonIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { ProjectThread } from "@/inbox/types";
import { IconButton } from "@/web/inbox/components/IconButton";
import type { ScopedRow } from "@/web/inbox/lib/access";
import { api, errorText } from "@/web/inbox/lib/api";
import { plural } from "@/web/inbox/lib/format";
import { usePlace } from "@/web/inbox/lib/navigation";
import { invalidateProject, keys, useSenderTrust } from "@/web/inbox/lib/queries";

interface Person {
  /** The newest inbound sender's address. */
  readonly sender: string;
  readonly senderName?: string | undefined;
  readonly sourceUuid?: string | undefined;
}

/** What can be decided about the person who wrote, not about this one conversation. */
export function SenderActions({
  row,
  ...newest
}: {
  readonly row: ProjectThread & Pick<ScopedRow, "projects">;
} & Person) {
  const { selection, closeThread } = usePlace();
  // Somebody else's mail can arrive while a dialog is open, which must keep to the one it names.
  const [asked, setAsked] = useState<Person | null>(null);
  const [isBlocking, setBlocking] = useState(false);
  const [spamKind, setSpamKind] = useState<"address" | "domain" | null>(null);
  const isAsking = isBlocking || spamKind !== null;
  const { sender, senderName, sourceUuid } = (isAsking && asked) || newest;
  const senderDomain = sender.slice(sender.lastIndexOf("@") + 1);
  const [ruleAction, setRuleAction] = useState<"block" | "mute">("block");
  const [blockKind, setBlockKind] = useState<"address" | "domain">("address");
  const [blockScope, setBlockScope] = useState<"instance" | "project" | "mailbox">("instance");
  // The whole-inbox view has no project of its own; the conversation says whose it is.
  const projects = row.projects ? row.projects.map(({ slug }) => slug) : [row.project];
  const [blockProject, setBlockProject] = useState(projects[0] ?? "");
  const [blockError, setBlockError] = useState("");
  const [blockBusy, setBlockBusy] = useState(false);
  const toasts = useKumoToastManager();
  const client = useQueryClient();
  const isOut = row.folder === "spam" || row.folder === "trash";
  // Retroaction (#398) is offered only for a block, Spam preselected as the issue's default;
  // a mute always leaves existing conversations alone.
  const [blockRetroactive, setBlockRetroactive] = useState<"spam" | "trash" | "delete" | "none">(
    "spam",
  );
  /** Back to the list when a pass took mail away, usually this conversation with it. */
  const leave = (taken: number) => {
    if (taken > 0 && !isOut) {
      closeThread();
    }
  };
  const submitBlock = async () => {
    setBlockBusy(true);
    setBlockError("");
    try {
      const input = {
        kind: blockKind,
        action: ruleAction,
        value: blockKind === "domain" ? senderDomain : sender,
        scope_kind: blockScope,
        scope_id:
          blockScope === "project"
            ? blockProject
            : blockScope === "mailbox"
              ? row.mailbox_uuid
              : undefined,
        source_message: sourceUuid,
      };
      if (ruleAction === "block" && blockRetroactive !== "none") {
        Object.assign(input, { retroactive: blockRetroactive });
      }
      const created = await api.createSenderBlock(input);
      const result = created.retroactive_result;
      if (!result) {
        toasts.add({
          title: ruleAction === "mute" ? "Sender muted" : "Sender blocked",
          description: "Existing conversations stay where they are.",
        });
      } else {
        const acted =
          blockRetroactive === "delete"
            ? `${plural(result.deleted, "conversation")} deleted forever`
            : `${plural(result.moved, "conversation")} moved to ${blockRetroactive === "spam" ? "Spam" : "Trash"}`;
        toasts.add({
          title: "Sender blocked",
          description: result.skipped
            ? `${acted}. ${plural(result.skipped, "conversation")} left in place.`
            : acted,
        });
        leave(result.moved + result.deleted);
        void Promise.all([
          invalidateProject(client, row.project),
          client.invalidateQueries({ queryKey: keys.summary }),
        ]);
      }
      setBlocking(false);
    } catch (error) {
      setBlockError(errorText(error));
    } finally {
      setBlockBusy(false);
    }
  };
  // "Report spam from this sender" (#404): one dialog for the address and domain variants,
  // counting what would move in this view (its mailbox filter, when it has one) before confirming.
  const [spamCount, setSpamCount] = useState<number | null>(null);
  const [spamError, setSpamError] = useState("");
  const [spamBusy, setSpamBusy] = useState(false);
  const spamInput = spamKind
    ? {
        kind: spamKind,
        value: spamKind === "domain" ? senderDomain : sender,
        mailbox: selection?.mailbox,
      }
    : null;
  const openSpam = (kind: "address" | "domain") => {
    setAsked(newest);
    setSpamCount(null);
    setSpamError("");
    setSpamKind(kind);
  };
  useEffect(() => {
    if (!spamKind || !spamInput) {
      return;
    }
    let cancelled = false;
    void api
      .spamFromSenderPreview(row.project, spamInput)
      .then((preview) => {
        if (!cancelled) {
          setSpamCount(preview.threads);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setSpamError(errorText(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [spamKind, row.project, selection?.mailbox, sender, senderDomain]);
  const submitSpam = async () => {
    if (!spamInput) {
      return;
    }
    setSpamBusy(true);
    setSpamError("");
    try {
      const result = await api.reportSpamFromSender(row.project, spamInput);
      toasts.add({
        title: "Reported as spam",
        description: `${plural(result.moved, "conversation")} from ${spamKind === "domain" ? `${senderDomain} domain` : sender} moved to Spam${
          result.skipped ? `. ${plural(result.skipped, "conversation")} left in place` : ""
        }.`,
      });
      leave(result.moved);
      void Promise.all([
        invalidateProject(client, row.project),
        client.invalidateQueries({ queryKey: keys.summary }),
      ]);
      setSpamKind(null);
    } catch (error) {
      setSpamError(errorText(error));
    } finally {
      setSpamBusy(false);
    }
  };
  // "Always allow this sender" (#400): the toggle follows the manual mark — a sender trusted
  // from history alone still reads as not marked, and removing the mark leaves them trusted.
  const trust = useSenderTrust(row.project, row.mailbox_uuid, sender);
  const [trustBusy, setTrustBusy] = useState(false);
  const toggleTrust = async () => {
    if (trustBusy) {
      return;
    }
    setTrustBusy(true);
    try {
      const result = await api.setSenderTrust(row.project, {
        mailbox: row.mailbox_uuid,
        address: sender,
        name: senderName ?? "",
        trusted: !trust.data?.manual,
      });
      void client.invalidateQueries({
        queryKey: keys.senderTrust(row.project, row.mailbox_uuid, sender),
      });
      toasts.add({
        title: result.manual ? "Always allow this sender" : "Always-allow removed",
        description:
          result.manual || !result.derived
            ? undefined
            : `${sender} stays trusted: you have sent them mail before.`,
      });
    } catch (error) {
      toasts.add({ title: "Couldn't change sender trust", description: errorText(error) });
    } finally {
      setTrustBusy(false);
    }
  };
  const openRule = (action: "block" | "mute") => {
    setAsked(newest);
    setRuleAction(action);
    setBlockError("");
    setBlocking(true);
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenu.Trigger render={<IconButton label="Sender" icon={UserGearIcon} />} />
        <DropdownMenu.Content align="end">
          {!isOut && (
            <>
              <DropdownMenu.Item icon={WarningOctagonIcon} onClick={() => openSpam("address")}>
                Report all mail from this sender…
              </DropdownMenu.Item>
              <DropdownMenu.Item icon={GlobeIcon} onClick={() => openSpam("domain")}>
                {`Report all mail from ${senderDomain}…`}
              </DropdownMenu.Item>
              <DropdownMenu.Separator />
            </>
          )}
          <DropdownMenu.Item icon={ShieldCheckIcon} onClick={() => void toggleTrust()}>
            {trust.data?.manual
              ? "Stop always allowing this sender"
              : trust.data?.tier === "trusted"
                ? "Always allow (already trusted from history)"
                : "Always allow this sender"}
          </DropdownMenu.Item>
          <DropdownMenu.Item icon={BellSlashIcon} onClick={() => openRule("mute")}>
            Mute sender…
          </DropdownMenu.Item>
          <DropdownMenu.Item icon={ProhibitIcon} onClick={() => openRule("block")}>
            Block sender…
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
      <Dialog.Root
        role="alertdialog"
        open={isBlocking}
        onOpenChange={(open) => {
          if (!open && !blockBusy) {
            setBlocking(false);
          }
        }}
      >
        <Dialog size="sm" className="p-6">
          <Dialog.Title className="mb-2 text-base font-semibold">
            {ruleAction === "mute" ? "Mute sender?" : "Block sender?"}
          </Dialog.Title>
          <Dialog.Description
            className="mb-6 text-sm text-kumo-subtle"
            render={
              <div>
                {ruleAction === "mute"
                  ? `New mail from ${sender} will be filed in the archive in this scope, with no push. This conversation stays put.`
                  : `New mail from ${sender} will be dropped before it reaches any mailbox in this scope. ${
                      blockRetroactive === "spam"
                        ? "Existing conversations from this sender in the inbox or archive will move to Spam in this scope, without mail other people wrote in them; one can come back with Not spam."
                        : blockRetroactive === "trash"
                          ? "Existing conversations from this sender in the inbox or archive will move to Trash in this scope, without mail other people wrote in them."
                          : blockRetroactive === "delete"
                            ? "Existing conversations from this sender in the inbox or archive will be deleted forever in this scope. One with a draft is left in place, and so is mail other people wrote in them."
                            : "Existing conversations stay where they are."
                    }`}
              </div>
            }
          />
          <label className="mb-3 block text-sm">
            {ruleAction === "mute" ? "Mute by" : "Block by"}
            <select
              className="mt-1 w-full rounded border border-kumo-line bg-kumo-base px-2 py-1 text-kumo-default"
              value={blockKind}
              onChange={(event) =>
                setBlockKind(event.target.value === "domain" ? "domain" : "address")
              }
            >
              <option value="address">{`Address (${sender})`}</option>
              <option value="domain">{`Domain (${senderDomain} only, no subdomains)`}</option>
            </select>
          </label>
          <label className="mb-4 block text-sm">
            Scope
            <select
              className="mt-1 w-full rounded border border-kumo-line bg-kumo-base px-2 py-1 text-kumo-default"
              value={blockScope === "project" ? `project:${blockProject}` : blockScope}
              onChange={({ target: { value } }) => {
                if (value.startsWith("project:")) {
                  setBlockScope("project");
                  setBlockProject(value.slice("project:".length));
                } else {
                  setBlockScope(value === "mailbox" ? "mailbox" : "instance");
                }
              }}
            >
              <option value="instance">Everywhere on this instance</option>
              {projects.map((slug) => (
                <option key={slug} value={`project:${slug}`}>
                  {projects.length === 1 ? "This project only" : `Project ${slug} only`}
                </option>
              ))}
              <option value="mailbox">This mailbox only</option>
            </select>
          </label>
          {ruleAction === "block" && (
            <label className="mb-4 block text-sm">
              Existing conversations
              <select
                className="mt-1 w-full rounded border border-kumo-line bg-kumo-base px-2 py-1 text-kumo-default"
                value={blockRetroactive}
                onChange={(event) => {
                  const value = event.target.value;
                  setBlockRetroactive(
                    value === "trash" || value === "delete" || value === "none" ? value : "spam",
                  );
                }}
              >
                <option value="spam">Move to Spam</option>
                <option value="trash">Move to Trash</option>
                <option value="delete">Delete forever</option>
                <option value="none">Leave in place</option>
              </select>
            </label>
          )}
          {blockError && (
            <p role="alert" className="mb-4 text-sm text-kumo-danger">
              {blockError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={blockBusy} onClick={() => setBlocking(false)}>
              Cancel
            </Button>
            <Button
              variant={ruleAction === "mute" ? "primary" : "destructive"}
              loading={blockBusy}
              onClick={() => void submitBlock()}
            >
              {ruleAction === "mute" ? "Mute sender" : "Block sender"}
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
      <Dialog.Root
        role="alertdialog"
        open={spamKind !== null}
        onOpenChange={(open) => {
          if (!open && !spamBusy) {
            setSpamKind(null);
          }
        }}
      >
        <Dialog size="sm" className="p-6">
          <Dialog.Title className="mb-2 text-base font-semibold">
            {spamKind === "domain"
              ? `Report spam from ${senderDomain}?`
              : `Report spam from ${sender}?`}
          </Dialog.Title>
          <Dialog.Description
            className="mb-6 text-sm text-kumo-subtle"
            render={
              <div>
                {spamKind === "domain"
                  ? `Every conversation from an address at ${senderDomain} (that exact domain only, no subdomains) in the inbox or archive${selection?.mailbox ? " of this mailbox" : ""} will move to Spam. Mail other people wrote in them stays, and one can come back alone with Not spam.`
                  : `Every conversation from ${sender} in the inbox or archive${selection?.mailbox ? " of this mailbox" : ""} will move to Spam. Mail other people wrote in them stays, and one can come back alone with Not spam.`}
                <span className="mt-3 block" aria-live="polite">
                  {spamError
                    ? ""
                    : spamCount === null
                      ? "Counting conversations…"
                      : spamCount === 0
                        ? "No conversations to move."
                        : `${plural(spamCount, "conversation")} will move to Spam.`}
                </span>
              </div>
            }
          />
          {spamError && (
            <p role="alert" className="mb-4 text-sm text-kumo-danger">
              {spamError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={spamBusy} onClick={() => setSpamKind(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              loading={spamBusy}
              disabled={spamCount === null || spamCount === 0}
              onClick={() => void submitSpam()}
            >
              Report spam
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </>
  );
}
