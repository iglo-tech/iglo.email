export const INBOX_PATH = "/_/inbox";
export const isInboxPath = (path: string) =>
  path === INBOX_PATH || path.startsWith(INBOX_PATH + "/");

/** A path of the app itself, or null for anything else a notification could name. */
export function appPath(value: unknown, origin: string): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const path = value.startsWith(origin) ? value.slice(origin.length) : value;
  if (!path.startsWith(INBOX_PATH)) {
    return null;
  }
  // Dots can still lead out of it.
  const url = new URL(path, origin);
  return isInboxPath(url.pathname) ? url.pathname.replace(/\/+$/, "") + url.search : null;
}
