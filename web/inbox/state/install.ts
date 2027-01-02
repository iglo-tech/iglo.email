// Installing the app on this device (docs/design/16-inbox.md, section 8).
import { create } from "zustand";
import { canAddToHomeScreen, isInstalled } from "@/web/inbox/lib/push";
import { recall, remember } from "@/web/inbox/lib/storage";

/** Chromium's, and not in TypeScript's DOM types. Each event can ask once. */
interface InstallPromptEvent extends Event {
  prompt: () => Promise<{ readonly outcome: "accepted" | "dismissed" }>;
}

const isInstallPrompt = (event: Event): event is InstallPromptEvent => "prompt" in event;

const DECLINED = "iglo-inbox-install-declined";

interface InstallState {
  /** The browser's offer to install, or null while it makes none. */
  readonly offer: InstallPromptEvent | null;
  /** The window is the installed app, or has just become it. */
  readonly isInstalled: boolean;
  /** "Not now" on this device: the popup doesn't open by itself any more. */
  readonly isDeclined: boolean;
  readonly isPopupOpen: boolean;
  openPopup: () => void;
  closePopup: () => void;
  decline: () => void;
  /** Opens the browser's own dialog, so it must start from a click. */
  install: () => Promise<void>;
}

export const useInstall = create<InstallState>((set, get) => ({
  offer: null,
  isInstalled: isInstalled(),
  isDeclined: recall(DECLINED) !== null,
  isPopupOpen: false,
  openPopup: () => set({ isPopupOpen: true }),
  closePopup: () => set({ isPopupOpen: false }),
  decline: () => {
    remember(DECLINED, "1");
    set({ isPopupOpen: false, isDeclined: true });
  },
  install: async () => {
    const { offer, decline } = get();
    set({ offer: null, isPopupOpen: false });
    const answer = await offer?.prompt();
    if (answer?.outcome === "dismissed") {
      decline();
    }
  },
}));

/** How this browser installs the app, or null where it can't or already has. */
export const useInstallWay = (): "prompt" | "steps" | null =>
  useInstall(({ offer, isInstalled }) => {
    if (isInstalled) {
      return null;
    }
    return offer ? "prompt" : canAddToHomeScreen() ? "steps" : null;
  });

/** Call it before the page has loaded: the browser makes its offer once, soon after that. */
export function watchInstall(): void {
  window.addEventListener("beforeinstallprompt", (event) => {
    if (isInstallPrompt(event)) {
      // The popup and the button in Settings take the place of the browser's own banner.
      event.preventDefault();
      useInstall.setState({ offer: event });
    }
  });
  window.addEventListener("appinstalled", () =>
    useInstall.setState({ offer: null, isInstalled: true, isPopupOpen: false }),
  );
}
