// Adapted from listmonk cmd/views.go (adminView, adminPage, renderAdminError) and
// static/admin/views/message.html at 6fcd95f. A view is one function from a checked request to
// a page; see src/admin/routes.ts for how one is added.
import { STATUS_CODES } from "node:http";
import { renderAdminShell } from "@/admin/layout/shell";
import type { JSONValue, ProjectSwitcher } from "@/admin/layout/shell";
import { sidebar } from "@/admin/layout/sidebar";
import { adminPolicy } from "@/admin/policy";
import { render } from "@/jsx/render";
import type { Child } from "@/jsx/render";
import type { Roles } from "@/roles/roles";
import { restoreHold } from "@/settings/hold";
import { assetVersion } from "@/server/asset-manifest";
import type { Handler, RequestContext } from "@/server/context";
import { HttpError } from "@/server/response";
import { operatorPage, pageRedirect } from "@/server/operator";
import type { Authentication } from "@/users/auth";
import type { Identity } from "@/users/models";

/** The settings every admin page reads for each request. */
export interface AdminSite {
  readonly siteName: string;
  readonly faviconUrl: string;
  readonly rootUrl: string;
  /** The brand font is a Google Fonts family, so the sign-in pages may load it (B129, D127). */
  readonly googleFonts?: boolean;
  readonly cacheSlowQueries: boolean;
  readonly disableTracking: boolean;
  readonly individualTracking: boolean;
  /** The configured from addresses, the default first. */
  readonly fromEmails: ReadonlyArray<string>;
  readonly messengers: ReadonlyArray<string>;
  /** app.enable_public_subscription_page. */
  readonly publicSubscription: boolean;
  /** security.trusted_urls: where a public form may send a subscriber afterwards. */
  readonly trustedUrls: ReadonlyArray<string>;
  /** security.captcha: the active provider and the hCaptcha site key, for the forms snippet. */
  readonly captcha: { readonly provider: "" | "altcha" | "hcaptcha"; readonly key: string };
  /** appearance.admin.*: what /_/admin/custom.css and /_/admin/custom.js answer. */
  readonly customCss: string;
  readonly customJs: string;
  /** D188: the instance's sources module is on: the Settings page shows the source tab. */
  readonly sourcesEnabled?: boolean;
  readonly inboxEnabled?: boolean;
  /** The instance host's root URL, for the Settings page's link to the instance settings (B139). */
  readonly instanceUrl?: string;
  /** This project's slug and every served project, for the admin's switcher (B143a, D157). */
  readonly switcher?:
    | {
        readonly current: string;
        readonly projects: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
      }
    | undefined;
}

/**
 * The header's project switcher, for the admin's copy only: the one account in every project.
 * Each link opens its project through the instance host's handoff (B140).
 */
function switcherFor(identity: Identity, site: AdminSite): ProjectSwitcher | undefined {
  const { switcher, instanceUrl } = site;
  if (identity.user.admin_copy !== 1n || !switcher || !instanceUrl) {
    return undefined;
  }
  const base = instanceUrl.replace(/\/+$/, "");
  const current = switcher.projects.find((project) => project.slug === switcher.current);
  return {
    name: current?.name ?? switcher.current,
    projects: switcher.projects.map((project) => ({
      name: project.name,
      href: `${base}/_/admin/instance/open/${encodeURIComponent(project.slug)}?next=%2F_%2Fadmin`,
      current: project.slug === switcher.current,
    })),
    instance: `${base}/_/admin/instance/projects`,
  };
}
export interface AdminPage {
  readonly title: string;
  /** Selects the sidebar entry: `dashboard`, or `<group>.<entry>` as upstream. */
  readonly pageId: string;
  readonly body: Child;
  readonly status?: number;
  /** Module under assets/admin/js/views, without its extension. */
  readonly script?: string;
  /** Keys that module reads through `i18n.t`. */
  readonly translationKeys?: ReadonlyArray<string>;
  /** Added to `window._LM_CONFIG` for that module. */
  readonly config?: Readonly<Record<string, JSONValue>>;
  /** Without the sidebar and top bar, for an iframe. */
  readonly bare?: boolean;
  /** This response may load remote images: the operator asked for them on this request. */
  readonly remoteImages?: boolean;
}
export interface AdminRequest {
  readonly context: RequestContext;
  readonly identity: Identity;
  readonly site: AdminSite;
  /** True for any of the permissions; a trailing `*` matches a prefix, as upstream's `Can`. */
  can: (...permissions: Array<string>) => boolean;
  /** The lists this user holds a list permission on. */
  listScope: (permission: "list:get" | "list:manage") => { all: boolean; ids: Array<bigint> };
}
/** A view answers with a page, or a Response for what is not one (a redirect). */
export type AdminView = (
  request: AdminRequest,
) => AdminPage | Response | Promise<AdminPage | Response>;

const htmlHeaders = { "Content-Type": "text/html; charset=UTF-8", "Cache-Control": "no-store" };

