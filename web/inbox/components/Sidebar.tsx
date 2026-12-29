// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { SignOut } from "@/web/inbox/components/SignOut";
import { Button, cn } from "@cloudflare/kumo";
import {
  ArchiveIcon,
  AtIcon,
  BuildingsIcon,
  CaretRightIcon,
  FileIcon,
  GearSixIcon,
  KeyboardIcon,
  PaperPlaneTiltIcon,
  PencilSimpleIcon,
  StackIcon,
  StarIcon,
  TrashIcon,
  TrayIcon,
  WarningOctagonIcon,
} from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { useState } from "react";
import { Link, useLocation } from "react-router";
import type { Mailbox, View } from "@/inbox/types";
import { domainOf, plural } from "@/web/inbox/lib/format";
import type { ListRef } from "@/web/inbox/lib/navigation";
import { listPath, settingsPath, usePlace, VIEWS } from "@/web/inbox/lib/navigation";
import { useProjects, useSummary } from "@/web/inbox/lib/queries";
import { useCompose } from "@/web/inbox/state/compose";
import { useUI } from "@/web/inbox/state/ui";

const viewIcons: Record<View, Icon> = {
  inbox: TrayIcon,
  starred: StarIcon,
  sent: PaperPlaneTiltIcon,
  drafts: FileIcon,
  archive: ArchiveIcon,
  spam: WarningOctagonIcon,
  trash: TrashIcon,
};

interface ItemProps {
  readonly to: string;
  readonly icon?: Icon;
  readonly label: string;
  readonly count?: number;
  readonly isCurrent: boolean;
  readonly identity?: string;
  readonly badge?: string;
}

function Item({ to, icon: Glyph, label, count = 0, isCurrent, identity, badge }: ItemProps) {
  const setSidebar = useUI((state) => state.setSidebar);
  return (
    <Link
      to={to}
      title={identity ?? label}
      aria-label={identity && badge ? `${identity} (${badge})` : identity}
      aria-current={isCurrent ? "page" : undefined}
      onClick={() => setSidebar(false)}
      className={cn(
        "flex items-center rounded-md text-sm no-underline transition-colors max-md:min-h-11",
        Glyph ? "h-9 gap-3 px-3" : "min-h-8 min-w-0 flex-1 gap-1 px-2 py-1",
        identity?.startsWith("@") && "font-medium",
        isCurrent
          ? "bg-kumo-fill font-semibold text-kumo-default"
          : "text-kumo-strong hover:bg-kumo-tint",
      )}
    >
      {Glyph && (
        <Glyph size={18} className="shrink-0" weight={isCurrent ? "fill" : "regular"} aria-hidden />
      )}
      <span className={cn("min-w-0 flex-1", Glyph ? "truncate" : "wrap-anywhere")}>{label}</span>
      {badge && <span className="text-xs font-normal text-kumo-subtle">{badge}</span>}
      {count > 0 && (
        <span className="shrink-0 text-xs font-semibold tabular-nums">
          {count.toLocaleString()}
          <span className="sr-only"> unread</span>
        </span>
      )}
    </Link>
  );
}

