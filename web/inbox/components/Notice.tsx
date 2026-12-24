import type { ReactNode } from "react";

/** A line about a message, above its text. */
export function Notice({ children }: { readonly children: ReactNode }) {
  return (
    <div className="mt-3 flex items-start gap-2 rounded-md bg-kumo-tint px-3 py-2 text-sm text-kumo-default">
      {children}
    </div>
  );
}
