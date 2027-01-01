import type { Database } from "bun:sqlite";
import { download, found, inlineImages, limitOf, senderTrustQuery, threadQuery } from "@/inbox/api";
import { localAddress } from "@/inbox/native-sender";
import { readEvidence } from "@/inbox/evidence";
import { messageLinks } from "@/inbox/renderer";
import type { Renderer } from "@/inbox/renderer";
import { visibleMessage } from "@/inbox/scope";
import type { InboxScope } from "@/inbox/scope";
import type { ScopedInboxReads } from "@/inbox/scoped-reads";
import type { ScopedQuery } from "@/inbox/scoped-search";
import type { InboxStore } from "@/inbox/store";
import type { Mailbox } from "@/inbox/types";
import { normalizeLocalDomain, resolveDomain } from "@/projects/domains";
import type { RequestContext } from "@/server/context";
import { HttpError, ok } from "@/server/response";
import type { ByteGate } from "@/tx/gate";

interface Call {
  params: RequestContext["params"];
  query: URLSearchParams;
  scope: InboxScope;
  revision: string;
  reads: ScopedInboxReads;
  revalidate(): void;
}

export function filters(params: URLSearchParams, detail = false): ScopedQuery {
  const { identity, ...query } = threadQuery(params);
  const domain = params.get("domain"),
    address = params.get("address"),
    owner = params.get("owner_only");
  if (
    (identity && (domain !== null || address !== null)) ||
    (domain !== null && !normalizeLocalDomain(domain)) ||
    (address !== null && !localAddress(address.trim())) ||
    (owner !== null && owner !== "1" && owner !== "0") ||
    (detail && (query.before || query.limit !== undefined))
  ) {
    throw new HttpError(400, "Invalid thread filters");
  }
  const selected: ScopedQuery = { ...query, ownerOnly: owner === "1" };
  if (domain !== null) {
    selected.domain = domain;
  }
  if (address !== null) {
    selected.address = address;
  }
  if (identity?.startsWith("@")) {
    selected.domain = identity.slice(1);
  } else if (identity) {
    selected.address = identity;
  }
  return selected;
}

function mailboxes(db: Database, store: InboxStore, { reads, scope }: Call) {
  const counts = new Map(reads.mailboxCounts().map((row) => [row.mailbox_uuid, row]));
  const result: Array<Mailbox & { draft_count: number }> = [];
  for (const box of store.mailboxes()) {
    const count = counts.get(box.uuid);
    const totals = {
      thread_count: count?.thread_count ?? 0,
      unread_count: count?.unread_count ?? 0,
      draft_count: count?.draft_count ?? 0,
    };
    if (scope.kind === "owner") {
      result.push({ ...box, ...totals });
      continue;
    }
    const eligible = (address: string) =>
      resolveDomain(db, address.slice(address.lastIndexOf("@") + 1))?.id === scope.id;
    const primary = eligible(box.address);
    const aliases = box.aliases.filter((alias) => eligible(alias.address));
    const catchAll =
      box.catch_all_domain && eligible(box.catch_all_domain) ? box.catch_all_domain : null;
    if (primary || aliases.length || catchAll || count) {
      result.push({
        uuid: box.uuid,
        address: primary ? box.address : "",
        display_name: primary ? box.display_name : "",
        signature_html: "",
        is_default: false,
        aliases,
        catch_all_domain: catchAll,
        ...totals,
      });
    }
  }
  // Sorting by the physical primary would also disclose information about hidden addresses.
  return scope.kind === "owner"
    ? result
    : result.sort((a, b) => a.address.localeCompare(b.address) || a.uuid.localeCompare(b.uuid));
}

