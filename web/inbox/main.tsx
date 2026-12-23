import { Toasty, TooltipProvider } from "@cloudflare/kumo";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { must } from "@/invariant";
import "@/web/inbox/app.css";
import { ErrorBoundary } from "@/web/inbox/components/ErrorBoundary";
import { Shell } from "@/web/inbox/components/Shell";
import { ApiError, onSignedOut } from "@/web/inbox/lib/api";
import { dropPush } from "@/web/inbox/lib/push";
import { useUI } from "@/web/inbox/state/ui";

const client = new QueryClient({
  defaultOptions: {
    queries: {
      // A refusal stays a refusal; only a lost connection or a busy server is worth another try.
      retry: (count, error) =>
        count < 2 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
      // Asked even when the browser says it's offline, which it can be wrong about.
      networkMode: "always",
      gcTime: 30 * 60_000,
    },
  },
});

onSignedOut(() => {
  useUI.getState().setSignedOut(true);
  void dropPush();
});

createRoot(must(document.querySelector("#root"), "root element")).render(
  <QueryClientProvider client={client}>
    <BrowserRouter basename="/inbox">
      <TooltipProvider>
        <Toasty>
          <ErrorBoundary>
            <Shell />
          </ErrorBoundary>
        </Toasty>
      </TooltipProvider>
    </BrowserRouter>
  </QueryClientProvider>,
);
