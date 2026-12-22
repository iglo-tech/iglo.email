import { Button } from "@cloudflare/kumo";
import { Component } from "react";
import type { ReactNode } from "react";

interface Props {
  readonly children: ReactNode;
}

/**
 * Stands in for a part of the app that broke. The usual reason is a release: an app left open asks
 * for files only the old one had. What was being written is kept, since closing a composer keeps it.
 */
export class ErrorBoundary extends Component<Props, { readonly hasFailed: boolean }> {
  override state = { hasFailed: false };

  static getDerivedStateFromError() {
    return { hasFailed: true };
  }

  override render(): ReactNode {
    if (!this.state.hasFailed) {
      return this.props.children;
    }
    return (
      <div
        role="alert"
        className="grid h-full min-h-60 place-content-center justify-items-center gap-2 bg-kumo-base p-6 text-center text-kumo-default"
      >
        <p className="font-semibold">
          {navigator.onLine ? "A new version is ready" : "You're offline"}
        </p>
        <p className="mb-2 max-w-xs text-sm text-kumo-subtle">
          {navigator.onLine
            ? "Reload to carry on. What you were writing is kept."
            : "This part needs a connection. Reload when you're connected again. What you were writing is kept."}
        </p>
        <Button variant="primary" className="max-md:h-11" onClick={() => location.reload()}>
          Reload
        </Button>
      </div>
    );
  }
}
