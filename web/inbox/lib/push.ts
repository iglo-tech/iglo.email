// Notifications on this device (docs/design/16-inbox.md, section 8).
//
// Adapted from hieunc229/mailflare src/lib/push/client.ts (Copyright (C) the Mailflare authors, GNU
// AGPL v3). Modified for iglo.email.
import type { PushSubscriptionInput, PushSubscriptionRecord } from "@/inbox/types";
import { api, hasStatus } from "@/web/inbox/lib/api";
import { INBOX_PATH } from "@/web/inbox/lib/app-path";
import { deviceLabel } from "@/web/inbox/lib/device";
import { forget, recall, remember } from "@/web/inbox/lib/storage";

const previousScope = INBOX_PATH + "/";

const isApple = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  // An iPad says it is a Mac.
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

export const isInstalled = (): boolean =>
  window.matchMedia("(display-mode: standalone)").matches ||
  ("standalone" in navigator && navigator.standalone === true);

/** iPhones and iPads give notifications only to an app on the Home Screen. */
export const needsHomeScreen = (): boolean => isApple() && !isInstalled();

/** A page inside another app, such as a link opened in a mail app, doesn't name Safari and can't. */
export const canAddToHomeScreen = (): boolean =>
  needsHomeScreen() && /Safari\//.test(navigator.userAgent);

export const supportsPush = (): boolean =>
  window.isSecureContext &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window;

export async function registerWorker(): Promise<ServiceWorkerRegistration | undefined> {
  if (!("serviceWorker" in navigator)) {
    return undefined;
  }
  const registration = await navigator.serviceWorker.register("/_/inbox/sw.js", {
    scope: INBOX_PATH,
    updateViaCache: "none",
  });
  // Subscriptions belong to a registration. Keep the old one until its device is
  // unsubscribed, including when a user first launches from the slashless URL.
  const old = await navigator.serviceWorker.getRegistration(previousScope);
  if (
    old?.scope === location.origin + previousScope &&
    !(await old.pushManager?.getSubscription())
  ) {
    await old.unregister();
  }
  return registration;
}

// This URL matches both scopes. The more specific one owns any existing subscription.
const manager = async () =>
  (await navigator.serviceWorker.getRegistration(previousScope))?.pushManager;

const currentSubscription = async () =>
  supportsPush() ? await (await manager())?.getSubscription() : undefined;

/** The browser may never answer a push call, and signing out can't wait for that. */
const PATIENCE_MS = 10_000;

const inTime = <T>(answer: Promise<T>): Promise<T> =>
  Promise.race([
    answer,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("The browser didn't answer")), PATIENCE_MS);
    }),
  ]);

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
/**
 * The uuid of this device's record. Kept until the server has said that it removed it: a 404 can also
 * mean that receiving is off, and the record is still there when it is on again.
 */
const DEVICE = "iglo-inbox-push-device";

export const pushDevice = (): string | null => recall(DEVICE);
/** Once the server has removed the record. */
export function forgetPushDevice(): void {
  forget(KNOWN);
  forget(DEVICE);
}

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
  remember(DEVICE, record.uuid);
  return record;
}

/** The refreshed record, or null when the server doesn't know this device now. */
async function refreshed(
  subscription: PushSubscription,
  known: string,
): Promise<PushSubscriptionRecord | null> {
  try {
    return await save(subscription, known, true);
  } catch (error) {
    if (!hasStatus(error, 404)) {
      throw error;
    }
  }
  forget(KNOWN);
  return null;
}

/** Asks for permission, so it must start from a click. Resolves to this device's record. */
export async function enablePush(): Promise<PushSubscriptionRecord | "denied" | "dismissed"> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    return permission === "denied" ? "denied" : "dismissed";
  }
  await registerWorker();
  const ready = await navigator.serviceWorker.ready;
  const push = (await manager()) ?? ready.pushManager;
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
  const record = await refreshed(subscription, known);
  if (record) {
    return { record, hasEnded: false };
  }
  await subscription.unsubscribe();
  return { record: null, hasEnded: true };
}

export async function disablePush(record: PushSubscriptionRecord): Promise<void> {
  await api.deletePush(record.uuid);
  forgetPushDevice();
  await (await (await manager())?.getSubscription())?.unsubscribe();
}

/**
 * Ends notifications in this browser alone, as far as it answers. The next start offers to turn them
 * on again. The device's record is left for signing out to remove.
 */
export async function dropPush(): Promise<void> {
  if (recall(KNOWN) !== null) {
    forget(KNOWN);
    setPushHasEnded(true);
  }
  try {
    const subscription = await inTime(currentSubscription());
    if (subscription) {
      setPushHasEnded(true);
      await inTime(subscription.unsubscribe());
    }
  } catch {
    // Nothing more can be done here.
  }
}

/**
 * Ends notifications on this device, on the server first. Never makes a subscription. Throws when
 * the server or the browser doesn't answer.
 */
export async function leavePush(): Promise<void> {
  const subscription = await inTime(currentSubscription());
  const device =
    pushDevice() ??
    (subscription && (await refreshed(subscription, recall(KNOWN) ?? subscription.endpoint))?.uuid);
  if (device) {
    try {
      await api.deletePush(device);
    } catch (error) {
      // Removed from another device, or receiving is off: signing out names the record again.
      if (!hasStatus(error, 404)) {
        throw error;
      }
    }
    setPushHasEnded(true);
  }
  forget(KNOWN);
  if (subscription) {
    await inTime(subscription.unsubscribe());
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
