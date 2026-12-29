// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { active, storagePrefix } from "@/web/inbox/lib/access";
import type { ScopedMessage } from "@/web/inbox/lib/access";
import { domainOf } from "@/web/inbox/lib/format";
import { useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import type { DraftFields, Mailbox, Message, Thread } from "@/inbox/types";
import { replyRecipients } from "@/web/inbox/lib/addresses";
import { api, errorText } from "@/web/inbox/lib/api";
import { forwardedBlock, replyQuote, signatureBlock } from "@/web/inbox/lib/html";
import { usePlace } from "@/web/inbox/lib/navigation";
import type { ItemRef } from "@/web/inbox/lib/navigation";
import { keys, loadProjects, mailboxOptions, ownAddresses } from "@/web/inbox/lib/queries";
import { recall, remember } from "@/web/inbox/lib/storage";
import { newDraft, replyHere, startDraft } from "@/web/inbox/state/draft";

export type ReplyMode = "reply" | "reply-all" | "forward";

const lastSenderKey = () => (active() ? storagePrefix("iglo-inbox-from") : "iglo-inbox-from");

/** Remembers who wrote last, as the start for the next new message from "All inboxes". */
export const rememberSender = (slug: string, address: string): void =>
  void remember(lastSenderKey(), `${slug}/${address}`);

const prefixed = (subject: string, prefix: "Re" | "Fwd"): string => {
  const known = prefix === "Re" ? /^(re|odp|aw|sv|ynt)\s*:/i : /^(fwd?|pd|wg|tr)\s*:/i;
  return known.test(subject) ? subject : `${prefix}: ${subject}`;
};

const EMPTY_LINE = "<p></p>";

function sendingAddress(message: ScopedMessage, mailbox: Mailbox): string {
  const own = ownAddresses([mailbox]);
  const address = message.direction === "outbound" ? message.from.address : message.delivered_to;
  if (!active()) {
    return own.has(address) ? address : mailbox.address;
  }
  const served =
    message.direction === "outbound" ? [message.from.address] : (message.served_addresses ?? []);
  if (served.length !== 1) {
    return "";
  }
  const target = served[0] ?? "";
  if (own.has(target)) {
    return target;
  }
  const untagged = target.replace(/\+[^@]*@/, "@");
  if (own.has(untagged)) {
    return untagged;
  }
  if (
    message.direction === "outbound" ||
    mailbox.catch_all_domain !== domainOf(target) ||
    message.delivered_to === target
  ) {
    return "";
  }
  const same = [...own].filter((item) => domainOf(item) === domainOf(target));
  return same.length === 1 ? (same[0] ?? "") : "";
}

export function useCompose() {
  const client = useQueryClient();
  const place = usePlace();
  const toasts = useKumoToastManager();
  const fail = (error: unknown) =>
    void toasts.add({
      title: "That didn't work",
      description: errorText(error),
      variant: "error",
    });

  const startNew = async (fields: Partial<DraftFields> = {}) => {
    const { projects, isError } = await loadProjects(client, place.list.scope);
    const { scope, mailbox: chosen } = place.list;
    const [lastSlug, lastAddress] = recall(lastSenderKey())?.split("/") ?? [];
    const candidates = projects
      .filter((project) => !scope || project.slug === scope)
      .flatMap((project) => project.mailboxes.map((mailbox) => ({ slug: project.slug, mailbox })));
    const sender =
      candidates.find(({ mailbox }) => mailbox.uuid === chosen) ??
      (active()
        ? candidates.find(({ mailbox }) => ownAddresses([mailbox]).has(place.list.identity ?? ""))
        : undefined) ??
      (scope
        ? undefined
        : candidates.find(
            ({ slug, mailbox }) =>
              slug === lastSlug && ownAddresses([mailbox]).has(lastAddress ?? ""),
          )) ??
      candidates.find(({ mailbox }) => mailbox.is_default) ??
      candidates[0];
    if (!sender) {
      toasts.add({
        title: isError ? "Your mailboxes didn't load" : "Add a mailbox first",
        description: isError ? "Try again in a moment." : "You can do that in Settings.",
        variant: "warning",
      });
      return;
    }
    const { slug, mailbox } = sender;
    const own = ownAddresses([mailbox]);
    const identity = place.list.identity;
    const from = active()
      ? identity && own.has(identity)
        ? identity
        : !chosen && !identity && slug === lastSlug && lastAddress && own.has(lastAddress)
          ? lastAddress
          : chosen && !identity
            ? mailbox.address
            : scope && own.size === 1
              ? ([...own][0] ?? "")
              : ""
      : !scope && slug === lastSlug && lastAddress && ownAddresses([mailbox]).has(lastAddress)
        ? lastAddress
        : mailbox.address;
    place.openCompose(
      startDraft(newDraft(slug), {
        mailbox: mailbox.uuid,
        from,
        html: EMPTY_LINE + signatureBlock(mailbox.signature_html),
        ...fields,
      }),
    );
  };

  /** The writer's reply to this message that is already on its way, here or in the conversation. */
  const begunReply = async (slug: string, message: Message): Promise<ItemRef | null> => {
    const here = replyHere(slug, message.uuid);
    if (here) {
      return here;
    }
    const thread = client.getQueryData<Thread>(
      keys.thread(slug, message.thread_uuid, place.selection),
    );
    const drafts = thread?.messages.filter((item) => item.status === "draft") ?? [];
    const found = await Promise.allSettled(drafts.map((item) => api.draft(slug, item.uuid)));
    const reply = found.find(
      (item) => item.status === "fulfilled" && item.value.reply_to_message === message.uuid,
    );
    return reply?.status === "fulfilled" ? { slug, uuid: reply.value.uuid } : null;
  };

  const answer = async (slug: string, message: Message, mode: ReplyMode) => {
    const mailbox = (await client.ensureQueryData(mailboxOptions(slug))).find(
      (item) => item.uuid === message.mailbox_uuid,
    );
    if (!mailbox) {
      toasts.add({ title: "The mailbox of this message is gone", variant: "warning" });
      return;
    }
    const begun = mode === "forward" ? null : await begunReply(slug, message);
    if (begun) {
      toasts.add({ title: "You already started this reply" });
      place.openCompose(begun, true);
      return;
    }
    let quoted = "";
    try {
      quoted = (await api.quote(slug, message.uuid)).html;
    } catch (error) {
      toasts.add({
        title: "The original text isn't quoted",
        description: errorText(error),
        variant: "warning",
      });
    }
    const signature = signatureBlock(mailbox.signature_html);
    const common = { mailbox: mailbox.uuid, from: sendingAddress(message, mailbox) };
    place.openCompose(
      mode === "forward"
        ? startDraft(
            newDraft(slug),
            {
              ...common,
              subject: prefixed(message.subject, "Fwd"),
              html: EMPTY_LINE + signature + forwardedBlock(message, quoted),
            },
            { forward: message.uuid },
          )
        : startDraft(
            newDraft(slug),
            {
              ...common,
              ...replyRecipients(message, ownAddresses([mailbox]), mode === "reply-all"),
              subject: prefixed(message.subject, "Re"),
              html: EMPTY_LINE + signature + replyQuote(message, quoted),
            },
            { replyTo: message.uuid },
          ),
      true,
    );
  };

  const sendAgain = async (slug: string, message: Message) => {
    try {
      const draft = await api.resend(slug, message.uuid);
      place.openCompose({ slug, uuid: draft.uuid }, true);
    } catch (error) {
      fail(error);
    }
  };

  return {
    startNew: (fields?: Partial<DraftFields>) => void startNew(fields).catch(fail),
    answer: (slug: string, message: Message, mode: ReplyMode) =>
      void answer(slug, message, mode).catch(fail),
    sendAgain,
    openDraft: place.openCompose,
  };
}
