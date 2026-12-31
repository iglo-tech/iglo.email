import {
  reportSpamFromSender,
  retroSweepApplyInput,
  retroSweepPreviewInput,
  senderTrustInput,
  threadsPatch,
  uuids,
} from "@/inbox/api";
import type { FilterBrand } from "@/inbox/brands";
import type { InboxScope } from "@/inbox/scope";
import { filters } from "@/inbox/scoped-api";
import type { ScopedInboxReads } from "@/inbox/scoped-reads";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import type { InboxStore } from "@/inbox/store";
import { HttpError, ok } from "@/server/response";

interface Call {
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
  brands,
}: {
  store: InboxStore;
  assertWritable: () => void;
  canChange: (uuid: string, projectId: string | null) => boolean;
  /** The brands the retro-sweep's impersonation rule watches (#405), read like delivery's. */
  brands?: () => ReadonlyArray<FilterBrand> | undefined;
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
  // The retro-sweep (#405): preview judges stored mail in this scope and moves nothing, so
  // it is a read (inbox:get); apply re-judges and moves the still-matching messages to spam,
  // a thread move like PATCH /threads (inbox:send). Both take the current revision query,
  // like every shared mutation above.
  const retroPreviewRoute = {
    method: "POST" as const,
    path: "/retro-sweep/preview",
    permission: "inbox:get" as const,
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
      const input = retroSweepPreviewInput(await call.json());
      const writes = new ScopedInboxWrites(store, call.scope, check, canChange);
      const result = writes.retroPreview(input.rules, brands?.());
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
  const retroApplyRoute = {
    method: "POST" as const,
    path: "/retro-sweep/apply",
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
      const input = retroSweepApplyInput(await call.json());
      const writes = new ScopedInboxWrites(store, call.scope, check, canChange);
      const result = writes.retroApply(input.threads, input.rules, brands?.());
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
  // No /spam-samples delete here (#403 review): forgetting a sample in shared mode is
  // owner-only (src/inbox/owner-spam-samples.ts), like sender-blocks — a project must not
  // lift another project's teaching from the one instance-wide memory.
  return [
    route("PATCH", "inbox:send"),
    route("DELETE", "inbox:manage"),
    spamFromSender,
    trustSender,
    retroPreviewRoute,
    retroApplyRoute,
  ];
}
