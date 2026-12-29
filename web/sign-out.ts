function openChannel(): BroadcastChannel | null {
  try {
    return new BroadcastChannel("iglo-sign-out");
  } catch {
    // The browser may deny channels along with storage. Returning to the tab checks too.
    return null;
  }
}

// A channel doesn't receive its own messages.
const news = openChannel();

/** Tell other windows to ask the server again. No credentials travel between tabs. */
export function notifySignOut(): void {
  news?.postMessage("sign-out");
}

export function watchSignOut(check: () => void): () => void {
  news?.addEventListener("message", check);
  return () => news?.removeEventListener("message", check);
}
