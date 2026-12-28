// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox app/routes/mailbox.tsx and app/components/MailboxSplitView.tsx at
// 48039bb. Modified for iglo.email.

import { Button, cn, Dialog } from "@cloudflare/kumo";
import { PencilSimpleIcon, WifiSlashIcon, XIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { Suspense, useEffect, useEffectEvent, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { ErrorBoundary } from "@/web/inbox/components/ErrorBoundary";
import { part } from "@/web/inbox/lib/part";
import { appPath } from "@/web/inbox/lib/app-path";
import { AppTabs } from "@/web/inbox/components/AppTabs";
import { Header } from "@/web/inbox/components/Header";
import { HelpDialog } from "@/web/inbox/components/HelpDialog";
import { IconButton } from "@/web/inbox/components/IconButton";
import { Sidebar } from "@/web/inbox/components/Sidebar";
import { ThreadList } from "@/web/inbox/components/ThreadList";
import { Composer, ComposerLoading, ThreadPanel } from "@/web/inbox/components/ThreadPanel";
import { settingsPath, usePlace } from "@/web/inbox/lib/navigation";
import { invalidateProject, keys, useFreshness, useSummary } from "@/web/inbox/lib/queries";
import { registerWorker, showBadge, syncPush } from "@/web/inbox/lib/push";
import { hasNewRelease } from "@/web/inbox/lib/release";
import { useCompose } from "@/web/inbox/state/compose";
import { hasUnsavedWork, saveLeftovers } from "@/web/inbox/state/draft";
import { useEnableNotifications } from "@/web/inbox/state/notifications";
import { focusShown, isFocusLost } from "@/web/inbox/state/focus";
import { focusRow, useShortcuts } from "@/web/inbox/state/shortcuts";
import { useIsStorageWorking } from "@/web/inbox/state/storage";
import { useUI } from "@/web/inbox/state/ui";
import { useIsOnline, useIsPhone, useKeyboardAwareViewport } from "@/web/inbox/state/viewport";

const Settings = part(async () => (await import("@/web/inbox/routes/Settings")).Settings);

/** Loads the editor while nothing else happens, so Compose opens at once. */
function usePreloadedComposer(): void {
  useEffect(() => {
    const timer = setTimeout(() => {
      // A failure shows when a message is really opened.
      import("@/web/inbox/components/Composer").catch(() => undefined);
    }, 1500);
    return () => clearTimeout(timer);
  }, []);
}

function useWorker(): void {
  const client = useQueryClient();
  const navigate = useNavigate();
  const onMessage = useEffectEvent((data: unknown) => {
    if (typeof data !== "object" || data === null || !("type" in data)) {
      return;
    }
    if (data.type === "refresh") {
      void client.invalidateQueries({ queryKey: keys.summary });
    } else if (data.type === "open" && "url" in data) {
      const path = appPath(data.url, location.origin);
      if (path) {
        void navigate(path.slice("/_/inbox".length));
      }
    }
  });
  useEffect(() => {
    if (!("serviceWorker" in navigator)) {
      return undefined;
    }
    void registerWorker()
      .then(() => syncPush())
      .then(({ record, hasEnded }) => {
        client.setQueryData(keys.thisDevice, record);
        if (hasEnded) {
          useUI.getState().setPushEnded(true);
        }
      })
      // The app works without its worker; Settings says what is wrong when notifications are wanted.
      .catch(() => undefined);
    const listen = (event: MessageEvent) => {
      onMessage(event.data);
      // The worker waits for this, or it loads the page again.
      event.ports[0]?.postMessage("ok");
    };
    navigator.serviceWorker.addEventListener("message", listen);
    return () => navigator.serviceWorker.removeEventListener("message", listen);
  }, [client]);
}

/** A look at the version whenever someone comes back to the app. */
function useReleaseCheck(): void {
  useEffect(() => {
    const look = async () => {
      if (document.visibilityState === "visible" && (await hasNewRelease())) {
        useUI.getState().setNewRelease();
      }
    };
    const listen = () => void look();
    document.addEventListener("visibilitychange", listen);
    return () => document.removeEventListener("visibilitychange", listen);
  }, []);
}

/** Offers the reload and never does it by itself: someone may be writing. */
function ReleaseBanner() {
  const hasRelease = useUI((state) => state.hasNewRelease);
  return hasRelease ? (
    <p
      role="status"
      className="safe-top flex shrink-0 items-center justify-center gap-3 bg-kumo-tint px-4 pb-1 [--edge:0.25rem] text-sm text-kumo-default"
    >
      A new version is ready.
      <Button size="sm" className="max-md:h-11" onClick={() => location.reload()}>
        Reload
      </Button>
    </p>
  ) : null;
}

function PushEndedNotice() {
  const { hasPushEnded, setPushEnded } = useUI();
  const { enable, isBusy } = useEnableNotifications();
  const navigate = useNavigate();
  const turnOn = async () => {
    if (!(await enable())) {
      // Blocked or not possible here: Settings explains what to do.
      void navigate(settingsPath("notifications"));
    }
  };
  return hasPushEnded ? (
    <div
      role="status"
      className="flex shrink-0 items-center gap-1 border-b border-kumo-line px-4 py-1 text-sm text-kumo-subtle"
    >
      <span className="min-w-0 flex-1">Notifications are off on this device</span>
      <Button size="sm" className="max-md:h-11" loading={isBusy} onClick={() => void turnOn()}>
        Turn on
      </Button>
      <IconButton label="Dismiss" icon={XIcon} onClick={() => setPushEnded(false)} />
    </div>
  ) : null;
}

/** Sends drafts that only this device has, at the start and when the connection is back. */
function useLeftovers(): void {
  const client = useQueryClient();
  const { compose } = usePlace();
  const save = useEffectEvent(async () => {
    await saveLeftovers(compose);
    await client.invalidateQueries({ queryKey: ["threads"] });
  });
  useEffect(() => {
    const run = () => void save();
    run();
    window.addEventListener("online", run);
    return () => window.removeEventListener("online", run);
  }, []);
}

/** Asks before the window closes with something that is nowhere else, also after its composer closed. */
function useUnloadWarning(): void {
  useEffect(() => {
    const ask = (event: BeforeUnloadEvent) => {
      if (hasUnsavedWork() && useUI.getState().signOut !== "done") {
        event.preventDefault();
      }
    };
    // The browser can bring this page back as it was left.
    const comeBack = (event: PageTransitionEvent) => {
      if (event.persisted) {
        useUI.getState().setSignOut("no");
      }
    };
    window.addEventListener("beforeunload", ask);
    window.addEventListener("pageshow", comeBack);
    return () => {
      window.removeEventListener("beforeunload", ask);
      window.removeEventListener("pageshow", comeBack);
    };
  }, []);
}

function StorageNotice() {
  const isWorking = useIsStorageWorking();
  const [isDismissed, setDismissed] = useState(false);
  return isWorking || isDismissed ? null : (
    <p
      role="status"
      className="safe-top [p+&]:[--safe-top:0px] flex shrink-0 items-center gap-1 bg-kumo-warning-tint px-4 pb-1 [--edge:0.25rem] text-sm text-kumo-default"
    >
      <span className="min-w-0 flex-1">
        This browser can't keep unsaved text. Stay online and don't close the window before it says
        Saved.
      </span>
      <IconButton label="Dismiss" icon={XIcon} onClick={() => setDismissed(true)} />
    </p>
  );
}

function Banners() {
  const isStoring = useIsStorageWorking();
  const isOnline = useIsOnline();
  const { isError, data } = useSummary();
  const isSignedOut = useUI((state) => state.isSignedOut);
  if (isOnline && (isSignedOut || !(isError && data))) {
    return null;
  }
  return (
    <p
      role="status"
      className="safe-top [p+&]:[--safe-top:0px] flex shrink-0 items-center justify-center gap-2 bg-kumo-warning-tint px-4 pb-1.5 [--edge:0.375rem] text-center text-sm text-kumo-default"
    >
      <WifiSlashIcon size={16} className="shrink-0" aria-hidden />
      {isOnline
        ? "Can't reach the server. Trying again…"
        : isStoring
          ? "You're offline. What you write is kept on this device."
          : "You're offline. Keep this window open: what you write isn't saved."}
    </p>
  );
}

function SignedOutDialog() {
  const { isSignedOut, setSignedOut } = useUI();
  const isStoring = useIsStorageWorking();
  const { pathname, search } = useLocation();
  const next = encodeURIComponent(`/_/inbox${pathname}${search}`);
  return (
    <Dialog.Root open={isSignedOut} role="alertdialog">
      <Dialog size="sm" className="p-6">
        <Dialog.Title className="mb-2 text-base font-semibold">You've been signed out</Dialog.Title>
        <Dialog.Description className="mb-6 text-sm text-kumo-subtle">
          {isStoring
            ? "Sign in again to carry on. What you were writing is kept on this device."
            : "What you were writing is only in this window. Sign in in another one, then come back here."}
        </Dialog.Description>
        <a
          href={`/_/admin/instance/login?next=${next}`}
          target={isStoring ? undefined : "_blank"}
          rel="noreferrer"
          className="flex h-11 items-center justify-center rounded-md bg-kumo-brand text-sm font-medium text-white no-underline"
        >
          Sign in
        </a>
        {!isStoring && (
          <Button className="mt-3 h-11 w-full justify-center" onClick={() => setSignedOut(false)}>
            I've signed in
          </Button>
        )}
      </Dialog>
    </Dialog.Root>
  );
}

/** The menu, which slides in on a phone. */
function SidebarSlot() {
  const { isSidebarOpen, setSidebar } = useUI();
  const isPhone = useIsPhone();
  const slot = useRef<HTMLElement>(null);
  const isShown = isSidebarOpen && isPhone;
  useEffect(() => {
    if (!isShown) {
      return undefined;
    }
    const before = document.querySelector<HTMLElement>(":focus");
    slot.current?.querySelector("a")?.focus();
    return () => {
      before?.focus();
    };
  }, [isShown]);
  return (
    <>
      {isShown && (
        <button
          type="button"
          aria-label="Close the menu"
          className="fixed inset-0 z-40 bg-black/40"
          onClick={() => setSidebar(false)}
        />
      )}
      <aside
        ref={slot}
        aria-label="Menu"
        inert={isPhone && !isShown}
        className={cn(
          "w-60 shrink-0 max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-50 max-md:w-72 max-md:transition-transform",
          !isShown && "max-md:-translate-x-full",
        )}
        onKeyDown={(event) => {
          if (event.key === "Escape" && isShown) {
            event.stopPropagation();
            setSidebar(false);
          }
        }}
      >
        <Sidebar />
      </aside>
    </>
  );
}

function MailScreen() {
  const place = usePlace();
  const isPhone = useIsPhone();
  const { startNew } = useCompose();
  const { thread, compose, list } = place;
  const isComposing = compose !== null && (isPhone || !place.isAnswer);
  const isPanelOpen = thread !== null || isComposing;

  const before = useRef(thread);
  useEffect(() => {
    const left = before.current;
    before.current = thread;
    if (left && !thread) {
      focusRow(`${left.slug}/${left.uuid}`);
    }
  }, [thread]);

  const isWriting = compose !== null;
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!isWriting) {
      return undefined;
    }
    opener.current = isFocusLost() ? null : document.querySelector<HTMLElement>(":focus");
    return () => {
      const from = opener.current;
      opener.current = null;
      // After the page without the composer is there, which the effect of a new conversation follows.
      queueMicrotask(() => {
        if (!isFocusLost()) {
          return;
        }
        if (from?.isConnected) {
          from.focus({ preventScroll: true });
        }
        if (isFocusLost() && !focusShown("[data-answers]")) {
          focusShown("[data-list-title]");
        }
      });
    };
  }, [isWriting]);

  let panel: ReactNode = null;
  if (thread) {
    panel = <ThreadPanel thread={thread} />;
  }
  return (
    <div className="relative flex min-h-0 flex-1">
      {/* On a phone the list stays under the panel, so going back finds it where it was. */}
      <div
        inert={isPanelOpen && isPhone}
        className={cn(
          "flex min-w-0 flex-1 flex-col",
          isPanelOpen && "md:w-96 md:flex-none md:border-r md:border-kumo-line xl:w-[26rem]",
        )}
      >
        <div className="md:hidden">
          <Header />
        </div>
        <PushEndedNotice />
        <div className="min-h-0 flex-1">
          <ThreadList list={list} isNarrow={isPanelOpen} />
        </div>
        {!isPanelOpen && (
          <Button
            variant="primary"
            icon={<PencilSimpleIcon size={20} aria-hidden />}
            className="absolute right-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-20 h-14 rounded-2xl px-5 text-base shadow-lg md:hidden"
            onClick={() => startNew()}
          >
            Compose
          </Button>
        )}
      </div>
      {isPanelOpen && (
        <div className="min-w-0 bg-kumo-base max-md:absolute max-md:inset-0 max-md:z-30 md:flex-1">
          {/* The conversation stays below a composer, so closing that finds it as it was. */}
          <div className="h-full" hidden={isComposing}>
            {panel}
          </div>
          {isComposing && compose && (
            <ErrorBoundary key={compose.uuid}>
              <Suspense fallback={<ComposerLoading />}>
                <Composer draft={compose} isInline={false} />
              </Suspense>
            </ErrorBoundary>
          )}
        </div>
      )}
    </div>
  );
}

