// `/_/inbox/` on every host (docs/design/16-inbox.md, section 8): the app on the instance host, and the
// way to it from a project's own host. While the inbox is off the instance never asks this.
import { inboxFile, inboxPage } from "@/server/inbox-app";
import type { InstanceAuth } from "@/users/instance-auth";

const redirect = (location: string) =>
  new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store" },
  });

/** `rootUrl` is the instance's. `redirectProject` is the project whose own host was asked. */
export function createInboxApp(auth: Pick<InstanceAuth, "session">, rootUrl: string) {
  const respond = (request: Request, redirectProject: string | null): Response => {
    const { pathname, search } = new URL(request.url);
    if (redirectProject !== null) {
      return redirect(new URL(`/_/inbox/${redirectProject}/`, rootUrl).href);
    }
    const file = inboxFile(pathname, request);
    if (file) {
      return file;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    if (pathname === "/_/inbox") {
      return redirect(`/_/inbox/${search}`);
    }
    return auth.session(request)
      ? inboxPage(request)
      : redirect(`/_/admin/instance/login?next=${encodeURIComponent(pathname + search)}`);
  };
  return (request: Request, redirectProject: string | null): Response => {
    const response = respond(request, redirectProject);
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  };
}
