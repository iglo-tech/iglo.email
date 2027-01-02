import { DomainSettings } from "@/web/inbox/routes/Domains";
import { cn } from "@cloudflare/kumo";
import { ListIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Link, Navigate, useLocation } from "react-router";
import { IconButton } from "@/web/inbox/components/IconButton";
import { InstallButton } from "@/web/inbox/components/InstallApp";
import { settingsPath } from "@/web/inbox/lib/navigation";
import { useSummary } from "@/web/inbox/lib/queries";
import { AgentSettings } from "@/web/inbox/routes/Agents";
import { ImportSettings } from "@/web/inbox/routes/Import";
import { MailboxSettings } from "@/web/inbox/routes/Mailboxes";
import { NotificationSettings } from "@/web/inbox/routes/Notifications";
import { UnroutedSettings } from "@/web/inbox/routes/Unrouted";
import { useUI } from "@/web/inbox/state/ui";

const sections: ReadonlyArray<{ id: string; label: string; content: () => ReactNode }> = [
  { id: "mailboxes", label: "Mailboxes", content: MailboxSettings },
  { id: "domains", label: "Domains", content: DomainSettings },
  { id: "notifications", label: "Notifications", content: NotificationSettings },
  { id: "agents", label: "AI agents", content: AgentSettings },
  { id: "import", label: "Import mail", content: ImportSettings },
  { id: "unrouted", label: "Undelivered mail", content: UnroutedSettings },
];

export function Settings() {
  const { pathname } = useLocation();
  const setSidebar = useUI((state) => state.setSidebar);
  const { unrouted = 0, waiting = 0 } = useSummary().data ?? {};
  const undelivered = unrouted + waiting;
  const current = sections.find(({ id }) => pathname === settingsPath(id));
  if (!current) {
    return <Navigate to={settingsPath()} replace />;
  }
  const { content: Content } = current;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="safe-top shrink-0 border-b border-kumo-line">
        <div className="flex h-13 items-center gap-1 px-1 md:h-14 md:gap-4 md:px-5">
          <IconButton
            label="Menu"
            icon={ListIcon}
            className="md:hidden"
            onClick={() => setSidebar(true)}
          />
          <h1 className="text-lg font-semibold">Settings</h1>
          <InstallButton />
        </div>
        <nav aria-label="Settings" className="no-scrollbar flex gap-1 overflow-x-auto px-2 md:px-5">
          {sections.map(({ id, label }) => (
            <Link
              key={id}
              to={settingsPath(id)}
              aria-current={id === current.id ? "page" : undefined}
              ref={(link) => {
                if (id === current.id) {
                  link?.scrollIntoView({ block: "nearest", inline: "nearest" });
                }
              }}
              className={cn(
                "flex h-10 shrink-0 items-center gap-1.5 border-b-2 px-2 text-sm no-underline max-md:h-11",
                id === current.id
                  ? "border-kumo-brand font-semibold text-kumo-default"
                  : "border-transparent text-kumo-subtle hover:text-kumo-default",
              )}
            >
              {label}
              {id === "unrouted" && undelivered > 0 && (
                <span className="text-xs font-semibold tabular-nums">{undelivered}</span>
              )}
            </Link>
          ))}
        </nav>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="safe-bottom mx-auto w-full max-w-3xl px-4 pt-6 [--edge:1.5rem] md:px-6">
          <Content />
        </div>
      </div>
    </div>
  );
}
