// Browser routes only (D215).
import type { Handler } from "@/server/context";
import type { Router } from "@/server/router";

// The inbox can have a project called "static", but no page below it has a file extension.
export const inboxStaticFile = /^\/_\/inbox\/static\/.*(?:\.|%2e)/i;

/** A form without an action posts to the current URL, so the browser carries #tab through
 * redirects without sending it to the server. Restrict this to local tabbed pages. In
 * particular a project handoff can redirect to a different origin. */
export function loginFormAction(action: string, next: string): string | undefined {
  const path = next.split(/[?#]/, 1)[0] ?? "";
  const tabbed = action.startsWith("/_/admin/instance/")
    ? path === "/_/admin/instance/settings"
    : path === "/_/admin/settings" || /^\/_\/admin\/campaigns\/\d+$/.test(path);
  return tabbed ? undefined : action;
}

export function loginFormResponse(body: string, cookies: ReadonlyArray<string>): Response {
  const headers = new Headers({
    "Content-Type": "text/html; charset=UTF-8",
    "Cache-Control": "no-store",
  });
  for (const value of cookies) {
    headers.append("Set-Cookie", value);
  }
  return new Response(`<!DOCTYPE html>${body}`, { headers });
}

/** A document probe follows the page's access checks without replacing a form's nonce.
 * Register handoff actions separately: HEAD must never mint or spend a token. */
export function registerOperatorPage(router: Router, path: string, handler: Handler): void {
  router.route("GET", path, handler);
  router.route("HEAD", path, async (context) => {
    const response = new Response(null, await handler(context));
    response.headers.delete("Set-Cookie");
    return response;
  });
}

/** The canonical path of an operator page, or undefined for a file or another route. */
export function operatorPage(pathname: string): string | undefined {
  if (!/^\/_\/(?:admin|inbox)(?:\/|$)/.test(pathname) && !/^\/_\/*$/.test(pathname)) {
    return undefined;
  }
  const path = pathname.replace(/\/+$/, "");
  if (
    path === "/_/admin/static" ||
    path.startsWith("/_/admin/static/") ||
    path === "/_/admin/custom.js" ||
    path === "/_/admin/custom.css" ||
    path === "/_/inbox/sw.js" ||
    path === "/_/inbox/manifest.webmanifest" ||
    inboxStaticFile.test(path)
  ) {
    return undefined;
  }
  return path;
}

export function pageRedirect(location: string, status: 302 | 307 | 308 = 302): Response {
  return new Response(null, {
    status,
    headers: {
      Location: location,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function operatorRedirect(method: string, { pathname, search }: URL): Response | undefined {
  if (method !== "GET" && method !== "HEAD") {
    return undefined;
  }
  if (pathname === "/_") {
    return pageRedirect("/_/admin" + search);
  }
  if (pathname.endsWith("/")) {
    const page = operatorPage(pathname);
    if (page) {
      return pageRedirect(page + search, 308);
    }
  }
  return undefined;
}
