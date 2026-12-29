import { Button, Dialog } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { api } from "@/web/inbox/lib/api";
import { INBOX_PATH } from "@/web/inbox/lib/app-path";
import { dropPush } from "@/web/inbox/lib/push";
import { keys } from "@/web/inbox/lib/queries";
import { hasUnsavedWork } from "@/web/inbox/state/draft";
import { useUI } from "@/web/inbox/state/ui";
import { watchSignOut } from "@/web/sign-out";

/** The private application has been unmounted. Keep this window if a draft needs it. */
function SignedOut() {
  const client = useQueryClient();
  const [recovery, setRecovery] = useState<"checking" | "draft" | "retry">("checking");
  const [attempt, setAttempt] = useState<"idle" | "pending" | "failed">("idle");
  useEffect(() => {
    document.title = "Inbox";
    client.clear();
    const check = async () => {
      // An API refusal alone mustn't start a reload loop if the page still opens.
      const login = await fetch(INBOX_PATH, {
        method: "HEAD",
        cache: "no-store",
        redirect: "manual",
      }).then(
        (response) => response.type === "opaqueredirect",
        () => false,
      );
      if (login) {
        await dropPush();
      }
      if (hasUnsavedWork()) {
        setRecovery("draft");
      } else if (login) {
        location.reload();
      } else {
        setRecovery("retry");
      }
    };
    void check();
  }, [client]);

  if (recovery === "checking") {
    return null;
  }
  const draft = recovery === "draft";
  const next = encodeURIComponent(location.pathname + location.search + location.hash);
  const resume = async () => {
    setAttempt("pending");
    try {
      const summary = await api.summary();
      if (!Array.isArray(summary?.projects)) {
        setAttempt("failed");
        return;
      }
      client.setQueryData(keys.summary, summary);
      useUI.getState().setSignedOut(false);
    } catch {
      setAttempt("failed");
    }
  };
  return (
    <Dialog.Root open role="alertdialog">
      <Dialog size="sm" className="p-6">
        <Dialog.Title className="mb-2 text-base font-semibold">
          {draft ? "You've been signed out" : "Check your sign-in"}
        </Dialog.Title>
        <Dialog.Description className="mb-6 text-sm text-kumo-subtle">
          {draft
            ? "What you were writing is only in this window. Sign in in another one, then come back here."
            : "The server couldn't confirm your session. Try again or sign in to continue."}
        </Dialog.Description>
        <a
          href={`/_/admin/instance/login?next=${next}`}
          target={draft ? "_blank" : undefined}
          rel="noreferrer"
          className="flex h-11 items-center justify-center rounded-md bg-kumo-brand text-sm font-medium text-white no-underline"
        >
          Sign in
        </a>
        <Button
          className="mt-3 h-11 w-full justify-center"
          disabled={attempt === "pending"}
          onClick={() => void resume()}
        >
          {draft ? "I've signed in" : "Try again"}
        </Button>
        {attempt === "failed" && (
          <p role="alert">Couldn't confirm your session. Please try again.</p>
        )}
      </Dialog>
    </Dialog.Root>
  );
}

export function Session({ children }: { readonly children: ReactNode }) {
  const client = useQueryClient();
  const isSignedOut = useUI((state) => state.isSignedOut);
  useEffect(() => {
    if (isSignedOut) {
      return undefined;
    }
    const check = () => void client.invalidateQueries({ queryKey: keys.summary });
    const stop = watchSignOut(check);
    window.addEventListener("popstate", check);
    return () => {
      stop();
      window.removeEventListener("popstate", check);
    };
  }, [client, isSignedOut]);
  useEffect(() => {
    const ask = (event: BeforeUnloadEvent) => {
      if (hasUnsavedWork() && useUI.getState().signOut !== "done") {
        event.preventDefault();
      }
    };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, []);
  return isSignedOut ? <SignedOut /> : children;
}
