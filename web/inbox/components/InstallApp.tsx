import { Button, Dialog } from "@cloudflare/kumo";
import { DownloadSimpleIcon } from "@phosphor-icons/react";
import { useEffect } from "react";
import { HomeScreenSteps } from "@/web/inbox/components/HomeScreenSteps";
import { useInstall, useInstallWay } from "@/web/inbox/state/install";
import { useUI } from "@/web/inbox/state/ui";

const QUIET_MS = 1500;
const ACTIVITY = [
  "pointerdown",
  "touchmove",
  "touchend",
  "scroll",
  "keydown",
  "focusin",
  "focusout",
];
/** What the popup must not cover: a field in use, and anything open or still to be undone. */
const BUSY =
  "input:focus, textarea:focus, select:focus, [contenteditable]:focus, [role=dialog], [role=alertdialog], [role=menu], [role=listbox]";

/**
 * Opens the popup on a phone or tablet, once nothing has been touched there for a moment, and takes
 * it away when something else needs the screen.
 */
function useInstallOffer(isAtRest: boolean): void {
  const way = useInstallWay();
  const isDeclined = useInstall((state) => state.isDeclined);
  const isTaken = useUI(
    (state) =>
      state.isSidebarOpen || state.hasPushEnded || state.ticked.size > 0 || state.signOut !== "no",
  );
  const isWanted = way !== null && !isDeclined && isAtRest && !isTaken;
  useEffect(() => {
    if (!isWanted || !window.matchMedia("(pointer: coarse)").matches) {
      return undefined;
    }
    const open = () => {
      if (!document.querySelector(BUSY)) {
        useInstall.getState().openPopup();
      }
    };
    let timer = setTimeout(open, QUIET_MS);
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(open, QUIET_MS);
    };
    for (const name of ACTIVITY) {
      document.addEventListener(name, wait, true);
    }
    return () => {
      clearTimeout(timer);
      for (const name of ACTIVITY) {
        document.removeEventListener(name, wait, true);
      }
      useInstall.getState().closePopup();
    };
  }, [isWanted]);
}

/** `isAtRest`: only the list is on the screen, so nobody is writing or reading. */
export function InstallPopup({ isAtRest }: { readonly isAtRest: boolean }) {
  useInstallOffer(isAtRest);
  const way = useInstallWay();
  const { isPopupOpen, decline, install } = useInstall();
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href;
  return (
    <Dialog.Root
      open={isPopupOpen && way !== null}
      // A tap meant for the list, just as the popup opens, is no answer.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open) {
          decline();
        }
      }}
    >
      <Dialog size="sm" className="p-6">
        <div className="mb-4 flex items-center gap-4">
          <img src={icon} alt="" className="size-14 shrink-0" />
          <div className="min-w-0">
            <Dialog.Title className="text-base font-semibold">Install iglo.email</Dialog.Title>
            <Dialog.Description className="text-sm text-kumo-subtle">
              Open your mail from the home screen, like any other app.
            </Dialog.Description>
          </div>
        </div>
        {way === "steps" && <HomeScreenSteps />}
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" className="max-md:h-11" onClick={decline}>
            Not now
          </Button>
          {way === "prompt" && (
            <Button variant="primary" className="max-md:h-11" onClick={() => void install()}>
              Install
            </Button>
          )}
        </div>
      </Dialog>
    </Dialog.Root>
  );
}

/** Stays in Settings after "Not now". */
export function InstallButton() {
  const way = useInstallWay();
  const { install, openPopup } = useInstall();
  return way ? (
    <Button
      size="sm"
      icon={<DownloadSimpleIcon size={16} aria-hidden />}
      className="ml-auto max-md:mr-2 max-md:h-11"
      onClick={() => (way === "prompt" ? void install() : openPopup())}
    >
      Install app
    </Button>
  ) : null;
}