function adminMessage(status: number, title: string, description: string, home: string): Response {
  const base = "/_/admin/static";
  const body = render(
    <html>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title}</title>
        <meta name="color-scheme" content="light dark" />
        <link href={`${base}/oat.min.css?v=${assetVersion}`} rel="stylesheet" type="text/css" />
        <link href={`${base}/style.css?v=${assetVersion}`} rel="stylesheet" type="text/css" />
      </head>
      <body>
        <main class="container mt-8">
          <div class="row">
            <article class="card col-6 offset-3">
              <header>
                <h1>{title}</h1>
              </header>
              <div>{description}</div>
              <footer class="mt-6">
                <a class="button" href="/_/admin">
                  ← {home}
                </a>
              </footer>
            </article>
          </div>
        </main>
      </body>
    </html>,
  );
  return new Response(`<!DOCTYPE html>${body}`, { status, headers: htmlHeaders });
}

/** renderAdminError. */
const failure = (context: RequestContext, error: unknown): Response => {
  const known = error instanceof HttpError;
  if (!known) {
    context.app.logger.error(error);
  }
  const status = known ? error.status : 500;
  if (context.request.method === "HEAD") {
    return new Response(null, { status });
  }
  const message = (known && error.message) || STATUS_CODES[status] || "";
  const home = context.app.i18n.T("globals.terms.dashboard");
  return adminMessage(status, "Error", message, home);
};
export function createAdminPages(deps: {
  auth: Authentication;
  roles: Roles;
  site: () => AdminSite;
}) {
  const { auth, roles, site } = deps;
  const has = (identity: Identity, permissions: Array<string>) =>
    permissions.some((permission) =>
      permission.endsWith("*")
        ? identity.role.id === 1n ||
          identity.role.permissions.some((held) => held.startsWith(permission.slice(0, -1)))
        : roles.can(identity.role, permission),
    );
  /**
   * adminPage: the session check, then the optional permission check (any one of them), then the
   * view. A page request without a session goes to login and comes back afterwards.
   */
  const adminPage =
    (view: AdminView, ...permissions: Array<string>): Handler =>
    async (context) => {
      let identity: Identity;
      try {
        identity = auth.authorize(context);
      } catch (error) {
        if (!(error instanceof HttpError)) {
          throw error;
        }
        const next = context.url.pathname + context.url.search;
        const handoff = operatorPage(context.url.pathname)
          ? auth.instanceHandoff(context.request, next)
          : undefined;
        return pageRedirect(handoff ?? `/_/admin/login?${new URLSearchParams({ next })}`, 307);
      }
      context.identity = identity;
      // A paused form may belong to a different project user after a new login.
      // This precondition can only refuse a page the normal session check already accepted.
      const operator = String(identity.user.id);
      const expected = context.request.headers.get("X-Iglo-Email-Page-User");
      if (context.request.method === "HEAD" && expected !== null && expected !== operator) {
        return new Response(null, { status: 412, headers: { "Cache-Control": "no-store" } });
      }
      const i18n = context.app.i18n;
      try {
        if (permissions.length && !has(identity, permissions)) {
          throw new HttpError(
            403,
            i18n.Ts("globals.messages.permissionDenied", "name", permissions.join(", ")),
          );
        }
        const can = (...wanted: Array<string>) => has(identity, wanted);
        const current = site();
        const listScope: AdminRequest["listScope"] = (permission) =>
          roles.listScope(identity.role, identity.user.list_role_id, permission);
        const page = await view({ context, identity, site: current, can, listScope });
        if (page instanceof Response) {
          return page;
        }
        const hold = restoreHold(context.app.db);
        const switcher = switcherFor(identity, current);
        const html = renderAdminShell({
          title: page.title,
          siteName: current.siteName,
          assetVersion,
          i18n,
          ...(page.translationKeys ? { translationKeys: page.translationKeys } : {}),
          config: { root_url: current.rootUrl, ...page.config, operator_id: operator },
          navigation: sidebar(page.pageId, i18n, can, context.app.clock.now(), {
            sources: current.sourcesEnabled === true,
            listRole: identity.user.list_role_id !== null,
          }),
          profile: { name: identity.user.username },
          ...(switcher ? { switcher } : {}),
          customAssets: true,
          ...(current.faviconUrl ? { faviconUrl: current.faviconUrl } : {}),
          ...(page.script ? { script: page.script } : {}),
          ...(page.bare ? { bare: true } : {}),
          ...(hold ? { hold: hold.reason } : {}),
          showInbox: !!switcher && current.inboxEnabled === true,
          rail: {
            ...(can("settings:get") ? { settingsHref: "/_/admin/settings" } : {}),
            settingsActive: page.pageId === "settings" || page.pageId.startsWith("settings."),
          },
          children: page.body,
        });
        return new Response(html, {
          status: page.status ?? 200,
          headers: {
            ...htmlHeaders,
            ...(page.remoteImages
              ? {
                  "Content-Security-Policy": adminPolicy({
                    origins: [current.rootUrl, current.faviconUrl],
                    remoteImages: true,
                  }),
                }
              : {}),
          },
        });
      } catch (error) {
        return failure(context, error);
      }
    };
  return { adminPage };
}
