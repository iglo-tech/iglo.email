import { useEffect, useSyncExternalStore } from "react";

/** Follows the on-screen keyboard: iOS lays it over the page instead of making the page smaller. */
export function useKeyboardAwareViewport(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) {
      return undefined;
    }
    const update = () => {
      // Pinch zoom also shrinks the visual viewport; the layout must not follow that.
      const isZoomed = viewport.scale > 1.01;
      const { style } = document.documentElement;
      style.setProperty("--viewport-height", isZoomed ? "100dvh" : `${viewport.height}px`);
      style.setProperty("--viewport-top", isZoomed ? "0px" : `${viewport.offsetTop}px`);
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);
}

function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", listener);
      return () => list.removeEventListener("change", listener);
    },
    () => window.matchMedia(query).matches,
  );
}

/** One full-screen step at a time: list, thread, composer. Tailwind's `md` starts at 768 px. */
export const useIsPhone = (): boolean => useMedia("(max-width: 767.98px)");

export function useIsOnline(): boolean {
  return useSyncExternalStore(
    (listener) => {
      window.addEventListener("online", listener);
      window.addEventListener("offline", listener);
      return () => {
        window.removeEventListener("online", listener);
        window.removeEventListener("offline", listener);
      };
    },
    () => navigator.onLine,
  );
}
