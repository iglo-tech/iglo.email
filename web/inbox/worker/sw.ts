// The inbox app's service worker (docs/design/16-inbox.md, section 8): notifications, and a page
// that says so when the app is opened offline. It stores nothing, so no mail stays in a cache.
//
// Adapted from hieunc229/mailflare public/sw.js (Copyright (C) the Mailflare authors, GNU AGPL v3).
// Modified for iglo.email.
import type { Envelope, PushPayload, PushSubscriptionInput, PushKey } from "@/inbox/types";
import { deviceLabel } from "@/web/inbox/lib/device";

declare const self: ServiceWorkerGlobalScope;
declare const ICON_URL: string;
declare const BADGE_URL: string;

const START = "/inbox/";

const offlinePage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Offline</title><style>:root{color-scheme:light dark}body{margin:0;min-height:100dvh;display:grid;place-content:center;justify-items:center;gap:12px;padding:24px;box-sizing:border-box;text-align:center;font:16px/1.5 system-ui,sans-serif;background:light-dark(#fff,#161616);color:light-dark(#171717,#f5f5f5)}h1{font-size:18px;margin:0}p{margin:0;max-width:320px;opacity:.7}a{margin-top:8px;padding:11px 20px;border-radius:8px;background:#1f5eff;color:#fff;text-decoration:none}</style></head><body><h1>You're offline</h1><p>Your mail will be here when you're connected again. Unsent drafts are safe on this device.</p><a href="">Try again</a></body></html>`;

/** Only a path of the app itself: a notification never leads anywhere else. */
function appPath(value: unknown): string {
  if (typeof value !== "string") {
    return START;
  }
  const url = URL.parse(value, self.location.origin);
  return url?.origin === self.location.origin && url.pathname.startsWith(START)
    ? url.pathname + url.search
    : START;
}

function payload(data: PushMessageData | null): Partial<PushPayload> {
  try {
    const value: unknown = data?.json();
    return typeof value === "object" && value !== null ? value : {};
  } catch {
    return {};
  }
}

async function setBadge(count: unknown): Promise<void> {
  if (typeof count !== "number" || !("setAppBadge" in self.navigator)) {
    return;
  }
  await (count > 0 ? self.navigator.setAppBadge(count) : self.navigator.clearAppBadge());
}

const appWindows = async () =>
  (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((client) =>
    new URL(client.url).pathname.startsWith(START),
  );

async function notify(event: PushEvent): Promise<void> {
  const message = payload(event.data);
  // Always shown, also over an open window: iOS ends a subscription that receives silent pushes.
  await self.registration.showNotification(message.title || "New email", {
    body: message.body || "Open your inbox to read it.",
    icon: ICON_URL,
    badge: BADGE_URL,
    tag: message.tag ?? "",
    data: { url: appPath(message.url) },
  });
  await setBadge(message.badge).catch(() => undefined);
  for (const client of await appWindows()) {
    client.postMessage({ type: "refresh" });
  }
}

/** How long the app may take to say it opens a conversation; the offline page never does. */
const ANSWER_MS = 1500;

const askToOpen = (client: Client, url: string) =>
  new Promise<boolean>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.addEventListener("message", () => resolve(true));
    port1.start();
    setTimeout(() => resolve(false), ANSWER_MS);
    client.postMessage({ type: "open", url }, [port2]);
  });

async function open(url: string): Promise<void> {
  const [client] = await appWindows();
  if (!client) {
    await self.clients.openWindow(url);
    return;
  }
  await client.focus().catch(() => undefined);
  // The app navigates itself, so an open draft stays.
  if (!(await askToOpen(client, url))) {
    await client.navigate(url);
  }
}

async function csrfToken(): Promise<string | undefined> {
  if (!("cookieStore" in self)) {
    return undefined;
  }
  return (await self.cookieStore.get("instance_csrf"))?.value ?? undefined;
}

/**
 * Tells the server the browser replaced this device's subscription. Without the token or the old
 * endpoint the app does it at its next start. A device the server no longer has stays removed.
 */
async function resubscribe(event: PushSubscriptionChangeEvent): Promise<void> {
  const token = await csrfToken();
  const known = event.oldSubscription?.endpoint;
  if (!token || !known) {
    return;
  }
  let subscription = event.newSubscription;
  if (!subscription) {
    const response = await fetch("/api/instance/push/key");
    if (!response.ok) {
      return;
    }
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- our own API's envelope, typed by src/inbox/types.ts
    const { data }: Envelope<PushKey> = await response.json();
    subscription = await self.registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: data.public_key,
    });
  }
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth) {
    return;
  }
  const input: PushSubscriptionInput = {
    endpoint,
    keys: { p256dh: keys.p256dh, auth: keys.auth },
    label: deviceLabel(self.navigator.userAgent, 0),
    old_endpoint: known,
    refresh: true,
  };
  const answer = await fetch("/api/instance/push/subscriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
    body: JSON.stringify(input),
  });
  if (answer.status === 404) {
    await subscription.unsubscribe();
  }
}

self.addEventListener("install", () => {
  void self.skipWaiting();
});
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});
self.addEventListener("push", (event) => {
  event.waitUntil(notify(event));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data: unknown = event.notification.data;
  event.waitUntil(
    open(appPath(typeof data === "object" && data !== null && "url" in data ? data.url : START)),
  );
});
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(resubscribe(event));
});
self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") {
    return;
  }
  event.respondWith(
    fetch(event.request).catch(
      () =>
        new Response(offlinePage, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
          },
        }),
    ),
  );
});
