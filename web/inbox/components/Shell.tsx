// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox app/routes/mailbox.tsx and app/components/MailboxSplitView.tsx at
// 48039bb. Modified for iglo.email.

import { Button, cn, Dialog } from "@cloudflare/kumo";
import { PencilSimpleIcon, WifiSlashIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useEffectEvent, useRef } from "react";
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { Header } from "@/web/inbox/components/Header";
import { HelpDialog } from "@/web/inbox/components/HelpDialog";
import { Sidebar } from "@/web/inbox/components/Sidebar";
import { ThreadList } from "@/web/inbox/components/ThreadList";
import { Composer, ComposerLoading, ThreadPanel } from "@/web/inbox/components/ThreadPanel";
import { usePlace } from "@/web/inbox/lib/navigation";
import { invalidateProject, keys, useFreshness, useSummary } from "@/web/inbox/lib/queries";
import { registerWorker, showBadge, syncPush } from "@/web/inbox/lib/push";
import { useCompose } from "@/web/inbox/state/compose";
import { saveLeftovers } from "@/web/inbox/state/draft";
import { focusRow, useShortcuts } from "@/web/inbox/state/shortcuts";
import { useUI } from "@/web/inbox/state/ui";
import { useIsOnline, useIsPhone, useKeyboardAwareViewport } from "@/web/inbox/state/viewport";

const Settings = lazy(async () => ({
  default: (await import("@/web/inbox/routes/Settings")).Settings,
}));

/** Loads the editor while nothing else happens, so Compose opens at once. */
function usePreloadedComposer(): void {
  useEffect(() => {
    const timer = setTimeout(() => void import("@/web/inbox/components/Composer"), 1500);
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
    } else if (data.type === "open" && "url" in data && typeof data.url === "string") {
      const url = URL.parse(data.url, location.origin);
      if (url?.origin === location.origin && url.pathname.startsWith("/inbox/")) {
        void navigate(url.pathname.slice("/inbox".length) + url.search);
      }
    }
  });
  useEffect(() => {
    if (!("serviceWorker" in navigator)) {
      return undefined;
    }
    void registerWorker()
      .then(() => syncPush())
      .then((record) => client.setQueryData(["push-this-device"], record))
      // The app works without its worker; Settings says what is wrong when notifications are wanted.
      .catch(() => undefined);
    const listen = (event: MessageEvent) => onMessage(event.data);
    navigator.serviceWorker.addEventListener("message", listen);
    return () => navigator.serviceWorker.removeEventListener("message", listen);
  }, [client]);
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

function Banners() {
  const isOnline = useIsOnline();
  const { isError, data } = useSummary();
  const isSignedOut = useUI((state) => state.isSignedOut);
  if (isOnline && (isSignedOut || !(isError && data))) {
    return null;
  }
  return (
    <p
      role="status"
      className="safe-top flex shrink-0 items-center justify-center gap-2 bg-kumo-warning-tint px-4 pb-1.5 [--edge:0.375rem] text-center text-sm text-kumo-default"
    >
      <WifiSlashIcon size={16} className="shrink-0" aria-hidden />
      {isOnline
        ? "Can't reach the server. Trying again…"
        : "You're offline. What you write is kept on this device."}
    </p>
  );
}

function SignedOutDialog() {
  const isSignedOut = useUI((state) => state.isSignedOut);
  const { pathname, search } = useLocation();
  const next = encodeURIComponent(`/inbox${pathname}${search}`);
  return (
    <Dialog.Root open={isSignedOut} role="alertdialog">
      <Dialog size="sm" className="p-6">
        <Dialog.Title className="mb-2 text-base font-semibold">You've been signed out</Dialog.Title>
        <Dialog.Description className="mb-6 text-sm text-kumo-subtle">
          Sign in again to carry on. What you were writing is kept on this device.
        </Dialog.Description>
        <a
          href={`/admin/instance/login?next=${next}`}
          className="flex h-11 items-center justify-center rounded-md bg-kumo-brand text-sm font-medium text-white no-underline"
        >
          Sign in
        </a>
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
          "w-64 shrink-0 max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-50 max-md:w-72 max-md:transition-transform",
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
            <Suspense fallback={<ComposerLoading />}>
              <Composer draft={compose} isInline={false} />
            </Suspense>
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
  useFreshness(summary.data);
  useKeyboardAwareViewport();
  useShortcuts();
  usePreloadedComposer();
  useWorker();
  useLeftovers();
  const isSettings = pathname.startsWith("/_/");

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
    <div className="app-viewport flex flex-col bg-kumo-base text-kumo-default">
      <Banners />
      <div className="flex min-h-0 flex-1 [p+&]:[--safe-top:0px]">
        <SidebarSlot />
        <main className="flex min-w-0 flex-1 flex-col">
          {isSettings ? (
            <Suspense fallback={<ComposerLoading />}>
              <Settings />
            </Suspense>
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
