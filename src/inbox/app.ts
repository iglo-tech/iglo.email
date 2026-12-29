// `/_/inbox` on every host (docs/design/16-inbox.md, section 8): the app on the instance host, and the
// way to it from a project's own host. While the inbox is off the instance never asks this.
import { inboxFile, inboxPage } from "@/server/inbox-app";
import { operatorPage, operatorRedirect, pageRedirect } from "@/server/operator";
import type { InstanceAuth } from "@/users/instance-auth";

/** `rootUrl` is the instance's. `redirectProject` is the project whose own host was asked. */
export function createInboxApp(auth: Pick<InstanceAuth, "session">, rootUrl: string) {
  const respond = (request: Request, redirectProject: string | null): Response => {
    const url = new URL(request.url);
    const { pathname, search } = url;
    if (redirectProject !== null) {
      const project = `/_/inbox/${redirectProject}`;
      const page = operatorPage(pathname);
      const target = page?.startsWith(project + "/") ? page : project;
      return pageRedirect(new URL(page ? target + search : target, rootUrl).href);
    }
    const signedIn = () => !request.headers.has("authorization") && !!auth.session(request);
    const file = inboxFile(pathname, request, signedIn);
    if (file) {
      return file;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    return (
      operatorRedirect(request.method, url) ??
      (signedIn()
        ? inboxPage(request)
        : pageRedirect(`/_/admin/instance/login?next=${encodeURIComponent(pathname + search)}`))
    );
  };
  return (request: Request, redirectProject: string | null): Response => {
    const response = respond(request, redirectProject);
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  };
}
