// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import {
  hashKey,
  useInfiniteQuery,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { InfiniteData, Query, QueryClient, QueryKey } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { mailboxAddresses } from "@/inbox/reply";
import type {
  Folder,
  InboxSummary,
  Mailbox,
  ProjectSummary,
  ProjectThread,
  Thread,
  ThreadQuery,
} from "@/inbox/types";
import { active } from "@/web/inbox/lib/access";
import type { Summary } from "@/web/inbox/lib/access";
import { api, filters, hasStatus } from "@/web/inbox/lib/api";
import { mergePage, newestFirst } from "@/web/inbox/lib/merge";
import type { Cursor, Page } from "@/web/inbox/lib/merge";
import type { ListRef } from "@/web/inbox/lib/navigation";

const POLL_MS = 20_000;
const PAGE_SIZE = 50;

export const keys = {
  summary: ["summary"],
  mailboxes: (slug: string) => ["mailboxes", slug],
  threads: (list: ListRef) => ["threads", list.scope, list],
  thread: (slug: string, uuid: string, list?: ListRef) => ["thread", slug, uuid, filters(list)],
  unrouted: ["unrouted"],
  unroutedPreview: (id: number) => ["unrouted-preview", id],
  unroutedLinks: (id: number) => ["unrouted-links", id],
  links: (slug: string, message: string) => ["message-links", slug, message],
  waiting: ["waiting"],
  thisDevice: ["push-this-device"],
  devices: ["push-devices"],
  agentTokens: ["agent-tokens"],
  imports: (slug: string) => ["imports", slug],
  contacts: (slug: string, mailbox: string, q: string) => ["contacts", slug, mailbox, q],
  senderTrust: (slug: string, mailbox: string, address: string) => [
    "sender-trust",
    slug,
    mailbox,
    address,
  ],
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

/** Whether a list or conversation on screen shows old mail because reading it again failed. */
function isBehind({ queryKey: [kind], state }: Query): boolean {
  if (kind === "threads") {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- keys.threads holds these pages
    const list = state.data as InfiniteData<Page, Cursor> | undefined;
    return (
      list !== undefined &&
      (state.status === "error" || list.pages.some((page) => page.failed.length > 0))
    );
  }
  return (
    kind === "thread" &&
    state.data !== undefined &&
    state.status === "error" &&
    !hasStatus(state.error, 404)
  );
}

/**
 * Refetches what is on screen when the summary says a project's mail changed, and with each summary
 * (`readAt`) what couldn't be read before. Mounted once.
 */
export function useFreshness(summary: Summary | undefined, readAt: number): void {
  const client = useQueryClient();
  const versions = useRef(new Map<string, string>());
  useEffect(() => {
    if (summary?.version !== undefined) {
      const previous = versions.current.get("");
      versions.current.set("", summary.version);
      if (previous !== undefined && previous !== summary.version) {
        void invalidateProject(client, "");
      }
    }
    for (const project of active() ? [] : (summary?.projects ?? [])) {
      const known = versions.current.get(project.slug);
      versions.current.set(project.slug, project.version);
      if (known !== undefined && known !== project.version) {
        void invalidateProject(client, project.slug);
      }
    }
    void client.refetchQueries({ type: "active", predicate: isBehind }, { cancelRefetch: false });
  }, [client, summary, readAt]);
}

const scopedMail = ({ queryKey: [kind] }: Query) =>
  kind === "threads" || kind === "thread" || kind === "mailboxes";
export async function invalidateProject(client: QueryClient, slug: string): Promise<void> {
  if (active()) {
    await client.cancelQueries({ predicate: scopedMail });
    await client.invalidateQueries({ predicate: scopedMail });
    return;
  }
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

export interface ProjectMailboxes {
  readonly slug: string;
  readonly name: string;
  readonly unread: number;
  readonly mailboxes: ReadonlyArray<Mailbox>;
}

/** Every project with its mailboxes, as far as they are loaded. */
interface Projects {
  readonly projects: ReadonlyArray<ProjectMailboxes>;
  readonly isPending: boolean;
  readonly isError: boolean;
  readonly refetch: () => void;
}

// Shared mailboxes are loaded once for the current mount. The empty URL prefix
// denotes the instance, and never appears in the list of projects.
function mounts(summary: Summary | undefined, scope: string | null) {
  if (!summary) {
    return [];
  }
  if (!active()) {
    return summary.projects;
  }
  if (scope) {
    return summary.projects.filter((project) => project.slug === scope);
  }
  return [{ slug: "", name: "All inboxes", unread: summary.unread }];
}

export function useProjects(scope: string | null = null): Projects {
  const summary = useSummary();
  const list = mounts(summary.data, scope);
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
  scope: string | null,
): Promise<Pick<Projects, "projects" | "isError">> {
  const projects = mounts(await client.ensureQueryData(summaryOptions), scope);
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
  new Set(mailboxes.flatMap(mailboxAddresses));

export function useThreads(list: ListRef, projects: ReadonlyArray<ProjectSummary> | undefined) {
  const slugs = active()
    ? [list.scope ?? ""]
    : list.scope
      ? [list.scope]
      : (projects ?? []).map((project) => project.slug);
  const filter: ThreadQuery = {
    limit: PAGE_SIZE,
    view: list.view === "any" ? undefined : list.view,
    mailbox: list.mailbox,
    identity: active() ? undefined : list.identity,
    ...filters(list),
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
          threads: page.threads.map((thread) => ({
            ...thread,
            project: slug,
            version: page.version,
            selection: list,
          })),
        };
      }),
    initialPageParam: start,
    getNextPageParam: (page) => page.cursor,
    enabled: list.scope !== null || projects !== undefined,
    staleTime: POLL_MS,
  });
}

