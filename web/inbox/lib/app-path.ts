const START = "/_/inbox/";

/** A path of the app itself, or null for anything else a notification could name. */
export function appPath(value: unknown, origin: string): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const path = value.startsWith(origin) ? value.slice(origin.length) : value;
  if (!path.startsWith(START)) {
    return null;
  }
  // Dots can still lead out of it.
  const url = new URL(path, origin);
  return url.pathname.startsWith(START) ? url.pathname + url.search : null;
}
