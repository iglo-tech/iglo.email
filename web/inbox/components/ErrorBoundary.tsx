import { Button } from "@cloudflare/kumo";
import { Component } from "react";
import type { ReactNode } from "react";
import { isMissingPart } from "@/web/inbox/lib/part";

interface Props {
  readonly children: ReactNode;
}

const texts = {
  offline: {
    title: "You're offline",
    text: "This part needs a connection. Reload when you're connected again.",
  },
  release: { title: "A new version is ready", text: "Reload to carry on." },
  broken: { title: "Something went wrong", text: "Reload to carry on." },
};

interface State {
  readonly failure: keyof typeof texts | null;
}

/**
 * Stands in for a part of the app that broke or didn't load. After a release an app left open asks
 * for files only the old one had. What was being written is kept, since closing a composer keeps it.
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { failure: null };

  static getDerivedStateFromError(error: unknown): State {
    return { failure: !isMissingPart(error) ? "broken" : navigator.onLine ? "release" : "offline" };
  }

  override render(): ReactNode {
    const { failure } = this.state;
    if (!failure) {
      return this.props.children;
    }
    const { title, text } = texts[failure];
    return (
      <div
        role="alert"
        className="grid h-full min-h-60 place-content-center justify-items-center gap-2 bg-kumo-base p-6 text-center text-kumo-default"
      >
        <p className="font-semibold">{title}</p>
        <p className="mb-2 max-w-xs text-sm text-kumo-subtle">
          {text} What you were writing is kept.
        </p>
        <Button variant="primary" className="max-md:h-11" onClick={() => location.reload()}>
          Reload
        </Button>
      </div>
    );
  }
}