export function Shell() {
  const client = useQueryClient();
  const { pathname } = useLocation();
  const summary = useSummary();
  useFreshness(summary.data, summary.dataUpdatedAt);
  useKeyboardAwareViewport();
  useShortcuts();
  usePreloadedComposer();
  useWorker();
  useReleaseCheck();
  useLeftovers();
  useUnloadWarning();
  const isSettings = pathname.startsWith("/_/");
  const { compose } = usePlace();
  const showMobileTabs = isSettings || compose === null;
  const isSigningOut = useUI((state) => state.signOut !== "no");

  const unread = summary.data?.unread;
  useEffect(() => {
    if (unread !== undefined) {
      document.title = unread > 0 ? `(${unread.toLocaleString()}) Inbox` : "Inbox";
      showBadge(unread);
    }
  }, [unread]);

  useEffect(() => {
    const refresh = () => {
      for (const project of client.getQueryData<{ projects: Array<{ slug: string }> }>(keys.summary)
        ?.projects ?? []) {
        void invalidateProject(client, project.slug);
      }
    };
    window.addEventListener("online", refresh);
    return () => window.removeEventListener("online", refresh);
  }, [client]);

  return (
    <div
      inert={isSigningOut}
      className={cn(
        "app-viewport flex flex-col bg-kumo-base text-kumo-default",
        showMobileTabs && "max-md:[&>p]:[--safe-top:0px]",
        isSigningOut && "opacity-60",
      )}
    >
      {showMobileTabs && (
        <header className="safe-top safe-x flex shrink-0 justify-center md:hidden border-b border-kumo-line pb-2 [--edge:0.5rem]">
          <AppTabs />
        </header>
      )}
      <ReleaseBanner />
      <Banners />
      <StorageNotice />
      <div
        className={cn(
          "flex min-h-0 flex-1 [p+&]:[--safe-top:0px]",
          showMobileTabs && "max-md:[--safe-top:0px]",
        )}
      >
        <SidebarSlot />
        <main className="flex min-w-0 flex-1 flex-col">
          {isSettings ? (
            <ErrorBoundary key="settings">
              <Suspense fallback={<ComposerLoading />}>
                <Settings />
              </Suspense>
            </ErrorBoundary>
          ) : (
            <>
              <div className="max-md:hidden">
                <Header />
              </div>
              <MailScreen />
            </>
          )}
        </main>
      </div>
      <HelpDialog />
      <SignedOutDialog />
    </div>
  );
}
