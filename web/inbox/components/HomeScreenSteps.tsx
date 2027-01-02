import { ExportIcon, PlusSquareIcon } from "@phosphor-icons/react";

/** `after` ends the last step. */
export function HomeScreenSteps({ after = "" }: { readonly after?: string }) {
  return (
    <ol className="list-decimal space-y-2 pl-5 text-sm">
      <li>
        Tap{" "}
        <span className="inline-flex items-center gap-1 font-medium">
          <ExportIcon size={16} aria-hidden /> Share
        </span>{" "}
        in Safari.
      </li>
      <li>
        Choose{" "}
        <span className="inline-flex items-center gap-1 font-medium">
          <PlusSquareIcon size={16} aria-hidden /> Add to Home Screen
        </span>
        .
      </li>
      <li>Open iglo.email from there{after}.</li>
    </ol>
  );
}
