// Static response behavior follows listmonk cmd/init.go: staticServer.
import { assets } from "@/server/asset-manifest";
import { errorResponse, HttpError } from "@/server/response";
import { posix } from "node:path";

type Asset = (typeof assets)[string];
export type AssetRequest = Pick<Request, "method" | "headers">;

/** Whether an Accept-Encoding header takes gzip (RFC 9110, section 12.5.3). */
export function takesGzip(header: string | null): boolean {
  const weights = new Map(
    (header ?? "").split(",").map((item) => {
      const [coding = "", ...parameters] = item.split(";").map((part) => part.trim().toLowerCase());
      const weight = parameters.find((parameter) => parameter.startsWith("q="));
      return [coding, weight ? Number(weight.slice(2)) : 1];
    }),
  );
  return (weights.get("gzip") ?? weights.get("*") ?? 0) > 0;
}

/** An embedded file, compressed where that was worth it at build time and the client takes it. */
export function embeddedFile(
  asset: Asset,
  { method, headers }: AssetRequest,
  more: Record<string, string>,
): Response {
  const packed = takesGzip(headers.get("accept-encoding")) ? asset.gzip : undefined;
  const file = Bun.file(packed ?? asset.path);
  return new Response(method === "HEAD" ? null : file, {
    headers: {
      "Content-Type": asset.type,
      "Content-Length": String(file.size),
      ...(asset.gzip ? { Vary: "Accept-Encoding" } : undefined),
      ...(packed ? { "Content-Encoding": "gzip" } : undefined),
      ...more,
    },
  });
}

export function assetResponse(
  path: string,
  request: AssetRequest,
  inboxSession?: () => boolean,
): Response | undefined {
  const { method } = request;
  const prefix = path.startsWith("/public/static/")
    ? "/public/static/"
    : path.startsWith("/_/admin/static/")
      ? "/_/admin/static/"
      : path.startsWith("/_/inbox/static/")
        ? "/_/inbox/static/"
        : undefined;
  if (!prefix) {
    return undefined;
  }
  // D21: permit metadata-only probes and advertise every supported method.
  const allow = "OPTIONS, GET, HEAD";
  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { Allow: allow } });
  }
  if (method !== "GET" && method !== "HEAD") {
    const response = errorResponse(new HttpError(405, "Method Not Allowed"), method);
    response.headers.set("Allow", allow);
    return response;
  }
  let canonical = "";
  try {
    // Go's file server receives a decoded path and cleans redundant separators.
    // Decode once, then stay inside this asset namespace and the embedded map.
    canonical = posix.normalize(decodeURIComponent(path));
  } catch {
    // Invalid UTF-8 cannot name an embedded resource; malformed escape syntax is
    // rejected earlier by the router's transport boundary.
  }
  const asset =
    canonical.startsWith(prefix) && Object.hasOwn(assets, canonical)
      ? assets[canonical]
      : undefined;
  if (!asset) {
    return new Response(method === "HEAD" ? null : "404 page not found\n", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Content-Length": "19" },
    });
  }
  // Decide from the resolved asset, so encoded names and extra separators have the
  // same access and cache policy. Installation fetches icons without cookies.
  if (prefix === "/_/inbox/static/" && asset.type !== "image/png") {
    const headers = { "Cache-Control": "private, no-store" };
    return inboxSession?.()
      ? embeddedFile(asset, request, headers)
      : new Response(null, { status: 401, headers });
  }
  return embeddedFile(asset, request, { "Cache-Control": "public, max-age=31536000, immutable" });
}
