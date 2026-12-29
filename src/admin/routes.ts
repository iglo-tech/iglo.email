// Route registration adapted from listmonk cmd/handlers.go at 6fcd95f.
//
// To add a view: write src/admin/views/<name>.tsx exporting an AdminView, then give it one
// `page` line below with upstream's path and permissions (any one of them is enough). A module in
// assets/admin/js/views/<name>.js is built by itself and loaded by returning `script: "<name>"`
// from the view.
import { createAdminPages } from "@/admin/page";
import type { AdminSite, AdminView } from "@/admin/page";
import { createPasswordReset } from "@/admin/password-reset";
import type { ResetDeps } from "@/admin/password-reset";
import { adminPolicyHeader } from "@/admin/policy";
import { analyticsView } from "@/admin/views/analytics";
import { bouncesView } from "@/admin/views/bounces";
import { deliverabilityView } from "@/admin/views/deliverability";
import { addressRulesView } from "@/admin/views/address-rules";
import { campaignView, newCampaignView } from "@/admin/views/campaign";
import { campaignsView } from "@/admin/views/campaigns";
import { dashboardView } from "@/admin/views/dashboard";
import { enrollmentsView, enrollmentView } from "@/admin/views/enrollments";
import { formsView } from "@/admin/views/forms";
import { importView } from "@/admin/views/import";
import { listView, newListView } from "@/admin/views/list";
import { listsView } from "@/admin/views/lists";
import { logsView } from "@/admin/views/logs";
import { maintenanceView } from "@/admin/views/maintenance";
import { mediaFragmentView, mediaView } from "@/admin/views/media";
import { profileView } from "@/admin/views/profile";
import { listRoleView, userRoleView } from "@/admin/views/role";
import { rolesView } from "@/admin/views/roles";
import { editSequenceView, newSequenceView } from "@/admin/views/sequence";
import { sendsView } from "@/admin/views/sends";
import { sequencesView } from "@/admin/views/sequences";
import { settingsView } from "@/admin/views/settings";
import { sourceRetriesView } from "@/admin/views/source-retries";
import { newSubscriberView, subscriberView } from "@/admin/views/subscriber";
import { subscribersView } from "@/admin/views/subscribers";
import { editTemplateView, newTemplateView } from "@/admin/views/template";
import { templatesView } from "@/admin/views/templates";
import { userView } from "@/admin/views/user";
import { usersView } from "@/admin/views/users";
import type { Roles } from "@/roles/roles";
import { HttpError } from "@/server/response";
import { registerOperatorPage } from "@/server/operator";
import type { Router } from "@/server/router";
import { hasID } from "@/server/validation";

export interface AdminDeps extends ResetDeps {
  roles: Roles;
  site: () => AdminSite;
}

/** The hasID middleware inside adminPage, so its 400 is the admin error page. */
const checkedID =
  (view: AdminView): AdminView =>
  async (request) => {
    await hasID(request.context, async () => new Response());
    return view(request);
  };

