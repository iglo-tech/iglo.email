// Notifications on this device (docs/design/16-inbox.md, section 8).
//
// Adapted from hieunc229/mailflare src/lib/push/client.ts (Copyright (C) the Mailflare authors, GNU
// AGPL v3). Modified for iglo.email.
import type { PushSubscriptionInput, PushSubscriptionRecord } from "@/inbox/types";
import { api, hasStatus } from "@/web/inbox/lib/api";
import { deviceLabel } from "@/web/inbox/lib/device";
import { forget, recall, remember } from "@/web/inbox/lib/storage";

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

const manager = async () => (await navigator.serviceWorker.getRegistration(SCOPE))?.pushManager;

const sameKey = (subscription: PushSubscription, key: string) => {
  const current = subscription.options.applicationServerKey;
  return (
    !current ||
    btoa(String.fromCharCode(...new Uint8Array(current))) ===
      key
        .replaceAll("-", "+")
        .replaceAll("_", "/")
        .padEnd(Math.ceil(key.length / 4) * 4, "=")
  );
};

/** The endpoint the server knows this device by, for when the browser replaces the subscription. */
const KNOWN = "iglo-inbox-push";
const ENDED = "iglo-inbox-push-ended";

export const pushHasEnded = (): boolean => recall(ENDED) !== null;
export const setPushHasEnded = (hasEnded: boolean): void =>
  hasEnded ? void remember(ENDED, "1") : forget(ENDED);

async function save(
  subscription: PushSubscription,
  known: string | undefined,
  refresh?: true,
): Promise<PushSubscriptionRecord> {
  const { endpoint = "", keys } = subscription.toJSON();
  const input: PushSubscriptionInput = {
    endpoint,
    keys: { p256dh: keys?.["p256dh"] ?? "", auth: keys?.["auth"] ?? "" },
    label: deviceLabel(navigator.userAgent, navigator.maxTouchPoints),
    old_endpoint: known === endpoint ? undefined : known,
    refresh,
  };
  const record = await api.savePush(input);
  remember(KNOWN, endpoint);
  return record;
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
  return save(subscription, recall(KNOWN) ?? old?.endpoint);
}

export interface PushSync {
  /** Null when notifications are off on this device. */
  readonly record: PushSubscriptionRecord | null;
  /** They were on, and stopped without being turned off here. */
  readonly hasEnded: boolean;
}

/**
 * Refreshes this device's record at the start, also when the browser replaced the subscription.
 * Never adds a device: one the server no longer has is unsubscribed here too.
 */
export async function syncPush(): Promise<PushSync> {
  const push = supportsPush() ? await manager() : undefined;
  const current = await push?.getSubscription();
  const known = recall(KNOWN) ?? current?.endpoint;
  if (!push || !known) {
    return { record: null, hasEnded: false };
  }
  if (Notification.permission !== "granted") {
    forget(KNOWN);
    return { record: null, hasEnded: true };
  }
  const { public_key: key } = await api.pushKey();
  const isUsable = current && sameKey(current, key);
  if (current && !isUsable) {
    await current.unsubscribe();
  }
  const subscription = isUsable
    ? current
    : await push.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  try {
    return { record: await save(subscription, known, true), hasEnded: false };
  } catch (error) {
    if (!hasStatus(error, 404)) {
      throw error;
    }
  }
  forget(KNOWN);
  await subscription.unsubscribe();
  return { record: null, hasEnded: true };
}

export async function disablePush(record: PushSubscriptionRecord): Promise<void> {
  await api.deletePush(record.uuid);
  forget(KNOWN);
  await (await (await manager())?.getSubscription())?.unsubscribe();
}

/**
 * Ends notifications in this browser alone. Pushes on their way there are lost, so a signed-out
 * device shows no mail. The next start offers to turn them on again.
 */
export async function dropPush(): Promise<void> {
  const push = supportsPush() ? await manager() : undefined;
  const subscription = await push?.getSubscription();
  forget(KNOWN);
  if (subscription) {
    await subscription.unsubscribe();
    setPushHasEnded(true);
  }
}

/** Ends notifications on this device, on the server first. Throws when that can't be done. */
export async function leavePush(): Promise<void> {
  const { record } = await syncPush();
  if (record) {
    await disablePush(record);
    setPushHasEnded(true);
  }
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
