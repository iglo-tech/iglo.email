// Project links retain their slug. Owner links use /_/t/<uuid> or ?compose=<uuid>.
// The empty mount prefix is internal to the client and never a project slug.
import { active } from "@/web/inbox/lib/access";
import { useLocation, useNavigate } from "react-router";
import type { View } from "@/inbox/types";

/** What a list shows. `any` is a search through every folder but spam and trash. */
export interface ListRef {
  /** A project's slug, or null for every project. */
  readonly scope: string | null;
  readonly view: View | "any";
  readonly mailbox?: string;
  readonly ownerOnly?: boolean;
  readonly identity?: string;
  readonly q?: string;
}

export interface ItemRef {
  readonly slug: string;
  readonly uuid: string;
}

/** Kept with a history entry, so it survives a reload. */
interface EntryState {
  /** The list a thread was opened from; going back leads there. */
  readonly list?: ListRef;
  /** The entry below this one is the same page without the composer. */
  readonly overlay?: boolean;
  /** The draft answers the open conversation, so it is written below it. */
  readonly isAnswer?: boolean;
}

export const VIEWS: ReadonlyArray<{ view: View; label: string }> = [
  { view: "inbox", label: "Inbox" },
  { view: "starred", label: "Starred" },
  { view: "sent", label: "Sent" },
  { view: "drafts", label: "Drafts" },
  { view: "archive", label: "Archive" },
  { view: "spam", label: "Spam" },
  { view: "trash", label: "Trash" },
];

export const isView = (value: string | undefined | null): value is View =>
  VIEWS.some(({ view }) => view === value);

const inboxOf = (scope: string | null): ListRef => ({ scope, view: "inbox" });

export function listPath(list: ListRef): string {
  const params = new URLSearchParams();
  if (!list.scope && list.view !== "inbox" && list.view !== "any") {
    params.set("view", list.view);
  }
  if (list.mailbox) {
    params.set("mailbox", list.mailbox);
  }
  if (list.ownerOnly && !list.scope) {
    params.set("owner_only", "1");
  }
  if (((list.scope && list.mailbox) || active()) && list.identity) {
    params.set("identity", list.identity);
  }
  if (list.q) {
    params.set("q", list.q);
  }
  const path = list.scope ? `/${list.scope}/${list.view === "any" ? "search" : list.view}` : "/";
  return params.size > 0 ? `${path}?${params}` : path;
}

export const threadPath = (thread: ItemRef): string => `/${thread.slug || "_"}/t/${thread.uuid}`;

/** Settings belong to no project, and `_` can't be the name of one. */
const isSettings = (pathname: string): boolean => pathname.startsWith("/_/settings/");

export const settingsPath = (section = "mailboxes"): string => `/_/settings/${section}`;

function readList(pathname: string, params: URLSearchParams): ListRef {
  if (isSettings(pathname)) {
    return inboxOf(null);
  }
  const [, scope = "", name = ""] = pathname.split("/");
  const q = params.get("q")?.trim();
  const mailbox = params.get("mailbox");
  const named = scope ? name : params.get("view");
  const view = isView(named) ? named : q ? "any" : "inbox";
  return {
    scope: scope || null,
    view,
    mailbox: mailbox || undefined,
    identity: ((active() || (scope && mailbox)) && params.get("identity")) || undefined,
    ownerOnly: active() && !scope && params.get("owner_only") === "1",
    q: q || undefined,
  };
}

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** The draft becomes part of a request's path, so nothing but a uuid is taken from the address. */
function readItem(value: string | null): ItemRef | null {
  if (active() && value && UUID.test(value)) {
    return { slug: "", uuid: value };
  }
  const [slug, uuid, ...rest] = value?.split("/") ?? [];
  return slug && uuid && rest.length === 0 && UUID.test(uuid) ? { slug, uuid } : null;
}

export interface Place {
  readonly list: ListRef;
  readonly selection?: ListRef;
  readonly thread: ItemRef | null;
  readonly compose: ItemRef | null;
  readonly isAnswer: boolean;
}

export function readPlace(pathname: string, search: string, state: EntryState | null): Place {
  const params = new URLSearchParams(search);
  const [, slug = "", kind, uuid] = pathname.split("/");
  const thread =
    kind === "t" && slug && uuid && (active() ? UUID.test(uuid) : /^[a-z0-9-]+$/i.test(uuid))
      ? { slug: active() && slug === "_" ? "" : slug, uuid }
      : null;
  const selection =
    thread && (!active() || (state?.list?.scope ?? "") === thread.slug) ? state?.list : undefined;
  return {
    selection,
    list: thread ? (selection ?? inboxOf(thread.slug || null)) : readList(pathname, params),
    thread,
    compose: readItem(params.get("compose")),
    isAnswer: thread !== null && state?.isAnswer === true,
  };
}

export function usePlace() {
  const location = useLocation();
  const navigate = useNavigate();
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- only this module writes the state
  const state: EntryState | null = location.state;
  const place = readPlace(location.pathname, location.search, state);

  const withCompose = (draft: ItemRef | null) => {
    const params = new URLSearchParams(location.search);
    params.delete("compose");
    if (draft) {
      params.set("compose", !draft.slug ? draft.uuid : `${draft.slug}/${draft.uuid}`);
    }
    const search = params.toString().replace("%2F", "/");
    // Settings have no place for a composer. Closing it leads back to them.
    return (isSettings(location.pathname) ? "/" : location.pathname) + (search ? `?${search}` : "");
  };

  return {
    ...place,
    withoutMailbox: () => {
      const params = new URLSearchParams(location.search);
      params.delete("mailbox");
      params.delete("identity");
      return {
        to: { pathname: location.pathname, search: params.toString(), hash: location.hash },
        state: state?.list
          ? { ...state, list: { ...state.list, mailbox: undefined, identity: undefined } }
          : state,
      };
    },
    openList: (list: ListRef) => void navigate(listPath(list)),
    /** One thread after another replaces the entry, so "back" always returns to the list. */
    openThread: (thread: ItemRef, list: ListRef = place.list) =>
      void navigate(threadPath(thread), {
        state: { list } satisfies EntryState,
        replace: place.thread !== null,
      }),
    closeThread: () => {
      if (state?.list && !state.overlay) {
        void navigate(-1);
      } else {
        void navigate(listPath(place.list), { replace: true });
      }
    },
    openCompose: (draft: ItemRef, isAnswer = false) =>
      void navigate(withCompose(draft), {
        state: {
          ...state,
          overlay: state?.overlay ?? !place.compose,
          isAnswer,
        } satisfies EntryState,
        replace: place.compose !== null,
      }),
    closeCompose: () => {
      if (state?.overlay) {
        void navigate(-1);
      } else {
        void navigate(withCompose(null), { replace: true, state });
      }
    },
  };
}
