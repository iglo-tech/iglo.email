// Native (docs/design/16-inbox.md, section 8): the overview of every project's unread mail.
import type { Database } from "bun:sqlite";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { domainSnapshot } from "@/projects/domains";
import { must } from "@/invariant";
import type { ErrorLogger } from "@/app";
import type { RoutedInbox } from "@/inbox/project";
import type { InboxSummary, ProjectThread } from "@/inbox/types";

const THREADS = 20;

export interface InboxOverview {
  /** `unread` is null for a project whose inbox could not be read. */
  readonly projects: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly unread: number | null;
    readonly version: string;
  }>;
  readonly unread: number;
  readonly threads: ReadonlyArray<ProjectThread>;
  readonly waiting: number;
  readonly unrouted: number;
  readonly kept: number;
}

export function createOverview(options: {
  projects: () => Array<Pick<RoutedInbox, "slug" | "name" | "unread">>;
  counts: () => { waiting: number; unrouted: number; kept: number };
  logger: ErrorLogger;
}) {
  /** Projects already reported: the app polls, and one line per failure is enough. */
  const failing = new Set<string>();

  function read(limit: number): InboxOverview {
    const threads: Array<ProjectThread> = [];
    const projects = options.projects().map((project) => {
      const { slug, name } = project;
      try {
        const found = project.unread(limit);
        failing.delete(slug);
        threads.push(...found.threads.map((thread) => ({ ...thread, project: slug })));
        return { slug, name, unread: found.unread, version: found.version };
      } catch (error) {
        if (!failing.has(slug)) {
          failing.add(slug);
          options.logger.attention(
            `The inbox overview could not read project ${slug}`,
            "The inbox overview could not read a project",
          );
          options.logger.error(error);
        }
        return { slug, name, unread: null, version: "" };
      }
    });
    threads.sort((a, b) =>
      a.last_message_at === b.last_message_at ? 0 : a.last_message_at < b.last_message_at ? 1 : -1,
    );
    return {
      projects,
      unread: projects.reduce((sum, project) => sum + (project.unread ?? 0), 0),
      threads: threads.slice(0, limit),
      ...options.counts(),
    };
  }

  return {
    counts: () => read(0),
    summary(receiving: boolean): InboxSummary {
      const found = read(THREADS);
      return {
        ...found,
        receiving,
        projects: found.projects.map((project) => ({ ...project, unread: project.unread ?? 0 })),
      };
    },
  };
}

export function createOwnerOverview(
  db: Database,
  projects: () => ReadonlyArray<{ slug: string; name: string }>,
  counts: () => { waiting: number; unrouted: number; kept: number },
) {
  const owner = new ScopedInboxReads(db, { kind: "owner" });
  const read = db.transaction(() => {
    const { unread, revision, version } = owner.unread(0);
    const ids = new Map(domainSnapshot(db).projects.map(({ slug, id }) => [slug, id]));
    return {
      unread,
      revision,
      version,
      projects: projects().map(({ slug, name }) => {
        const id = must(ids.get(slug), "active project identity");
        const scoped = new ScopedInboxReads(db, { kind: "project", id }).unread(0);
        return {
          slug,
          name,
          unread: scoped.unread,
          revision: scoped.revision,
          version: scoped.version,
        };
      }),
      threads: [],
      ...counts(),
    };
  });
  return { counts: () => read(), summary: (receiving: boolean) => ({ ...read(), receiving }) };
}