function MailboxItem({
  scope,
  mailbox,
  list,
  only,
}: {
  readonly scope: string;
  readonly mailbox: Mailbox;
  readonly list: ListRef;
  readonly only: boolean;
}) {
  const setSidebar = useUI((state) => state.setSidebar);
  const chosen = list.mailbox === mailbox.uuid;
  const [open, setExpanded] = useState<boolean>();
  const expanded = open ?? (only || chosen);
  const addresses = [mailbox.address, ...mailbox.aliases.map((alias) => alias.address)];
  const groups = new Map<string, Array<string>>();
  for (const address of addresses) {
    const domain = domainOf(address);
    const group = groups.get(domain) ?? [];
    group.push(address);
    groups.set(domain, group);
  }
  if (mailbox.catch_all_domain && !groups.has(mailbox.catch_all_domain)) {
    groups.set(mailbox.catch_all_domain, []);
  }
  const identityPath = (identity: string) => listPath({ ...list, mailbox: mailbox.uuid, identity });
  const edit = new URLSearchParams({ edit: `${scope}/${mailbox.uuid}` });
  return (
    <li className="ml-3 border-l border-kumo-line pl-1">
      <div className="flex items-center">
        <Item
          to={listPath({ scope, view: "inbox", mailbox: mailbox.uuid })}
          label={mailbox.address}
          count={mailbox.unread_count}
          isCurrent={chosen && !list.identity}
        />
        <Link
          to={`${settingsPath()}?${edit}`}
          onClick={() => setSidebar(false)}
          aria-label={`Edit mailbox ${mailbox.address}`}
          title="Edit mailbox and addresses"
          className="grid size-8 shrink-0 place-items-center rounded-md text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default max-md:size-11"
        >
          <PencilSimpleIcon size={16} aria-hidden />
        </Link>
      </div>
      {(addresses.length > 1 || mailbox.catch_all_domain) && (
        <>
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={`Domains and addresses for ${mailbox.address}`}
            className="flex min-h-8 w-full items-center gap-1 rounded-md px-2 text-xs font-medium text-kumo-subtle hover:bg-kumo-tint max-md:min-h-11"
            onClick={() => setExpanded(!expanded)}
          >
            <CaretRightIcon size={14} className={expanded ? "rotate-90" : ""} aria-hidden />
            {plural(groups.size, "domain")} · {plural(addresses.length, "address", "addresses")}
          </button>
          {expanded && (
            <ul className="space-y-1 pb-1">
              {[...groups].map(([domain, members]) => (
                <li key={domain}>
                  <Item
                    to={identityPath("@" + domain)}
                    label={"@" + domain}
                    identity={"@" + domain}
                    badge={domain === mailbox.catch_all_domain ? "Catch-all" : undefined}
                    isCurrent={chosen && list.identity === "@" + domain}
                  />
                  <ul className="ml-3 border-l border-kumo-line pl-1">
                    {members.map((address) => (
                      <li key={address}>
                        <Item
                          to={identityPath(address)}
                          label={address.slice(0, address.lastIndexOf("@"))}
                          identity={address}
                          badge={address === mailbox.address ? "Primary" : undefined}
                          isCurrent={chosen && list.identity === address}
                        />
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </li>
  );
}

function Heading({ children }: { readonly children: string }) {
  return <h2 className="px-3 pt-5 pb-1.5 text-xs font-semibold text-kumo-subtle">{children}</h2>;
}

export function Sidebar() {
  const { pathname } = useLocation();
  const { list, thread } = usePlace();
  const { projects } = useProjects();
  const summary = useSummary().data;
  const undelivered = (summary?.unrouted ?? 0) + (summary?.waiting ?? 0);
  const { startNew } = useCompose();
  const setHelp = useUI((state) => state.setHelp);
  const setSidebar = useUI((state) => state.setSidebar);
  const isSettings = pathname.startsWith("/_/");
  const scope = isSettings ? null : list.scope;
  const current = projects.find((project) => project.slug === scope);
  const chosen = current?.mailboxes.find((mailbox) => mailbox.uuid === list.mailbox);
  const unread =
    list.identity || (list.mailbox && !chosen)
      ? 0
      : (chosen?.unread_count ?? (scope ? (current?.unread ?? 0) : (summary?.unread ?? 0)));
  const isView = (view: View) => !isSettings && list.view === view && (!list.q || Boolean(thread));

  return (
    <div className="safe-top safe-bottom flex h-full [--safe-top:env(safe-area-inset-top)] flex-col border-r border-kumo-line bg-kumo-recessed">
      <div className="px-3 pt-3 pb-3 max-md:hidden">
        <Button
          variant="primary"
          icon={<PencilSimpleIcon size={16} aria-hidden />}
          className="h-10 w-full justify-center"
          onClick={() => startNew()}
        >
          Compose
        </Button>
      </div>
      <nav aria-label="Mail" className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 max-md:pt-3">
        <ul className="space-y-0.5">
          {VIEWS.map(({ view, label }) => (
            <li key={view}>
              <Item
                to={listPath({
                  scope,
                  view,
                  mailbox: list.mailbox,
                  identity: list.identity,
                })}
                icon={viewIcons[view]}
                label={label}
                count={view === "inbox" ? unread : 0}
                isCurrent={isView(view)}
              />
            </li>
          ))}
        </ul>

        <Heading>Mailboxes</Heading>
        <ul className="space-y-0.5">
          <li>
            <Item
              to="/"
              icon={StackIcon}
              label="All inboxes"
              count={summary?.unread ?? 0}
              isCurrent={!isSettings && scope === null}
            />
          </li>
          {projects.map((project) => (
            <li key={project.slug}>
              <Item
                to={listPath({ scope: project.slug, view: "inbox" })}
                icon={BuildingsIcon}
                label={project.name}
                count={project.unread}
                isCurrent={scope === project.slug && !list.mailbox}
              />
              {scope === project.slug && project.mailboxes.length > 0 && (
                <ul className="space-y-0.5 pt-0.5">
                  {project.mailboxes.map((mailbox) => (
                    <MailboxItem
                      key={mailbox.uuid}
                      scope={project.slug}
                      mailbox={mailbox}
                      list={list}
                      only={project.mailboxes.length === 1}
                    />
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      </nav>
      <div className="space-y-0.5 border-t border-kumo-line p-2">
        {undelivered > 0 && (
          <Item
            to={settingsPath("unrouted")}
            icon={AtIcon}
            label="Undelivered mail"
            count={undelivered}
            isCurrent={pathname === settingsPath("unrouted")}
          />
        )}
        <Item
          to={settingsPath()}
          icon={GearSixIcon}
          label="Settings"
          isCurrent={isSettings && pathname !== settingsPath("unrouted")}
        />
        <button
          type="button"
          className="flex h-9 w-full items-center gap-3 rounded-md px-3 text-sm text-kumo-strong hover:bg-kumo-tint max-md:hidden"
          onClick={() => {
            setSidebar(false);
            setHelp(true);
          }}
        >
          <KeyboardIcon size={18} aria-hidden />
          <span className="flex-1 text-left">Keyboard shortcuts</span>
          <kbd className="font-sans text-xs text-kumo-subtle">?</kbd>
        </button>
        <SignOut />
      </div>
    </div>
  );
}
