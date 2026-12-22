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
import { Link, useLocation } from "react-router";
import type { View } from "@/inbox/types";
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
  readonly isNested?: boolean;
}

function Item({ to, icon: Glyph, label, count = 0, isCurrent, isNested = false }: ItemProps) {
  const setSidebar = useUI((state) => state.setSidebar);
  return (
    <Link
      to={to}
      aria-current={isCurrent ? "page" : undefined}
      onClick={() => setSidebar(false)}
      className={cn(
        "flex h-9 items-center gap-3 rounded-md px-3 text-sm no-underline transition-colors max-md:h-11",
        isNested && "pl-10",
        isCurrent
          ? "bg-kumo-fill font-semibold text-kumo-default"
          : "text-kumo-strong hover:bg-kumo-tint",
      )}
    >
      {Glyph && (
        <Glyph size={18} className="shrink-0" weight={isCurrent ? "fill" : "regular"} aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count > 0 && (
        <span className="shrink-0 text-xs font-semibold tabular-nums">
          {count.toLocaleString()}
          <span className="sr-only"> unread</span>
        </span>
      )}
    </Link>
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
  const unread = chosen?.unread_count ?? (scope ? (current?.unread ?? 0) : (summary?.unread ?? 0));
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
                  mailbox: chosen?.uuid,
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
                isCurrent={scope === project.slug && !chosen}
              />
              {scope === project.slug && project.mailboxes.length > 1 && (
                <ul className="space-y-0.5 pt-0.5">
                  {project.mailboxes.map((mailbox) => (
                    <li key={mailbox.uuid}>
                      <Item
                        to={listPath({
                          scope: project.slug,
                          view: "inbox",
                          mailbox: mailbox.uuid,
                        })}
                        label={mailbox.address}
                        count={mailbox.unread_count}
                        isCurrent={chosen === mailbox}
                        isNested
                      />
                    </li>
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
