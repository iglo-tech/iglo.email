// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button } from "@cloudflare/kumo";
import type { FrameMessage } from "@/inbox/types";
import { Notice } from "@/web/inbox/components/Notice";

const MAX_HEIGHT = 50_000;
/**
 * A document says its height as soon as it is there. Without that for so long it is shown as it is, with
 * a scrollbar of its own, and the reader is told: it is lost or slow, or something on the way blocks its
 * script, and the app can't see which.
 */
const PATIENCE_MS = 8000;
const FALLBACK_HEIGHT = 480;

/** The reported height in whole pixels, or null for anything but the message our script sends. */
export function frameHeight(data: unknown): number | null {
  if (typeof data !== "object" || data === null || !("type" in data) || !("height" in data)) {
    return null;
  }
  const type: FrameMessage["type"] = "iglo-inbox-height";
  return data.type === type && typeof data.height === "number" && Number.isFinite(data.height)
    ? Math.min(MAX_HEIGHT, Math.max(1, Math.ceil(data.height)))
    : null;
}

const isBlankFrame = (data: unknown): boolean =>
  typeof data === "object" && data !== null && "blank" in data && data.blank === true;

/**
 * A message in a document of its own, without our origin: `sandbox` has no `allow-same-origin`, and
 * the server's policy lets only its height script run (docs/design/16-inbox.md, section 9).
 */
export function EmailFrame({
  url,
  title,
  whenBlank,
}: {
  readonly url: string;
  readonly title: string;
  /** Said once the document has loaded and shows nothing. */
  readonly whenBlank: ReactNode;
}) {
  const place = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const status = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [isMissing, setMissing] = useState(false);
  const [height, setHeight] = useState<number | null>(null);
  const [isBlank, setBlank] = useState(false);

  useEffect(() => {
    const listen = (event: MessageEvent) => {
      const next =
        event.source !== null && event.source === frame.current?.contentWindow
          ? frameHeight(event.data)
          : null;
      if (next !== null) {
        // The button goes away, as after a click on it.
        if (status.current?.contains(document.activeElement)) {
          place.current?.focus({ preventScroll: true });
        }
        setHeight(next);
        setMissing(false);
        setBlank(isBlankFrame(event.data));
      }
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);

  useEffect(() => {
    if (height !== null) {
      return undefined;
    }
    const timer = setTimeout(() => setMissing(true), PATIENCE_MS);
    return () => clearTimeout(timer);
  }, [height, attempt]);

  const retry = () => {
    // The button goes away, and the keyboard stays at this message.
    place.current?.focus({ preventScroll: true });
    setMissing(false);
    setAttempt((count) => count + 1);
  };

  const notice = isBlank && whenBlank;
  return (
    <div
      ref={place}
      tabIndex={-1}
      className={`relative outline-none ${height === null ? "min-h-24" : ""}`}
    >
      <div ref={status} role="status">
        {isMissing && (
          <Notice>
            <span className="min-w-0 flex-1 self-center">This message may not have loaded.</span>
            <Button size="sm" className="max-md:h-11" onClick={retry}>
              Try again
            </Button>
          </Notice>
        )}
      </div>
      {height === null && !isMissing && (
        <div className="absolute inset-0 animate-pulse space-y-2.5 py-1" aria-hidden>
          <div className="h-3 w-11/12 rounded bg-kumo-fill" />
          <div className="h-3 w-4/5 rounded bg-kumo-fill" />
          <div className="h-3 w-2/3 rounded bg-kumo-fill" />
        </div>
      )}
      <iframe
        key={attempt}
        ref={frame}
        src={url}
        title={title}
        sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        className="block w-full border-0"
        style={{
          // The same while it is tried again, so the page doesn't move.
          height: height ?? (isMissing || attempt > 0 ? FALLBACK_HEIGHT : 96),
          colorScheme: "light dark",
          // Fixed content can still show in the strip that a dark page's padding leaves.
          visibility: (height === null && !isMissing) || notice ? "hidden" : "visible",
        }}
      />
      {notice}
    </div>
  );
}
