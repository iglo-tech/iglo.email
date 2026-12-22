// Notifications on this device (docs/design/16-inbox.md, section 8).
//
// Adapted from hieunc229/mailflare src/lib/push/client.ts (Copyright (C) the Mailflare authors, GNU
// AGPL v3). Modified for iglo.email.
import type { PushSubscriptionInput, PushSubscriptionRecord } from "@/inbox/types";
import { api } from "@/web/inbox/lib/api";

const SCOPE = "/inbox/";

const isApple = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  // An iPad says it is a Mac.
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

export const isInstalled = (): boolean =>
  window.matchMedia("(display-mode: standalone)").matches ||
  ("standalone" in navigator && navigator.standalone === true);

/** iPhones and iPads give notifications only to an app on the Home Screen. */
export const needsHomeScreen = (): boolean => isApple() && !isInstalled();

export const supportsPush = (): boolean =>
  window.isSecureContext &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window;

export async function registerWorker(): Promise<ServiceWorkerRegistration | undefined> {
  return "serviceWorker" in navigator
    ? navigator.serviceWorker.register("/inbox/sw.js", { scope: SCOPE, updateViaCache: "none" })
    : undefined;
}

/** "Safari on iPhone": how the device is called in the list. */
export function deviceLabel(agent = navigator.userAgent, touchPoints = navigator.maxTouchPoints) {
  const browser =
    [
      ["Edg", "Edge"],
      ["OPR/", "Opera"],
      ["SamsungBrowser", "Samsung Internet"],
      ["Firefox|FxiOS", "Firefox"],
      ["Chrome|CriOS", "Chrome"],
      ["Safari", "Safari"],
    ].find(([pattern]) => new RegExp(pattern ?? "").test(agent))?.[1] ?? "Browser";
  const system = [
    ["iPhone", "iPhone"],
    ["iPad", "iPad"],
    ["Android", "Android"],
    ["Macintosh", touchPoints > 1 ? "iPad" : "Mac"],
    ["Windows", "Windows"],
    ["CrOS", "Chromebook"],
    ["Linux", "Linux"],
  ].find(([pattern]) => new RegExp(pattern ?? "").test(agent))?.[1];
  return system ? `${browser} on ${system}` : browser;
}

const manager = async () => (await navigator.serviceWorker.getRegistration(SCOPE))?.pushManager;

const sameKey = (subscription: PushSubscription, key: string) => {
  const current = subscription.options.applicationServerKey;
  return (
    !current ||
    new Uint8Array(current).toBase64({ alphabet: "base64url", omitPadding: true }) === key
  );
};

async function save(
  subscription: PushSubscription,
  replaced?: string,
): Promise<PushSubscriptionRecord> {
  const { endpoint = "", keys } = subscription.toJSON();
  const input: PushSubscriptionInput = {
    endpoint,
    keys: { p256dh: keys?.["p256dh"] ?? "", auth: keys?.["auth"] ?? "" },
    label: deviceLabel(),
    old_endpoint: replaced,
  };
  return api.savePush(input);
}

/** Asks for permission, so it must start from a click. Resolves to this device's record. */
export async function enablePush(): Promise<PushSubscriptionRecord | "denied" | "dismissed"> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    return permission === "denied" ? "denied" : "dismissed";
  }
  await registerWorker();
  const push = (await navigator.serviceWorker.ready).pushManager;
  const { public_key: key } = await api.pushKey();
  const old = await push.getSubscription();
  if (old && !sameKey(old, key)) {
    await old.unsubscribe();
  }
  const subscription = await push.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  return save(subscription, old?.endpoint === subscription.endpoint ? undefined : old?.endpoint);
}

/** Sends this device's subscription again, which heals a rotated one. Null when it has none. */
export async function syncPush(): Promise<PushSubscriptionRecord | null> {
  if (!supportsPush() || Notification.permission !== "granted") {
    return null;
  }
  const push = await manager();
  const subscription = await push?.getSubscription();
  if (!push || !subscription) {
    return null;
  }
  const { public_key: key } = await api.pushKey();
  if (sameKey(subscription, key)) {
    return save(subscription);
  }
  await subscription.unsubscribe();
  const renewed = await push.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  return save(renewed, subscription.endpoint);
}

export async function disablePush(record: PushSubscriptionRecord): Promise<void> {
  await api.deletePush(record.uuid);
  await (await (await manager())?.getSubscription())?.unsubscribe();
}

/** The count on the app's icon. */
export function showBadge(count: number): void {
  if ("setAppBadge" in navigator) {
    void (count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(
      // Browsers refuse it where the app isn't installed.
      () => undefined,
    );
  }
}
