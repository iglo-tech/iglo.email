// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { useInfiniteQuery, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type {
  Folder,
  InboxSummary,
  Mailbox,
  ProjectSummary,
  ProjectThread,
  Thread,
  ThreadQuery,
} from "@/inbox/types";
import { api } from "@/web/inbox/lib/api";
import { mergePage } from "@/web/inbox/lib/merge";
import type { Cursor, Page } from "@/web/inbox/lib/merge";
import type { ListRef } from "@/web/inbox/lib/navigation";

const POLL_MS = 20_000;
const PAGE_SIZE = 50;

export const keys = {
  summary: ["summary"],
  mailboxes: (slug: string) => ["mailboxes", slug],
  threads: (list: ListRef) => ["threads", list.scope, list],
  thread: (slug: string, uuid: string) => ["thread", slug, uuid],
  unrouted: ["unrouted"],
  waiting: ["waiting"],
  thisDevice: ["push-this-device"],
  devices: ["push-devices"],
  imports: (slug: string) => ["imports", slug],
  contacts: (slug: string, mailbox: string, q: string) => ["contacts", slug, mailbox, q],
} as const;

const summaryOptions = {
  queryKey: keys.summary,
  queryFn: ({ signal }: { signal: AbortSignal }) => api.summary(signal),
  staleTime: POLL_MS / 2,
};

export function useSummary() {
  return useQuery({
    ...summaryOptions,
    refetchInterval: POLL_MS,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
  });
}

/** Refetches what is on screen when the summary says a project's mail changed. Mounted once. */
export function useFreshness(summary: InboxSummary | undefined): void {
  const client = useQueryClient();
  const versions = useRef(new Map<string, string>());
  useEffect(() => {
    for (const project of summary?.projects ?? []) {
      const known = versions.current.get(project.slug);
      versions.current.set(project.slug, project.version);
      if (known !== undefined && known !== project.version) {
        void invalidateProject(client, project.slug);
      }
    }
  }, [client, summary]);
}

export async function invalidateProject(client: QueryClient, slug: string): Promise<void> {
  // Invalidating leaves a first load alone, and that one may have been read before the change.
  await client.cancelQueries({
    predicate: ({ queryKey: [kind, scope], state }) =>
      state.data === undefined &&
      ((kind === "threads" && (scope === slug || scope === null)) ||
        (kind === "thread" && scope === slug)),
  });
  await Promise.all([
    client.invalidateQueries({ queryKey: ["threads", slug] }),
    client.invalidateQueries({ queryKey: ["threads", null] }),
    client.invalidateQueries({ queryKey: ["thread", slug] }),
    client.invalidateQueries({ queryKey: keys.mailboxes(slug) }),
  ]);
}

export const mailboxOptions = (slug: string) => ({
  queryKey: keys.mailboxes(slug),
  queryFn: () => api.mailboxes(slug),
  staleTime: 5 * 60_000,
});

export function useMailboxes(slug: string | null) {
  return useQuery({ ...mailboxOptions(slug ?? ""), enabled: slug !== null });
}

export interface ProjectMailboxes extends ProjectSummary {
  readonly mailboxes: ReadonlyArray<Mailbox>;
}

/** Every project with its mailboxes, as far as they are loaded. */
interface Projects {
  readonly projects: ReadonlyArray<ProjectMailboxes>;
  readonly isPending: boolean;
  readonly isError: boolean;
  readonly refetch: () => void;
}

export function useProjects(): Projects {
  const summary = useSummary();
  const list = summary.data?.projects ?? [];
  const mailboxes = useQueries({
    queries: list.map((project) => mailboxOptions(project.slug)),
  });
  return {
    projects: list.map((project, index) => ({
      ...project,
      mailboxes: mailboxes[index]?.data ?? [],
    })),
    isPending: summary.isPending || mailboxes.some((query) => query.isPending),
    isError: summary.isError || mailboxes.some((query) => query.isError),
    refetch: () => {
      void summary.refetch();
      for (const query of mailboxes) {
        if (query.isError) {
          void query.refetch();
        }
      }
    },
  };
}

/** Every project with its mailboxes, waiting for what isn't loaded yet. */
export async function loadProjects(
  client: QueryClient,
): Promise<Pick<Projects, "projects" | "isError">> {
  const { projects } = await client.ensureQueryData(summaryOptions);
  const mailboxes = await Promise.allSettled(
    projects.map((project) => client.ensureQueryData(mailboxOptions(project.slug))),
  );
  const loaded = mailboxes.map((item) => (item.status === "fulfilled" ? item.value : null));
  return {
    projects: projects.map((project, index) => ({ ...project, mailboxes: loaded[index] ?? [] })),
    isError: loaded.includes(null),
  };
}

export const ownAddresses = (mailboxes: ReadonlyArray<Mailbox>): Set<string> =>
  new Set(
    mailboxes.flatMap((mailbox) => [
      mailbox.address,
      ...mailbox.aliases.map((alias) => alias.address),
    ]),
  );

