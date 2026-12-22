// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { useKumoToastManager } from "@cloudflare/kumo";
import type { DraftFields, Mailbox, Message } from "@/inbox/types";
import { replyRecipients } from "@/web/inbox/lib/addresses";
import { api, errorText } from "@/web/inbox/lib/api";
import { forwardedBlock, replyQuote, signatureBlock } from "@/web/inbox/lib/html";
import { usePlace } from "@/web/inbox/lib/navigation";
import { ownAddresses, useProjects } from "@/web/inbox/lib/queries";
import { recall, remember } from "@/web/inbox/lib/storage";
import { startDraft } from "@/web/inbox/state/draft";

export type ReplyMode = "reply" | "reply-all" | "forward";

const LAST_SENDER = "iglo-inbox-from";

/** Remembers who wrote last, as the start for the next new message from "All inboxes". */
export const rememberSender = (slug: string, address: string): void =>
  void remember(LAST_SENDER, `${slug}/${address}`);

const prefixed = (subject: string, prefix: "Re" | "Fwd"): string => {
  const known = prefix === "Re" ? /^(re|odp|aw|sv|ynt)\s*:/i : /^(fwd?|pd|wg|tr)\s*:/i;
  return known.test(subject) ? subject : `${prefix}: ${subject}`;
};

const EMPTY_LINE = "<p></p>";

function sendingAddress(message: Message, mailbox: Mailbox): string {
  const own = ownAddresses([mailbox]);
  const address = message.direction === "outbound" ? message.from.address : message.delivered_to;
  return own.has(address) ? address : mailbox.address;
}

export function useCompose() {
  const place = usePlace();
  const toasts = useKumoToastManager();
  const { projects } = useProjects();

  const startNew = (fields: Partial<DraftFields> = {}) => {
    const { scope, mailbox: chosen } = place.list;
    const [lastSlug, lastAddress] = recall(LAST_SENDER)?.split("/") ?? [];
    const candidates = projects
      .filter((project) => !scope || project.slug === scope)
      .flatMap((project) => project.mailboxes.map((mailbox) => ({ slug: project.slug, mailbox })));
    const sender =
      candidates.find(({ mailbox }) => mailbox.uuid === chosen) ??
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
        title: "Add a mailbox first",
        description: "You can do that in Settings.",
        variant: "warning",
      });
      return;
    }
    const { slug, mailbox } = sender;
    const from =
      !scope && slug === lastSlug && lastAddress && ownAddresses([mailbox]).has(lastAddress)
        ? lastAddress
        : mailbox.address;
    place.openCompose(
      startDraft(slug, {
        mailbox: mailbox.uuid,
        from,
        html: EMPTY_LINE + signatureBlock(mailbox.signature_html),
        ...fields,
      }),
    );
  };

  const answer = async (slug: string, message: Message, mode: ReplyMode) => {
    const mailbox = projects
      .find((project) => project.slug === slug)
      ?.mailboxes.find((item) => item.uuid === message.mailbox_uuid);
    if (!mailbox) {
      toasts.add({ title: "Still loading your mailboxes. Try again in a moment." });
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
            slug,
            {
              ...common,
              subject: prefixed(message.subject, "Fwd"),
              html: EMPTY_LINE + signature + forwardedBlock(message, quoted),
            },
            { forward: message.uuid },
          )
        : startDraft(
            slug,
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
      toasts.add({ title: "That didn't work", description: errorText(error), variant: "error" });
    }
  };

  return { startNew, answer, sendAgain, openDraft: place.openCompose };
}
