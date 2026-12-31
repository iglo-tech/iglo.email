import { reportSpamFromSender, sampleId, senderTrustInput, threadsPatch, uuids } from "@/inbox/api";
import type { InboxScope } from "@/inbox/scope";
import { filters } from "@/inbox/scoped-api";
import type { ScopedInboxReads } from "@/inbox/scoped-reads";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import type { InboxStore } from "@/inbox/store";
import { HttpError, ok } from "@/server/response";

interface Call {
  params?: Record<string, string | undefined>;
  query: URLSearchParams;
  scope: InboxScope;
  revision: string;
  reads: ScopedInboxReads;
  revalidate(): void;
  json(): Promise<ReadonlyMap<string, unknown>>;
}

export function scopedWriteRoutes({
  store,
  assertWritable,
  canChange,
}: {
  store: InboxStore;
  assertWritable: () => void;
  canChange: (uuid: string, projectId: string | null) => boolean;
}) {
  function route(method: "PATCH" | "DELETE", permission: "inbox:send" | "inbox:manage") {
    return {
      method,
      path: "/threads",
      permission,
      async handler(call: Call) {
        const { query, revision } = call;
        if (query.get("revision") !== revision) {
          throw new HttpError(409, "Reload the conversation");
        }
        for (const key of query.keys()) {
          if (
            ![
              "view",
              "mailbox",
              "owner_only",
              "q",
              "domain",
              "address",
              "identity",
              "revision",
              "version",
            ].includes(key) ||
            query.getAll(key).length !== 1 ||
            (key !== "q" && !query.get(key))
          ) {
            throw new HttpError(400, "Invalid thread filters");
          }
        }
        const selected = filters(query, true);
        const check = () => {
          call.revalidate();
          assertWritable();
        };
        check();
        const fields = await call.json();
        const messages = fields.has("messages") ? uuids(fields, "messages", Infinity) : undefined;
        const guard = { revision, version: query.get("version") };
        const writes = new ScopedInboxWrites(store, call.scope, check, canChange);
        const result =
          method === "PATCH"
            ? writes.patch(threadsPatch(fields), guard, selected, messages)
            : await writes.deleteThreads(uuids(fields), guard, selected, messages);
        check();
        if (call.reads.revision() !== result.revision) {
          throw new HttpError(409, "Reload the conversation");
        }
        const response = ok(result);
        response.headers.set("Cache-Control", "no-store");
        response.headers.set("X-Inbox-Revision", result.revision);
        return response;
      },
    };
  }
  // "Report spam from this sender" (#404): the mount's scope (owner, or one project's visible
  // copies), narrowed by the body's mailbox when the view has one. `preview` counts only.
  const spamFromSender = {
    method: "POST" as const,
    path: "/threads/report-spam-sender",
    permission: "inbox:send" as const,
    async handler(call: Call) {
      const { query, revision } = call;
      if (query.get("revision") !== revision) {
        throw new HttpError(409, "Reload the conversation");
      }
      const check = () => {
        call.revalidate();
        assertWritable();
      };
      check();
      const input = reportSpamFromSender(await call.json());
      const writes = new ScopedInboxWrites(store, call.scope, check, canChange);
      const result = input.preview
        ? { threads: writes.countSpamFromSender(input.kind, input.value, input.mailbox) }
        : await writes.spamFromSender(input.kind, input.value, input.mailbox);
      check();
      if (call.reads.revision() !== revision) {
        throw new HttpError(409, "Reload the conversation");
      }
      const response = ok(result);
      response.headers.set("Cache-Control", "no-store");
      response.headers.set("X-Inbox-Revision", revision);
      return response;
    },
  };
  // The manual always-allow mark (#400): inbox:send, like PATCH /threads and the spam-from-
  // sender action beside it, because it is a thread-level sender decision; the scope decides
  // which mailboxes may be marked.
  const trustSender = {
    method: "POST" as const,
    path: "/contacts/trust",
    permission: "inbox:send" as const,
    async handler(call: Call) {
      const { query, revision } = call;
      if (query.get("revision") !== revision) {
        throw new HttpError(409, "Reload the conversation");
      }
      const check = () => {
        call.revalidate();
        assertWritable();
      };
      check();
      const input = senderTrustInput(await call.json());
      const writes = new ScopedInboxWrites(store, call.scope, check, canChange);
      const result = writes.setSenderTrust(input);
      check();
      if (call.reads.revision() !== revision) {
        throw new HttpError(409, "Reload the conversation");
      }
      const response = ok(result);
      response.headers.set("Cache-Control", "no-store");
      response.headers.set("X-Inbox-Revision", revision);
      return response;
    },
  };
  // Forgetting a spam sample (#403): a thread-level sender decision like the manual trust
  // mark above — it un-teaches what reporting taught — so inbox:send, not inbox:manage.
  // The samples are the one instance-wide memory, so the mount's scope does not subset them.
  const forgetSample = {
    method: "DELETE" as const,
    path: "/spam-samples/:id",
    permission: "inbox:send" as const,
    async handler(call: Call) {
      const { query, revision } = call;
      if (query.get("revision") !== revision) {
        throw new HttpError(409, "Reload the conversation");
      }
      const check = () => {
        call.revalidate();
        assertWritable();
      };
      check();
      const writes = new ScopedInboxWrites(store, call.scope, check, canChange);
      writes.deleteSpamSample(sampleId(call));
      check();
      if (call.reads.revision() !== revision) {
        throw new HttpError(409, "Reload the conversation");
      }
      const response = new Response(null, { status: 204 });
      response.headers.set("Cache-Control", "no-store");
      response.headers.set("X-Inbox-Revision", revision);
      return response;
    },
  };
  return [
    route("PATCH", "inbox:send"),
    route("DELETE", "inbox:manage"),
    spamFromSender,
    trustSender,
    forgetSample,
  ];
}
