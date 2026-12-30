import { GearSixIcon, SquaresFourIcon, TrayIcon } from "@phosphor-icons/react";
import { Link, useLocation } from "react-router";
import { settingsPath } from "@/web/inbox/lib/navigation";
import { useUI } from "@/web/inbox/state/ui";

export function AppRail({ hideOnMobile = false }: { readonly hideOnMobile?: boolean }) {
  const { pathname } = useLocation();
  const setSidebar = useUI((state) => state.setSidebar);
  const isSettings = pathname.startsWith("/_/settings/");

  return (
    <nav
      className="app-rail"
      aria-label="Applications"
      data-mobile-hidden={hideOnMobile ? "" : undefined}
    >
      <Link
        to="/"
        aria-current={!isSettings ? "page" : undefined}
        onClick={() => setSidebar(false)}
      >
        <TrayIcon size={20} weight={!isSettings ? "fill" : "regular"} aria-hidden />
        <span>Inbox</span>
      </Link>
      <a href="/_/admin">
        <SquaresFourIcon size={20} weight="regular" aria-hidden />
        <span>Admin</span>
      </a>
      <Link
        to={settingsPath()}
        aria-current={isSettings ? "page" : undefined}
        onClick={() => setSidebar(false)}
      >
        <GearSixIcon size={20} weight={isSettings ? "fill" : "regular"} aria-hidden />
        <span>Settings</span>
      </Link>
    </nav>
  );
}
