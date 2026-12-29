// Native (docs/design/16-inbox.md, sections 7 and 8): the instance's push devices and the inbox
// overview, with the instance session, and the loop that sends.
import type { App } from "@/app";
import type { RoutedInbox } from "@/inbox/project";
import { plain } from "@/inbox/mime";
import type { PushPayload, PushSubscriptionInput, PushTest } from "@/inbox/types";
import { createPushClient } from "@/push/client";
import { inboxOn } from "@/inbox/switch";
import type { PushTransport } from "@/push/client";
import { importReceiverKey } from "@/push/encrypt";
import { createPushLoop, delivered, expired, pushError } from "@/push/loop";
import { createPushStore, OTHER_KEY } from "@/push/store";
import { createOverview, createOwnerOverview } from "@/push/summary";
import { createVapid } from "@/push/vapid";
import type { RequestContext } from "@/server/context";
import { HttpError, ok } from "@/server/response";
import { Router } from "@/server/router";
import { refuseWhileHeld } from "@/settings/hold";
import type { InstanceSettingsReader } from "@/settings/instance";
import type { InstanceAuth } from "@/users/instance-auth";
import { readBody } from "@/users/input";
import { blockedAddress } from "@/webhooks/address";
import { isIP } from "node:net";

const ENDPOINT_LENGTH = 2048;
const LABEL_LENGTH = 100;
const TEST_TTL = 60;

const invalid = (field: string) => new HttpError(400, `Invalid ${field}`);

/** Refused here when it can be told without a lookup; the address is checked on every connection. */
function endpoint(value: unknown, field: string): string {
  const url =
    typeof value === "string" && value.length <= ENDPOINT_LENGTH ? URL.parse(value) : null;
  const host = url?.hostname.replaceAll(/^\[|\]$/g, "") ?? "";
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (isIP(host) && blockedAddress(host))
  ) {
    throw invalid(`${field}: a public https address is required`);
  }
  return url.href;
}

function binary(value: unknown, length: number) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,100}={0,2}$/.test(value)) {
    return null;
  }
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === length ? new Uint8Array(bytes) : null;
}

/** The fields read from a request body, each still to be checked. */
function object(value: unknown): value is {
  endpoint?: unknown;
  old_endpoint?: unknown;
  refresh?: unknown;
  label?: unknown;
  keys?: unknown;
  p256dh?: unknown;
  auth?: unknown;
} {
  return typeof value === "object" && value !== null;
}

async function subscription(request: Request): Promise<PushSubscriptionInput> {
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "application/json") {
    throw new HttpError(415);
  }
  const text = await readBody(request);
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    throw new HttpError(400);
  }
  if (!object(input)) {
    throw new HttpError(400);
  }
  const keys = object(input.keys) ? input.keys : {};
  const p256dh = binary(keys.p256dh, 65);
  const auth = binary(keys.auth, 16);
  const onCurve =
    !!p256dh &&
    (await importReceiverKey(p256dh).then(
      () => true,
      () => false,
    ));
  if (!p256dh || !onCurve) {
    throw invalid("keys.p256dh");
  }
  if (!auth) {
    throw invalid("keys.auth");
  }
  if (input.refresh !== undefined && input.refresh !== true) {
    throw invalid("refresh");
  }
  const label = typeof input.label === "string" ? plain(input.label).trim() : "";
  const fields: PushSubscriptionInput = {
    endpoint: endpoint(input.endpoint, "endpoint"),
    keys: {
      p256dh: Buffer.from(p256dh).toString("base64url"),
      auth: Buffer.from(auth).toString("base64url"),
    },
    label: Array.from(label).slice(0, LABEL_LENGTH).join("") || "Device",
  };
  if (input.old_endpoint !== undefined && input.old_endpoint !== null) {
    Object.assign(fields, { old_endpoint: endpoint(input.old_endpoint, "old_endpoint") });
  }
  if (input.refresh) {
    Object.assign(fields, { refresh: true });
  }
  return fields;
}

type PushMode =
  | { owner?: undefined; projects: () => Array<RoutedInbox> }
  | {
      owner: { held: () => boolean; projects: () => ReadonlyArray<{ slug: string; name: string }> };
    };