// Appearance settings as authored: only pages behind this session check load them.
const custom =
  (type: string, value: (site: AdminSite) => string): AdminView =>
  ({ site: current }) =>
    new Response(value(current), {
      headers: { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store" },
    });
export function registerAdminRoutes(router: Router, deps: AdminDeps): void {
  const { auth, roles, site } = deps;
  const { adminPage } = createAdminPages({ auth, roles, site });
  router.use(adminPolicyHeader(site));
  const page = (path: string, view: AdminView, ...permissions: Array<string>) =>
    registerOperatorPage(router, path, adminPage(view, ...permissions));
  const withID = (path: string, view: AdminView, ...permissions: Array<string>) =>
    page(path, checkedID(view), ...permissions);

  // Appearance settings as authored: only pages behind this session check load them.
  router.route(
    "GET",
    "/_/admin/custom.css",
    adminPage(custom("text/css", (current) => current.customCss)),
  );
  router.route(
    "GET",
    "/_/admin/custom.js",
    adminPage(custom("application/javascript", (current) => current.customJs)),
  );
  page("/_/admin", dashboardView);
  page("/_/admin/user/profile", profileView);

  page("/_/admin/lists", listsView);
  page("/_/admin/lists/new", newListView, "lists:manage_all");
  withID("/_/admin/lists/:id", listView("list"));
  withID("/_/admin/lists/:id/edit", listView("edit"));

  page("/_/admin/lists/analytics", analyticsView("lists"));
  page("/_/admin/lists/forms", formsView);
  const anySubscribers = ["subscribers:get_all", "subscribers:get"];
  page("/_/admin/subscribers", subscribersView, ...anySubscribers);
  page("/_/admin/subscribers/new", newSubscriberView, "subscribers:manage");
  withID("/_/admin/subscribers/lists/:id", subscribersView, ...anySubscribers);
  withID("/_/admin/subscribers/:id", subscriberView("activity"), ...anySubscribers);
  withID("/_/admin/subscribers/:id/edit", subscriberView("edit"), ...anySubscribers);
  withID("/_/admin/subscribers/:id/lists", subscriberView("lists"), ...anySubscribers);
  withID("/_/admin/subscribers/:id/bounces", subscriberView("bounces"), ...anySubscribers);
  withID("/_/admin/subscribers/:id/events", subscriberView("events"), ...anySubscribers);
  withID("/_/admin/subscribers/:id/enrollments", subscriberView("enrollments"), ...anySubscribers);
  withID("/_/admin/subscribers/:id/sends", subscriberView("sends"), ...anySubscribers);
  page("/_/admin/subscribers/import", importView, "subscribers:import");
  page("/_/admin/subscribers/bounces", bouncesView, "bounces:get");
  page("/_/admin/subscribers/address-rules", addressRulesView, "address_rules:get");
  const anyCampaigns = ["campaigns:get_all", "campaigns:get"];
  page("/_/admin/campaigns", campaignsView, ...anyCampaigns);
  page("/_/admin/campaigns/new", newCampaignView, "campaigns:manage_all", "campaigns:manage");
  withID("/_/admin/campaigns/:id", campaignView, ...anyCampaigns);
  withID("/_/admin/campaigns/:id/:tab", campaignView, ...anyCampaigns);
  page("/_/admin/campaigns/media", mediaView, "media:get");
  page("/_/admin/campaigns/media/fragment", mediaFragmentView, "media:get");
  page("/_/admin/campaigns/analytics", analyticsView("campaigns"), "campaigns:get_analytics");
  page("/_/admin/templates", templatesView, "templates:get");
  page("/_/admin/templates/new", newTemplateView, "templates:manage");
  withID("/_/admin/templates/:id", editTemplateView, "templates:get");
  page("/_/admin/sends", sendsView, "sends:get");
  page("/_/admin/deliverability", deliverabilityView, "bounces:get");
  page("/_/admin/sequences", sequencesView, "sequences:get");
  page("/_/admin/sequences/new", newSequenceView, "sequences:manage");
  page("/_/admin/sequences/enrollments", enrollmentsView, "sequences:get");
  withID("/_/admin/sequences/enrollments/:id", enrollmentView, "sequences:get");
  withID("/_/admin/sequences/:id", editSequenceView, "sequences:get");
  page("/_/admin/users", usersView(roles), "users:get");
  page("/_/admin/users/new", userView(roles, true), "users:manage");
  page("/_/admin/users/roles", rolesView("user"), "roles:get");
  page("/_/admin/users/roles/new", userRoleView(roles, true), "roles:manage");
  page("/_/admin/users/roles/lists", rolesView("list"), "roles:get");
  page("/_/admin/users/roles/lists/new", listRoleView(roles, true), "roles:manage");
  withID("/_/admin/users/roles/lists/:id", listRoleView(roles, false), "roles:get");
  withID("/_/admin/users/roles/:id", userRoleView(roles, false), "roles:get");
  withID("/_/admin/users/:id", userView(roles, false), "users:get");
  page("/_/admin/settings", settingsView, "settings:get");
  page("/_/admin/settings/logs", logsView, "settings:get");
  page("/_/admin/settings/source-retries", sourceRetriesView, "settings:manage");
  page("/_/admin/settings/maintenance", maintenanceView, "settings:maintain");

  const reset = createPasswordReset(deps);
  registerOperatorPage(router, "/_/admin/forgot", reset.getForgot);
  router.route("POST", "/_/admin/forgot", reset.postForgot);
  registerOperatorPage(router, "/_/admin/reset", reset.getReset);
  router.route("POST", "/_/admin/reset", reset.postReset);

  router.notFound(
    "/_/admin/",
    adminPage(() => {
      throw new HttpError(404, "404 page not found");
    }),
  );
}
