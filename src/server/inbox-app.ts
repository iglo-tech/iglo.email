// The inbox app's own files (docs/design/16-inbox.md, sections 8 and 9): the page, its manifest and
// its service worker at fixed names, and the hashed files under /inbox/static/.
import { must } from "@/invariant";
import { assets } from "@/server/asset-manifest";
import { assetResponse } from "@/server/assets";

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

function fixedFile(name: string, method: string, headers: Record<string, string> = {}): Response {
  const asset = must(assets[`/inbox/static/${name}`], name);
  const file = Bun.file(asset.path);
  return new Response(method === "HEAD" ? null : file, {
    headers: {
      "Content-Type": asset.type,
      "Content-Length": String(file.size),
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

/**
 * The files browsers fetch without cookies, so they are served without a session: the bundles and
 * icons, the manifest and the service worker. Undefined for any other path.
 */
export function inboxFile(path: string, method: string): Response | undefined {
  if (method === "GET" || method === "HEAD") {
    if (path === "/inbox/sw.js") {
      return fixedFile("sw.js", method, {
        "Content-Security-Policy": "default-src 'none'; connect-src 'self'",
      });
    }
    if (path === "/inbox/manifest.webmanifest") {
      return fixedFile("manifest.webmanifest", method);
    }
  }
  return path.startsWith("/inbox/static/") ? assetResponse(path, method) : undefined;
}

/** The app's page, the answer to every other GET under /inbox/ with a session. */
export function inboxPage(method: string): Response {
  return fixedFile("index.html", method, {
    "Content-Security-Policy": pagePolicy,
    "Cache-Control": "no-store",
    "Referrer-Policy": "same-origin",
  });
}
