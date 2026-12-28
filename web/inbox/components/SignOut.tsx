import { useKumoToastManager } from "@cloudflare/kumo";
import { SignOutIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "@/web/inbox/components/ConfirmDialog";
import { api, errorText, hasStatus } from "@/web/inbox/lib/api";
import { INBOX_PATH } from "@/web/inbox/lib/app-path";
import { dropPush, forgetPushDevice, leavePush, pushDevice } from "@/web/inbox/lib/push";
import { keys } from "@/web/inbox/lib/queries";
import { hasUnsavedWork } from "@/web/inbox/state/draft";
import { isFocusLost } from "@/web/inbox/state/focus";
import { useUI } from "@/web/inbox/state/ui";
import { notifySignOut } from "@/web/sign-out";

/** Ends this device's notifications before the session, so a signed-out phone shows no mail. */
export function SignOut() {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const { signOut: state, setSignOut } = useUI();
  const isBusy = state !== "no";
  const button = useRef<HTMLButtonElement>(null);
  const wasBusy = useRef(false);
  const wasAsking = useRef(false);
  const [isAsking, setAsking] = useState(false);
  useEffect(() => {
    // The question still has the focus while it closes, and nothing to give it back to.
    if (wasBusy.current && !isBusy && (wasAsking.current || isFocusLost())) {
      button.current?.focus();
    }
    wasBusy.current = isBusy;
    wasAsking.current = isAsking;
  }, [isBusy, isAsking]);
  const [isWarning, setWarning] = useState(false);

  const staySignedIn = () => {
    setSignOut("no");
    // Notifications may have ended here already.
    void client.invalidateQueries({ queryKey: keys.thisDevice });
    void client.invalidateQueries({ queryKey: keys.devices });
  };
  const signOut = async (endPush: () => Promise<void>) => {
    setSignOut("pending");
    try {
      await endPush();
    } catch (error) {
      // After a 401 the app already says that the session is over.
      if (hasStatus(error, 401)) {
        setSignOut("no");
      } else {
        setAsking(true);
      }
      return;
    }
    try {
      await api.signOut(pushDevice());
      forgetPushDevice();
      setSignOut("done");
      notifySignOut();
      location.replace(`/_/admin/instance/login?next=${encodeURIComponent(INBOX_PATH)}`);
    } catch (error) {
      toasts.add({
        title: "You're still signed in",
        description: errorText(error),
        variant: "error",
      });
      staySignedIn();
    }
  };

  return (
    <>
      <button
        ref={button}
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
        isFinal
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
        isFinal
        onClose={() => {
          setAsking(false);
          // Not after the session ended: the page is on its way out then.
          if (useUI.getState().signOut === "pending") {
            staySignedIn();
          }
        }}
        onConfirm={() => signOut(dropPush)}
      >
        We couldn't confirm that notifications are off on this device.
      </ConfirmDialog>
    </>
  );
}
