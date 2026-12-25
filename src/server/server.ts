// The health handler is adapted from listmonk's cmd/handlers.go: HealthCheck.
import type { App } from "@/app";
import { ok, StreamedResponse } from "@/server/response";
import { Router } from "@/server/router";
import type { RestoreHold } from "@/settings/hold";

/** Names when a hold began. The body stays the same, since probes match it (D67). */
const HOLD_HEADER = "X-Iglo-Email-Hold";
/** B191 (D207): SES event ingestion, `fresh`, `stale` or `none`, then the last event's time. */
const SES_EVENTS_HEADER = "X-Iglo-Email-Ses-Events";

/** What the health route says of SES event ingestion: the last event, and whether it is stale. */
export interface IngestionHealth {
  last_event_at: string | null;
  stale: boolean;
}

/** The header value: `none`, or `fresh <time>` / `stale <time>`. A stale feed keeps the 200. */
export const ingestionHeader = (health: IngestionHealth) =>
  health.last_event_at ? `${health.stale ? "stale" : "fresh"} ${health.last_event_at}` : "none";

export function createRouter(
  hold: () => RestoreHold | null = () => null,
  ingestion?: () => IngestionHealth,
): Router {
  const router = new Router();
  router.route("GET", "/health", () => {
    const response = ok(true);
    const held = hold();
    if (held) {
      response.headers.set(HOLD_HEADER, held.since);
    }
    if (ingestion) {
      response.headers.set(SES_EVENTS_HEADER, ingestionHeader(ingestion()));
    }
    return response;
  });
  return router;
}

/** One app on its own router: the fixtures' server. Production serves an instance (serveRouted). */
export function startServer(app: App, router: Router = createRouter()) {
  return serveRouted({ host: app.bootstrap.host, port: app.bootstrap.port }, (request, peer) =>
    router.handle(app, request, peer),
  );
}

/**
 * How long a connection may stay silent while the client has to act: send the rest of a request,
 * take the answer, or ask again. Time the server needs doesn't count (`serveRouted`). Bun closes
 * the connection at a step of its own timer, up to a few seconds later.
 */
export const IDLE_SECONDS = 10;

/** Whether a body follows the headers. Asks the headers: `request.body` would start a stream. */
const hasBody = ({ headers }: Request) =>
  headers.has("transfer-encoding") || Number(headers.get("content-length") ?? 0) !== 0;

/**
 * The routing seam (14-projects section 2): one `Bun.serve` on the instance's port, which hands
 * every request and its peer address to `dispatch`. The instance picks the project by `Host`.
 *
 * It also decides when a connection's silence counts. Bun's timer belongs to the connection. It
 * runs while a body arrives and stops once all of it has, but it keeps running for a request
 * without a body, and a limit set for one request stays for the next. So it is off while such a
 * request is worked on, and on again before any answer is sent.
 */
export function serveRouted(
  listen: { readonly host: string; readonly port: number },
  dispatch: (request: Request, peerAddress: string) => Promise<Response>,
) {
  return Bun.serve({
    hostname: listen.host,
    port: listen.port,
    idleTimeout: IDLE_SECONDS,
    async fetch(request, server) {
      const peer = server.requestIP(request)?.address ?? "unknown";
      if (!hasBody(request)) {
        server.timeout(request, 0);
      }
      let response: Response;
      try {
        response = await dispatch(request, peer);
      } finally {
        server.timeout(request, IDLE_SECONDS);
      }
      if (response instanceof StreamedResponse) {
        response.onWait = (isWaiting) => server.timeout(request, isWaiting ? 0 : IDLE_SECONDS);
      }
      return response;
    },
  });
}

export type RoutedServer = ReturnType<typeof serveRouted>;