const threadOptions = (slug: string, uuid: string, list?: ListRef) => ({
  queryKey: keys.thread(slug, uuid, list),
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    const detail = await api.thread(slug, uuid, signal, list);
    // A direct link can span folders. Without an explicit subset, a write defaults to Inbox.
    return {
      ...detail,
      selection: list,
      exact: active() && !list ? detail.messages.map((message) => message.uuid) : undefined,
    };
  },
  staleTime: POLL_MS,
});

/** One sender's trust tier in one mailbox (#400), for the thread toolbar's always-allow toggle. */
export function useSenderTrust(
  slug: string,
  mailbox: string | undefined,
  address: string | undefined,
) {
  return useQuery({
    queryKey: keys.senderTrust(slug, mailbox ?? "", address ?? ""),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api.senderTrust(slug, mailbox ?? "", address ?? "", signal),
    enabled: !!mailbox && !!address,
    staleTime: 60_000,
    retry: false,
  });
}

export function useThread(slug: string, uuid: string, list?: ListRef) {
  return useQuery({
    ...threadOptions(slug, uuid, list),
    // A message being sent settles soon after.
    refetchInterval: (query) =>
      query.state.data?.messages.some((message) => message.status === "sending") ? 2000 : false,
  });
}

export function prefetchThread(
  client: QueryClient,
  slug: string,
  uuid: string,
  list?: ListRef,
): void {
  void client.prefetchQuery(threadOptions(slug, uuid, list));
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

/** What a change did to `old`, taken back in the row as it is now. */
function revertRow<T extends Omit<ProjectThread, "project">>(
  row: T,
  old: ProjectThread,
  change: RowChange,
): T {
  return {
    ...row,
    folder: change.folder === undefined ? row.folder : old.folder,
    is_starred: change.is_starred === undefined ? row.is_starred : old.is_starred,
    unread_count: change.read === undefined ? row.unread_count : old.unread_count,
  };
}

/** Puts rows back into the pages by date, where a list doesn't have them already. */
function insertRows(
  pages: ReadonlyArray<Page>,
  rows: ReadonlyArray<ProjectThread>,
  view: ListRef["view"],
): Array<Page> {
  const next = pages.map((page) => ({ ...page, rows: [...page.rows] }));
  const known = new Set(next.flatMap((page) => page.rows.map((row) => listKey(row, view))));
  for (const row of rows.filter((item) => !known.has(listKey(item, view)))) {
    const page = next.find((item) => item.rows.some((other) => newestFirst(row, other) < 0));
    if (page) {
      page.rows.splice(
        page.rows.findIndex((other) => newestFirst(row, other) < 0),
        0,
        row,
      );
    } else {
      next.at(-1)?.rows.push(row);
    }
  }
  return next;
}

const summaryReadAt = (client: QueryClient) => client.getQueryState(keys.summary)?.dataUpdatedAt;

function addUnread(client: QueryClient, differences: ReadonlyMap<string, number>): void {
  client.setQueryData<InboxSummary>(
    keys.summary,
    (summary) =>
      summary && {
        ...summary,
        unread: [...differences.values()].reduce((sum, delta) => sum + delta, summary.unread),
        projects: summary.projects.map((project) => ({
          ...project,
          unread: project.unread + (differences.get(project.slug) ?? 0),
        })),
      },
    // Still the time of the server's last word.
    { updatedAt: summaryReadAt(client) },
  );
}

const viewOf = (key: QueryKey): ListRef["view"] =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- keys.threads puts the list there
  (key[2] as ListRef).view;

/**
 * Takes a change back for these rows and leaves everything else as it is by now. The unread count
 * too when the server refused, unless a summary has come since and counted without the change.
 */
export type Restore = (rows: ReadonlyArray<ProjectThread>, why: "refused" | "undone") => void;

/** Shows a change everywhere before the server has it. `isCounted`: also in the unread count. */
export function changeCached(
  client: QueryClient,
  rows: ReadonlyArray<ProjectThread>,
  change: RowChange | "remove",
  isCounted = true,
): Restore {
  if (active()) {
    return () => undefined;
  }
  const changed = new Map(rows.map((row) => [rowKey(row), row]));
  const listsNow = () =>
    client.getQueriesData<InfiniteData<Page, Cursor>>({ queryKey: ["threads"] });
  const changeUnread = (keysOf: Iterable<string>, sign: 1 | -1) => {
    const differences = new Map<string, number>();
    for (const key of keysOf) {
      const row = changed.get(key);
      if (row) {
        const after = change !== "remove" && countsAsUnread(changeRow(row, change));
        const delta = sign * (Number(after) - Number(countsAsUnread(row)));
        differences.set(row.project, (differences.get(row.project) ?? 0) + delta);
      }
    }
    addUnread(client, differences);
  };

  const taken = new Map<string, Array<ProjectThread>>();
  for (const [key, data] of listsNow()) {
    const view = viewOf(key);
    const gone: Array<ProjectThread> = [];
    if (data) {
      client.setQueryData<InfiniteData<Page, Cursor>>(key, {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          rows: page.rows.flatMap((row) => {
            if (!changed.has(rowKey(row))) {
              return [row];
            }
            const next = change === "remove" ? undefined : changeRow(row, change);
            if (next && belongs(next, view)) {
              return [next];
            }
            gone.push(row);
            return [];
          }),
        })),
      });
    }
    taken.set(hashKey(key), gone);
  }
  for (const row of rows) {
    if (change !== "remove") {
      client.setQueryData<Thread>(
        keys.thread(row.project, row.uuid),
        (data) => data && changeRow(data, change),
      );
    }
  }
  const readAt = summaryReadAt(client);
  if (isCounted) {
    changeUnread(changed.keys(), 1);
  }

  return (restored, why) => {
    const back = new Set(restored.map(rowKey));
    for (const [key, data] of listsNow()) {
      const view = viewOf(key);
      if (data) {
        const pages = data.pages.map((page) => ({
          ...page,
          rows: page.rows.flatMap((row) => {
            const old = back.has(rowKey(row)) ? changed.get(rowKey(row)) : undefined;
            if (!old || change === "remove") {
              return [row];
            }
            const next = revertRow(row, old, change);
            return change.folder === undefined || belongs(next, view) ? [next] : [];
          }),
        }));
        const missing = (taken.get(hashKey(key)) ?? []).filter((row) => back.has(rowKey(row)));
        client.setQueryData<InfiniteData<Page, Cursor>>(key, {
          ...data,
          pages: insertRows(pages, missing, view),
        });
      }
    }
    for (const row of restored) {
      if (change !== "remove") {
        client.setQueryData<Thread>(
          keys.thread(row.project, row.uuid),
          (data) => data && revertRow(data, row, change),
        );
      }
    }
    if (isCounted && why === "refused" && summaryReadAt(client) === readAt) {
      changeUnread(back, -1);
    }
  };
}
