import { TooltipProvider } from "@cloudflare/kumo";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { must } from "@/invariant";
import "@/web/restore";
import "@/web/inbox/app.css";
import { ErrorBoundary } from "@/web/inbox/components/ErrorBoundary";
import { Session } from "@/web/inbox/components/Session";
import { Shell } from "@/web/inbox/components/Shell";
import { isWorthRepeating, onSignedOut } from "@/web/inbox/lib/api";
import { INBOX_PATH } from "@/web/inbox/lib/app-path";
import { watchInstall } from "@/web/inbox/state/install";
import { useUI } from "@/web/inbox/state/ui";

watchInstall();

const client = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (count, error) => count < 2 && isWorthRepeating(error),
      // Asked even when the browser says it's offline, which it can be wrong about.
      networkMode: "always",
      gcTime: 30 * 60_000,
    },
  },
});

onSignedOut(() => {
  const ui = useUI.getState();
  if (!ui.isSignedOut && ui.signOut !== "done") {
    ui.setSignedOut(true);
  }
});

createRoot(must(document.querySelector("#root"), "root element")).render(
  <QueryClientProvider client={client}>
    <BrowserRouter basename={INBOX_PATH}>
      <TooltipProvider>
        <Session>
          <ErrorBoundary>
            <Shell />
          </ErrorBoundary>
        </Session>
      </TooltipProvider>
    </BrowserRouter>
  </QueryClientProvider>,
);
