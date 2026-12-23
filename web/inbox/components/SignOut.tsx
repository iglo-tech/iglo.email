import { useKumoToastManager } from "@cloudflare/kumo";
import { SignOutIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { ConfirmDialog } from "@/web/inbox/components/ConfirmDialog";
import { api, errorText, hasStatus } from "@/web/inbox/lib/api";
import { dropPush, leavePush } from "@/web/inbox/lib/push";
import { hasUnsavedWork } from "@/web/inbox/state/draft";
import { useUI } from "@/web/inbox/state/ui";

/** Ends this device's notifications before the session, so a signed-out phone shows no mail. */
export function SignOut() {
  const toasts = useKumoToastManager();
  const [isBusy, setBusy] = useState(false);
  const [isAsking, setAsking] = useState(false);
  const [isWarning, setWarning] = useState(false);

  const signOut = async (endPush: () => Promise<void>) => {
    setBusy(true);
    try {
      await endPush();
    } catch (error) {
      // After a 401 the app already says that the session is over.
      setAsking(!hasStatus(error, 401));
      setBusy(false);
      return;
    }
    try {
      await api.signOut();
      useUI.getState().setLeaving();
      location.assign(`/admin/instance/login?next=${encodeURIComponent("/inbox/")}`);
    } catch (error) {
      toasts.add({
        title: "You're still signed in",
        description: errorText(error),
        variant: "error",
      });
    }
    setBusy(false);
  };

  return (
    <>
      <button
        type="button"
        disabled={isBusy}
        className="flex h-9 w-full items-center gap-3 rounded-md px-3 text-sm text-kumo-strong hover:bg-kumo-tint max-md:h-11"
        onClick={() => (hasUnsavedWork() ? setWarning(true) : void signOut(leavePush))}
      >
        <SignOutIcon size={18} aria-hidden />
        {isBusy ? "Signing out…" : "Sign out"}
      </button>
      <ConfirmDialog
        isOpen={isWarning}
        title="Sign out now?"
        confirm="Sign out"
        isDestructive
        onClose={() => setWarning(false)}
        onConfirm={() => signOut(leavePush)}
      >
        A file is still being attached, or some of your text isn't saved yet. If you sign out now,
        you can lose it.
      </ConfirmDialog>
      <ConfirmDialog
        isOpen={isAsking}
        title="Sign out anyway?"
        confirm="Sign out anyway"
        onClose={() => setAsking(false)}
        onConfirm={() => signOut(dropPush)}
      >
        We couldn't reach the server to turn off notifications for this device. If you sign out
        anyway, this browser stops showing them, but the device may stay in your list for a while.
      </ConfirmDialog>
    </>
  );
}
