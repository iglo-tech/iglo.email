import { emlQuery } from "@/inbox/api";
import type { BodyRules } from "@/inbox/body";
import type { createInstanceImport } from "@/inbox/instance-import";
import type { InboxScope } from "@/inbox/scope";
import type { RequestContext } from "@/server/context";
import { HttpError, ok } from "@/server/response";

interface Call extends Pick<RequestContext, "request" | "params"> {
  query: URLSearchParams;
  scope: InboxScope;
  revision: string;
  reads: { revision(): string };
  revalidate(): void;
  json(): Promise<ReadonlyMap<string, unknown>>;
  body(rules: BodyRules): Promise<Uint8Array<ArrayBuffer>>;
}

type Importer = ReturnType<typeof createInstanceImport>;
type Access = ReturnType<Importer["forGrant"]>;

export function scopedImportRoutes(importer: Importer) {
  function route<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    handle: (call: Call, access: Access, query: URLSearchParams) => T,
  ) {
    return {
      method,
      path,
      permission: "inbox:manage" as const,
      async handler(call: Call) {
        const query = new URLSearchParams(call.query);
        const { revision, scope, reads } = call;
        const check = () => {
          call.revalidate();
          if (reads.revision() !== revision) {
            throw new HttpError(409, "Reload the Inbox");
          }
        };
        if (
          method !== "GET" &&
          (query.getAll("revision").length !== 1 || query.get("revision") !== revision)
        ) {
          throw new HttpError(409, "Reload the Inbox");
        }
        query.delete("revision");
        if (path !== "/import/eml" && query.size) {
          throw new HttpError(400, "Invalid import parameters");
        }
        check();
        const data = await handle(call, importer.forGrant({ scope, revalidate: check }), query);
        check();
        const response = ok(data);
        response.headers.set("Cache-Control", "no-store");
        response.headers.set("X-Inbox-Revision", revision);
        return response;
      },
    };
  }
  return [
    route("POST", "/import/eml", async (call, access, query) => {
      const type = call.request.headers.get("content-type") ?? "";
      if (type.split(";", 1)[0]?.trim().toLowerCase() !== "message/rfc822") {
        throw new HttpError(415);
      }
      const input = emlQuery(query);
      const raw = await call.body(access.emlBody);
      return access.eml(raw, input, () => call.revalidate());
    }),
    route("POST", "/import/imap", async (call, access) => {
      const fields = await call.json();
      for (const field of fields.keys()) {
        if (!["mailbox", "host", "port", "username", "password", "include"].includes(field)) {
          throw new HttpError(400, "Invalid IMAP import");
        }
      }
      return access.start(Object.fromEntries(fields));
    }),
    route("GET", "/import/jobs", (_call, access) => access.jobs()),
    route("GET", "/import/jobs/:uuid", (call, access) => access.get(call.params.uuid ?? "")),
    route("DELETE", "/import/jobs/:uuid", (call, access) => access.cancel(call.params.uuid ?? "")),
  ];
}
