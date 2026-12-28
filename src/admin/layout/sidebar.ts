// Adapted from listmonk static/admin/partials/sidebar.html at 6fcd95f.
import type { NavigationGroup, NavigationLink } from "@/admin/layout/shell";
import type { Translation } from "@/i18n/i18n";

type Can = (...permissions: Array<string>) => boolean;

/** Upstream's navigation for this user. A link to an unported view still has its route. */
export function sidebar(
  pageId: string,
  t: Translation,
  can: Can,
  now: Date,
  /** D188: whether the instance's sources module is on (the source retry queue's link). */
  options: { sources: boolean; listRole?: boolean } = { sources: false },
): Array<NavigationLink | NavigationGroup> {
  const link = (id: string, label: string, href: string): NavigationLink =>
    pageId === id ? { label, href, current: true } : { label, href };
  const group = (
    id: string,
    icon: string,
    label: string,
    links: Array<NavigationLink | false>,
  ): NavigationGroup => ({
    label,
    icon,
    open: pageId === id || pageId.startsWith(`${id}.`),
    links: links.filter((item) => item !== false),
  });
  const threeMonthsAgo = new Date(now);
  threeMonthsAgo.setUTCMonth(threeMonthsAgo.getUTCMonth() - 3);
  const items: Array<NavigationLink | NavigationGroup> = [
    link("dashboard", t.T("globals.terms.dashboard"), "/_/admin"),
    group("lists", "list", t.T("globals.terms.lists"), [
      link("lists.all", t.T("menu.allLists"), "/_/admin/lists"),
      link("lists.archived", t.T("globals.terms.archived"), "/_/admin/lists?status=archived"),
      link(
        "lists.analytics",
        t.T("globals.terms.analytics"),
        `/_/admin/lists/analytics?from=${threeMonthsAgo.toISOString().slice(0, 10)}`,
      ),
      link("lists.forms", t.T("globals.terms.forms"), "/_/admin/lists/forms"),
    ]),
  ];
  if (
    can(
      "subscribers:get",
      "subscribers:get_all",
      "subscribers:manage",
      "subscribers:import",
      "bounces:get",
      "address_rules:get",
    )
  ) {
    items.push(
      group("subscribers", "at-sign", t.T("globals.terms.subscribers"), [
        can("subscribers:get", "subscribers:get_all") &&
          link("subscribers.all", t.T("menu.allSubscribers"), "/_/admin/subscribers"),
        can("subscribers:import") &&
          link("subscribers.import", t.T("globals.terms.import"), "/_/admin/subscribers/import"),
        can("bounces:get") &&
          link("subscribers.bounces", t.T("globals.terms.bounces"), "/_/admin/subscribers/bounces"),
        can("address_rules:get") &&
          link("subscribers.address-rules", "Address rules", "/_/admin/subscribers/address-rules"),
      ]),
    );
  }
  if (
    can(
      "campaigns:get",
      "campaigns:get_all",
      "campaigns:manage",
      "campaigns:manage_all",
      "campaigns:get_analytics",
      "media:get",
      "templates:get",
    )
  ) {
    items.push(
      group("campaigns", "send", t.T("globals.terms.campaigns"), [
        can("campaigns:get", "campaigns:get_all") &&
          link("campaigns.all", t.T("menu.allCampaigns"), "/_/admin/campaigns"),
        can("campaigns:manage", "campaigns:manage_all") &&
          link("campaigns.new", t.T("globals.buttons.createNew"), "/_/admin/campaigns/new"),
        can("media:get", "media:manage") &&
          link("campaigns.media", t.T("globals.terms.media"), "/_/admin/campaigns/media"),
        can("templates:get") &&
          link("campaigns.templates", t.T("globals.terms.templates"), "/_/admin/templates"),
        can("campaigns:get_analytics") &&
          link(
            "campaigns.analytics",
            t.T("globals.terms.analytics"),
            "/_/admin/campaigns/analytics",
          ),
      ]),
    );
  }
  if (can("sequences:get")) {
    items.push(
      group("sequences", "activity", t.T("globals.terms.sequences"), [
        link("sequences.all", t.T("menu.allSequences"), "/_/admin/sequences"),
        link(
          "sequences.enrollments",
          t.T("sequences.enrollments"),
          "/_/admin/sequences/enrollments",
        ),
      ]),
    );
  }
  if (can("sends:get")) {
    // The send log has its own icon: the dashboard keeps the grid (B127).
    items.push({ ...link("sends.all", t.T("sends.title"), "/_/admin/sends"), icon: "mail" });
  }
  if (can("bounces:get") && !options.listRole) {
    items.push({
      ...link("deliverability", "Deliverability", "/_/admin/deliverability"),
      icon: "bar-chart-2",
    });
  }
  if (can("users:get", "users:manage", "roles:get", "roles:manage")) {
    items.push(
      group("users", "users", t.T("globals.terms.users"), [
        can("users:get") && link("users.users", t.T("globals.terms.users"), "/_/admin/users"),
        can("roles:get") &&
          link("users.user-roles", t.T("users.userRoles"), "/_/admin/users/roles"),
        can("roles:get") &&
          link("users.list-roles", t.T("users.listRoles"), "/_/admin/users/roles/lists"),
      ]),
    );
  }
  if (can("settings:get", "settings:manage", "settings:maintain")) {
    items.push(
      group("settings", "settings", t.T("globals.terms.settings"), [
        can("settings:get") &&
          link("settings.all", t.T("globals.terms.settings"), "/_/admin/settings"),
        can("settings:get") &&
          link("settings.logs", t.T("globals.terms.logs"), "/_/admin/settings/logs"),
        options.sources &&
          can("settings:manage") &&
          link(
            "settings.source-retries",
            t.T("sources.retries.title"),
            "/_/admin/settings/source-retries",
          ),
        can("settings:maintain") &&
          link(
            "settings.maintenance",
            t.T("globals.terms.maintenance"),
            "/_/admin/settings/maintenance",
          ),
      ]),
    );
  }
  return items;
}
