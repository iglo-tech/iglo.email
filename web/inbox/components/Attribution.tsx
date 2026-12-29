import { createContext, useContext } from "react";
import type { ScopedMessage, ScopedRow } from "@/web/inbox/lib/access";

export const ProjectNames = createContext<ReadonlyMap<string, string>>(new Map());

function Badge({ slug }: { readonly slug: string }) {
  const names = useContext(ProjectNames);
  return (
    <span
      title={slug}
      className="max-w-full truncate rounded bg-kumo-fill px-1.5 py-0.5 text-xs font-medium text-kumo-strong"
    >
      {names.get(slug) || slug}
    </span>
  );
}

export function Attribution({ row }: { readonly row: ScopedRow }) {
  if (!row.projects?.length) {
    return null;
  }
  return (
    <span
      className={
        row.projects.length === 1
          ? "ml-auto flex max-w-[38%] shrink-0"
          : "thread-projects ml-auto flex max-w-full shrink-0 flex-wrap justify-end gap-1.5"
      }
    >
      {row.projects.map((project) => (
        <Badge key={project.id} slug={project.slug} />
      ))}
    </span>
  );
}

export function MessageAccess({ message }: { readonly message: ScopedMessage }) {
  if (!message.project) {
    return null;
  }
  return (
    <span className="flex items-center mt-1">
      <Badge slug={message.project.slug} />
    </span>
  );
}
