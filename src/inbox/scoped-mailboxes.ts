import type { Database } from "bun:sqlite";
import { mailboxInput } from "@/inbox/api";
import { assertNoInboxHandoff } from "@/inbox/domain-management";
import type { Renderer } from "@/inbox/renderer";
import type { InboxScope } from "@/inbox/scope";
import type { ScopedInboxReads } from "@/inbox/scoped-reads";
import type { InboxStore } from "@/inbox/store";
import type { RequestContext } from "@/server/context";
import { HttpError, ok } from "@/server/response";

interface Call {
  params: RequestContext["params"];
  query: URLSearchParams;
  scope: InboxScope;
  revision: string;
  reads: ScopedInboxReads;
  revalidate(): void;
  json(): Promise<ReadonlyMap<string, unknown>>;
}

export function scopedMailboxRoutes(options: {
  db: Database;
  store: InboxStore;
  renderer: Renderer;
  assertWritable(): void;
  addressesChanged(): void;
}) {
  const { db, store, renderer } = options;
  function route(method: "POST" | "PUT" | "DELETE") {
    return {
      method,
      path: method === "POST" ? "/mailboxes" : "/mailboxes/:uuid",
      permission: "inbox:manage" as const,
      async handler(call: Call) {
        if (call.scope.kind !== "owner") {
          throw new HttpError(403);
        }
        if (
          call.query.getAll("revision").length !== 1 ||
          call.query.get("revision") !== call.revision
        ) {
          throw new HttpError(409, "Reload the inbox");
        }
        const check = () => {
          call.revalidate();
          store.checkActive();
          options.assertWritable();
          if (call.reads.revision() !== call.revision) {
            throw new HttpError(409, "Reload the inbox");
          }
        };
        const guard = () => {
          check();
          assertNoInboxHandoff(db);
        };
        check();
        const uuid = call.params.uuid ?? "";
        let response: Response;
        if (method === "DELETE") {
          await store.deleteMailbox(uuid, call.query.get("delete_mail") === "true", guard);
          options.addressesChanged();
          response = new Response(null, { status: 204 });
        } else {
          const fields = await call.json();
          check();
          const input = await mailboxInput(fields, renderer);
          if (method === "POST" && !input.address) {
            throw new HttpError(400, "Invalid address");
          }
          const saved = store.saveMailbox(input, method === "POST" ? undefined : uuid, guard);
          if (
            input.address !== undefined ||
            input.aliases !== undefined ||
            input.catch_all_domain !== undefined
          ) {
            options.addressesChanged();
          }
          const count = call.reads.mailboxCounts().find((row) => row.mailbox_uuid === saved.uuid);
          response = ok({
            ...saved,
            thread_count: count?.thread_count ?? 0,
            unread_count: count?.unread_count ?? 0,
            draft_count: count?.draft_count ?? 0,
          });
        }
        call.revalidate();
        response.headers.set("Cache-Control", "no-store");
        response.headers.set("X-Inbox-Revision", call.reads.revision());
        return response;
      },
    };
  }
  return [route("POST"), route("PUT"), route("DELETE")];
}
