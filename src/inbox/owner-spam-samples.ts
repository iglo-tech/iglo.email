// The spam samples' owner mount in shared mode (#403, section 4.4): listing and forgetting
// live here, on the instance session only, like sender-blocks (#399) — never on a project
// mount. Matching at delivery stays instance-wide by design (a report in any project teaches
// every mailbox), but managing that one memory is the owner's alone: a project must neither
// read the whole instance table nor lift another project's teaching. In legacy mode there is
// no shared table to protect — each project's samples live in its own database and its own
// mounts list and forget them (src/inbox/api.ts).
import { sampleId } from "@/inbox/api";
import type { ScopedInboxReads } from "@/inbox/scoped-reads";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import type { InboxStore } from "@/inbox/store";
import type { InboxScope } from "@/inbox/scope";
import type { RequestContext } from "@/server/context";
import { HttpError, ok } from "@/server/response";

interface Call {
  params: RequestContext["params"];
  query: URLSearchParams;
  scope: InboxScope;
  revision: string;
  reads: ScopedInboxReads;
  revalidate(): void;
}

function ownerOnly(call: Call) {
  if (call.scope.kind !== "owner") {
    throw new HttpError(403);
  }
}

export function ownerSpamSampleRoutes({
  store,
  assertWritable,
  canChange,
}: {
  store: InboxStore;
  assertWritable: () => void;
  canChange: (uuid: string, projectId: string | null) => boolean;
}) {
  return [
    {
      method: "GET" as const,
      path: "/spam-samples",
      permission: "inbox:get" as const,
      handler(call: Call) {
        ownerOnly(call);
        call.revalidate();
        if (call.query.has("revision") && call.query.get("revision") !== call.revision) {
          throw new HttpError(409, "Inbox changed");
        }
        const response = ok(call.reads.spamSamples());
        response.headers.set("X-Inbox-Revision", call.revision);
        return response;
      },
    },
    {
      // Forgetting is a thread-level sender decision like the manual trust mark
      // (inbox:send), here additionally owner-only because the memory is instance-wide.
      method: "DELETE" as const,
      path: "/spam-samples/:id",
      permission: "inbox:send" as const,
      handler(call: Call) {
        ownerOnly(call);
        if (
          call.query.getAll("revision").length !== 1 ||
          call.query.get("revision") !== call.revision
        ) {
          throw new HttpError(409, "Reload the inbox");
        }
        const check = () => {
          call.revalidate();
          assertWritable();
          if (call.reads.revision() !== call.revision) {
            throw new HttpError(409, "Reload the inbox");
          }
        };
        check();
        const writes = new ScopedInboxWrites(store, { kind: "owner" }, check, canChange);
        writes.deleteSpamSample(sampleId(call));
        check();
        const response = new Response(null, { status: 204 });
        response.headers.set("X-Inbox-Revision", call.revision);
        return response;
      },
    },
  ];
}
