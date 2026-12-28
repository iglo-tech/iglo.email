// The inbox app's own files (docs/design/16-inbox.md, sections 8 and 9): the page, its manifest and
// its service worker at fixed names, and the hashed files under /_/inbox/static/.
import { must } from "@/invariant";
import { assets } from "@/server/asset-manifest";
import { assetResponse, embeddedFile } from "@/server/assets";
import type { AssetRequest } from "@/server/assets";

const pagePolicy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** Every file has an extension, and no page has a dot: a project can be called `static` too. */
const staticFile = /^\/_\/inbox\/static\/.*(?:\.|%2e)/i;

const fixedFile = (name: string, request: AssetRequest, headers: Record<string, string> = {}) =>
  embeddedFile(must(assets[`/inbox-fixed/static/${name}`], name), request, {
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });

/**
 * The files browsers fetch without cookies, so they are served without a session: the bundles and
 * icons, the manifest and the service worker. Undefined for any other path.
 */
export function inboxFile(path: string, request: AssetRequest): Response | undefined {
  const { method } = request;
  if (method === "GET" || method === "HEAD") {
    if (path === "/_/inbox/sw.js") {
      return fixedFile("sw.js", request, {
        "Content-Security-Policy": "default-src 'none'; connect-src 'self'",
      });
    }
    if (path === "/_/inbox/manifest.webmanifest") {
      return fixedFile("manifest.webmanifest", request);
    }
  }
  return staticFile.test(path) ? assetResponse(path, request) : undefined;
}

/** The app's page, the answer to every other GET under /_/inbox/ with a session. */
export function inboxPage(request: AssetRequest): Response {
  return fixedFile("index.html", request, {
    "Content-Security-Policy": pagePolicy,
    "Cache-Control": "no-store",
    "Referrer-Policy": "same-origin",
  });
}