function guarded(stream: ReadableStream<Uint8Array>, check: () => void) {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          check();
          const chunk = await reader.read();
          check();
          if (chunk.done) {
            controller.close();
          } else {
            controller.enqueue(chunk.value);
          }
        } catch (error) {
          controller.error(error);
          await reader.cancel(error);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

export function scopedReadRoutes({
  db,
  store,
  renderer,
  attachments,
}: {
  db: Database;
  store: InboxStore;
  renderer: Pick<Renderer, "document" | "links" | "quote">;
  attachments: ByteGate;
}) {
  function describe(message: NonNullable<ReturnType<ScopedInboxReads["message"]>>) {
    const evidence = readEvidence(db, message.uuid);
    const served = new Set<string>();
    if (evidence.state === "complete") {
      for (const source of evidence.sources) {
        if (source.state !== "complete") {
          continue;
        }
        for (const match of source.matches) {
          const local = localAddress(match.recipient);
          if (local) {
            served.add(local.address);
          }
        }
      }
    }
    return { ...message, served_addresses: [...served] };
  }

  type Handler = (call: Call, uuid: string, check: () => void) => Response | Promise<Response>;
  function get(path: string, handle: Handler, verify?: (call: Call, uuid: string) => void) {
    return {
      method: "GET" as const,
      path,
      permission: "inbox:get" as const,
      async handler(call: Call) {
        const uuid = call.params.uuid ?? "";
        const check = () => {
          call.revalidate();
          if (call.reads.revision() !== call.revision) {
            throw new HttpError(409, "Inbox changed");
          }
          verify?.(call, uuid);
        };
        check();
        if (call.query.has("revision") && call.query.get("revision") !== call.revision) {
          throw new HttpError(409, "Inbox changed");
        }
        const result = handle(call, uuid, check);
        const response = "then" in result ? await result : result;
        if ("then" in result) {
          check();
        }
        response.headers.set("Cache-Control", "no-store");
        response.headers.set("X-Inbox-Revision", call.revision);
        return response;
      },
    };
  }

  function authorize(call: Call, uuid: string) {
    if (!visibleMessage(db, call.scope, uuid)) {
      throw new HttpError(404);
    }
  }

  return [
    get("/scope", ({ scope, revision, reads }) =>
      ok({ scope, revision, unread: reads.unread(0).unread, mailboxes: reads.mailboxCounts() }),
    ),
    get("/mailboxes", (call) => ok(mailboxes(db, store, call))),
    get("/unread", ({ reads, query }) => ok(reads.unread(limitOf(query)))),
    get("/threads", ({ reads, query }) => ok(reads.threads(filters(query)))),
    get("/threads/:uuid", ({ reads, query }, uuid) => {
      const thread = found(reads.thread(uuid, filters(query, true)));
      return ok({ ...thread, messages: thread.messages.map(describe) });
    }),
    get("/messages/:uuid", ({ reads }, uuid) => ok(describe(found(reads.message(uuid))))),
    get("/drafts/:uuid", ({ reads }, uuid) => {
      const message = found(reads.message(uuid));
      return ok({
        ...store.draft(uuid),
        reply_to_message: message.reply_to_message,
        forward_message: message.forward_message,
        attachments: message.attachments,
      });
    }),
    get("/contacts", ({ reads, query }) =>
      ok(reads.contacts(query.get("q") ?? "", query.get("mailbox") || undefined, limitOf(query))),
    ),
    get("/contacts/trust", ({ reads, query }) => {
      const { mailbox, address } = senderTrustQuery(query);
      return ok(reads.senderTrust(mailbox, address));
    }),
    // No /spam-samples here (#403 review): in shared mode the samples are managed on the
    // owner mount only (src/inbox/owner-spam-samples.ts), like sender-blocks — a project
    // mount must not list or forget the instance-wide memory. Matching at delivery stays
    // instance-wide by design; managing it does not.
    get(
      "/messages/:uuid/document",
      (call, uuid, check) => {
        return renderer.document(
          async () => {
            check();
            const { html_body: html, text_body: text } = store.body(uuid);
            return { html, text, inline: await inlineImages(store, attachments, uuid, check) };
          },
          () => {
            check();
            return store.body(uuid).text_body;
          },
          call.query.get("images") === "1",
        );
      },
      authorize,
    ),
    get(
      "/messages/:uuid/quote",
      async (_call, uuid, check) => {
        return ok({
          html: await renderer.quote(() => {
            check();
            const { html_body: html, text_body: text } = store.body(uuid);
            return { html, text };
          }),
        });
      },
      authorize,
    ),
    get(
      "/messages/:uuid/links",
      async (_call, uuid, check) =>
        ok(
          messageLinks(
            await renderer.links(() => {
              check();
              const { html_body: html, text_body: text } = store.body(uuid);
              return { html, text };
            }),
          ),
        ),
      authorize,
    ),
    get(
      "/messages/:uuid/raw",
      (_call, uuid, check) => {
        return download(guarded(store.raw(uuid), check), {
          filename: "message.eml",
          content_type: "message/rfc822",
        });
      },
      authorize,
    ),
    get("/attachments/:uuid", ({ reads }, uuid, check) => {
      const file = found(reads.attachment(uuid));
      const verify = () => {
        check();
        if (reads.attachment(uuid)?.message_uuid !== file.message_uuid) {
          throw new HttpError(404);
        }
      };
      return download(guarded(store.attachment(uuid).stream, verify), file);
    }),
  ];
}