export function useThreads(list: ListRef, projects: ReadonlyArray<ProjectSummary> | undefined) {
  const slugs = list.scope ? [list.scope] : (projects ?? []).map((project) => project.slug);
  const filter: ThreadQuery = {
    limit: PAGE_SIZE,
    view: list.view === "any" ? undefined : list.view,
    mailbox: list.mailbox,
    q: list.q,
  };
  const start: Cursor = { next: new Map(), held: [] };
  return useInfiniteQuery({
    queryKey: keys.threads(list),
    queryFn: ({ pageParam, signal }) =>
      mergePage(slugs, pageParam, async (slug, before) => {
        const page = await api.threads(slug, before ? { ...filter, before } : filter, signal);
        return {
          next: page.next,
          threads: page.threads.map((thread) => ({ ...thread, project: slug })),
        };
      }),
    initialPageParam: start,
    getNextPageParam: (page) => page.cursor,
    enabled: list.scope !== null || projects !== undefined,
    staleTime: POLL_MS,
  });
}

const threadOptions = (slug: string, uuid: string) => ({
  queryKey: keys.thread(slug, uuid),
  queryFn: ({ signal }: { signal: AbortSignal }) => api.thread(slug, uuid, signal),
  staleTime: POLL_MS,
});

export function useThread(slug: string, uuid: string) {
  return useQuery({
    ...threadOptions(slug, uuid),
    // A message being sent settles soon after.
    refetchInterval: (query) =>
      query.state.data?.messages.some((message) => message.status === "sending") ? 2000 : false,
  });
}

export function prefetchThread(client: QueryClient, slug: string, uuid: string): void {
  void client.prefetchQuery(threadOptions(slug, uuid));
}

export const rowKey = (row: Pick<ProjectThread, "project" | "uuid">): string =>
  `${row.project}/${row.uuid}`;

/** A drafts list has a row per draft, so two rows can be the same thread. */
export const listKey = (row: ProjectThread, view: string): string =>
  view === "drafts" ? `${rowKey(row)}/${row.draft_uuid}` : rowKey(row);

export interface RowChange {
  readonly folder?: Folder;
  readonly is_starred?: boolean;
  readonly read?: boolean;
}

function changeRow<T extends Omit<ProjectThread, "project">>(row: T, change: RowChange): T {
  return {
    ...row,
    folder: change.folder ?? row.folder,
    is_starred: change.is_starred ?? row.is_starred,
    unread_count:
      change.read === undefined
        ? row.unread_count
        : change.read
          ? 0
          : Math.max(1, row.unread_count),
  };
}

/** Whether a changed row still belongs in a list. A star taken off stays until the list reloads. */
function belongs(row: ProjectThread, view: ListRef["view"]): boolean {
  switch (view) {
    case "inbox":
    case "archive":
    case "spam":
    case "trash":
      return row.folder === view;
    default:
      return row.folder !== "spam" && row.folder !== "trash";
  }
}

const countsAsUnread = (row: ProjectThread) => row.folder === "inbox" && row.unread_count > 0;

/** Shows a change everywhere before the server has it. Returns what puts the caches back. */
export function changeCached(
  client: QueryClient,
  rows: ReadonlyArray<ProjectThread>,
  change: RowChange | "remove",
): () => void {
  const changed = new Set(rows.map(rowKey));
  const undo: Array<() => void> = [];
  const lists = client.getQueriesData<InfiniteData<Page, Cursor>>({ queryKey: ["threads"] });
  for (const [key, data] of lists) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- keys.threads puts the list there
    const { view } = key[2] as ListRef;
    if (data) {
      undo.push(() => client.setQueryData(key, data));
      client.setQueryData<InfiniteData<Page, Cursor>>(key, {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          rows: page.rows.flatMap((row) => {
            if (!changed.has(rowKey(row))) {
              return [row];
            }
            const next = change === "remove" ? undefined : changeRow(row, change);
            return next && belongs(next, view) ? [next] : [];
          }),
        })),
      });
    }
  }
  for (const row of rows) {
    const key = keys.thread(row.project, row.uuid);
    const data = client.getQueryData<Thread>(key);
    if (data && change !== "remove") {
      undo.push(() => client.setQueryData(key, data));
      client.setQueryData<Thread>(key, changeRow(data, change));
    }
  }
  const summary = client.getQueryData<InboxSummary>(keys.summary);
  if (summary) {
    undo.push(() => client.setQueryData(keys.summary, summary));
    const difference = new Map<string, number>();
    for (const row of rows) {
      const after = change === "remove" ? undefined : changeRow(row, change);
      const delta = Number(after ? countsAsUnread(after) : false) - Number(countsAsUnread(row));
      difference.set(row.project, (difference.get(row.project) ?? 0) + delta);
    }
    client.setQueryData<InboxSummary>(keys.summary, {
      ...summary,
      unread: [...difference.values()].reduce((sum, delta) => sum + delta, summary.unread),
      projects: summary.projects.map((project) => ({
        ...project,
        unread: project.unread + (difference.get(project.slug) ?? 0),
      })),
    });
  }
  return () => {
    for (const restore of undo) {
      restore();
    }
  };
}