export function createPush(
  options: PushMode & {
    app: App;
    auth: InstanceAuth;
    settings: InstanceSettingsReader;
    counts: () => { waiting: number; unrouted: number; kept: number };
    transport?: PushTransport | undefined;
  },
) {
  const { app, auth, settings } = options;
  const { clock, db, logger } = app;
  const store = createPushStore(db, clock);
  const subject = new URL(app.bootstrap.rootUrl);
  subject.protocol = "https:";
  const vapid = createVapid({ store, clock, subject: subject.href.replace(/\/+$/, "") });
  const client = createPushClient({ vapid, clock, transport: options.transport });
  const announces = (project: string) =>
    inboxOn(settings) &&
    (!!options.owner || options.projects().some(({ slug }) => slug === project));
  const loop = createPushLoop({
    db,
    clock,
    logger,
    store,
    client,
    announces,
    owner: options.owner,
  });

  const overview = options.owner
    ? createOwnerOverview(db, options.owner.projects, options.counts)
    : createOverview({
        projects: options.projects,
        counts: options.counts,
        logger,
      });

  const stopping = new AbortController();

  /** Whether mail can arrive. */
  function receiving() {
    const current = settings.read();
    const topics: unknown = current["inbox.ses_topic_arns"];
    return (
      inboxOn(settings) &&
      Array.isArray(topics) &&
      topics.length > 0 &&
      !!current["inbox.s3_bucket"]
    );
  }

  async function test(context: RequestContext): Promise<Response> {
    refuseWhileHeld(db);
    if (options.owner?.held()) {
      throw new HttpError(503);
    }
    const target = store.target(context.params.uuid ?? "");
    if (!target) {
      throw new HttpError(404);
    }
    if (!target.current) {
      return ok({ accepted: false, error: OTHER_KEY } satisfies PushTest);
    }
    const id = crypto.randomUUID();
    const payload: PushPayload = {
      id,
      title: "iglo.email",
      body: "Notifications work on this device.",
      url: "/_/inbox",
      tag: id,
      badge: overview.counts().unread,
    };
    const signal = AbortSignal.any([context.request.signal, stopping.signal]);
    const result = await client.send(
      target,
      payload,
      TEST_TTL,
      signal,
      () => !options.owner?.held(),
    );
    // Cut by a shutdown or a client that left, whatever had arrived: nothing is recorded.
    if (signal.aborted) {
      return ok({ accepted: false, error: "The test was interrupted" } satisfies PushTest);
    }
    let error: string | null = null;
    if (delivered(result)) {
      store.succeeded(target);
    } else if (expired(result)) {
      store.gone(target);
      error = "The push service no longer knows this device";
    } else if (result.status !== null && result.otherKey) {
      error = OTHER_KEY;
      store.unbind(target);
    } else {
      error = pushError(result);
      store.failed(target, error);
    }
    return ok({ accepted: error === null, error } satisfies PushTest);
  }

  const router = new Router();
  router.use(async (context, next) => {
    auth.authorize(context.request);
    const response = await next();
    response.headers.set("Cache-Control", "no-store");
    return response;
  });
  router.route("GET", "/api/instance/inbox/summary", () => ok(overview.summary(receiving())));
  router.route("GET", "/api/instance/push/key", async () =>
    ok({ public_key: await vapid.publicKey() }),
  );
  router.route("GET", "/api/instance/push/subscriptions", () => ok(store.list()));
  router.route("POST", "/api/instance/push/subscriptions", async (context) => {
    const input = await subscription(context.request);
    const serverKey = await vapid.publicKey();
    // The session can end while the body and the key are awaited: a password change must hold.
    return ok(store.save(input, serverKey, () => void auth.authorize(context.request)));
  });
  router.route("DELETE", "/api/instance/push/subscriptions/:uuid", (context) => {
    if (!store.remove(context.params.uuid ?? "")) {
      throw new HttpError(404);
    }
    return new Response(null, { status: 204 });
  });
  router.route("POST", "/api/instance/push/subscriptions/:uuid/test", test);

  return {
    handle: (request: Request, peer: string) => router.handle(app, request, peer),
    /** A deleted project's queued notifications. */
    forget: (slug: string) => {
      if (!options.owner) {
        store.forgetProject(slug);
      }
    },
    /** Unread per project and the intake's counts, for the Projects page. */
    overview: overview.counts,
    start(_fail: (error: unknown) => void) {
      loop.start();
    },
    /** A device test in flight is cut with it, and writes nothing after. */
    stop() {
      stopping.abort();
      return loop.stop();
    },
  };
}
