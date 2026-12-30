// Adapted from listmonk static/admin/views/base.html and partials/sidebar.html at 6fcd95f.
import { Icon } from "@/admin/layout/icon";
import { must } from "@/invariant";
import type { Translation } from "@/i18n/i18n";
import { raw, render } from "@/jsx/render";
import type { Child } from "@/jsx/render";

export type JSONValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<JSONValue>
  | { readonly [name: string]: JSONValue };
export interface NavigationLink {
  readonly label: string;
  readonly href: string;
  readonly current?: boolean;
  /** A plain link's own icon (B127); a link without one shows the grid. */
  readonly icon?: string;
}
/** A collapsible sidebar group; a plain link stays one row. */
export interface NavigationGroup {
  readonly label: string;
  readonly icon: string;
  readonly open: boolean;
  readonly links: ReadonlyArray<NavigationLink>;
}
/** The header's project switcher (B143a, D157): links to the instance host's handoff. */
export interface ProjectSwitcher {
  /** This project's name. */
  readonly name: string;
  readonly projects: ReadonlyArray<{
    readonly name: string;
    readonly href: string;
    readonly current: boolean;
  }>;
  /** The instance Projects page. */
  readonly instance: string;
}
/** Feature rail settings target and active state when showInbox is true. */
export interface AdminRail {
  readonly settingsHref?: string;
  readonly settingsActive?: boolean;
}
export interface AdminShellProps {
  readonly title: string;
  readonly siteName: string;
  readonly assetVersion: string;
  readonly i18n: Translation;
  readonly translationKeys?: ReadonlyArray<string>;
  readonly config: Readonly<Record<string, JSONValue>>;
  readonly navigation?: ReadonlyArray<NavigationLink | NavigationGroup>;
  readonly profile?: { readonly name: string };
  /** The project name and switcher, for the instance admin's copy only. */
  readonly switcher?: ProjectSwitcher;
  readonly faviconUrl?: string;
  /** Module under /_/admin/static/js/views, without its extension. */
  readonly script?: string;
  /** Load appearance.admin.custom_css and custom_js: signed-in pages only, as upstream. */
  readonly customAssets?: boolean;
  readonly showInbox?: boolean;
  readonly rail?: AdminRail;
  /** Why nothing is being sent (D67), on every signed-in page while it holds. */
  readonly hold?: string;
  /** The page alone, for an iframe: no sidebar or top bar, as upstream's media fragment. */
  readonly bare?: boolean;
  readonly children?: Child;
}

function scriptJSON(value: JSONValue): string {
  const seen = new Set<object>();
  function validate(item: JSONValue): void {
    if (item === null || typeof item === "string" || typeof item === "boolean") {
      return;
    }
    if (typeof item === "number" && Number.isFinite(item)) {
      return;
    }
    if (typeof item !== "object" || seen.has(item)) {
      throw new TypeError("Invalid bootstrap JSON");
    }
    if (
      !Array.isArray(item) &&
      Object.getPrototypeOf(item) !== Object.prototype &&
      Object.getPrototypeOf(item) !== null
    ) {
      throw new TypeError("Invalid bootstrap JSON");
    }
    seen.add(item);
    for (const child of Object.values<JSONValue>(item)) {
      validate(child);
    }
    seen.delete(item);
  }
  validate(value);
  return JSON.stringify(value).replaceAll(
    /[<>&\u2028\u2029]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
function localLink(value: string): string {
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    Array.from(value).some(
      (character) =>
        character === "\\" || character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127,
    ) ||
    /%(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(value)
  ) {
    throw new TypeError("Navigation must use a local URL");
  }
  return value;
}
/** cmd/avatar.go makeInitials. */
function initials(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) {
    return "?";
  }
  const [first, second] = words.map((word) => Array.from(word));
  const head = must(first, "name word");
  return (must(head[0], "name initial") + (second?.[0] ?? head[1] ?? "")).toUpperCase();
}
function Link({ item, icon }: { item: NavigationLink; icon?: string }) {
  return (
    <a href={localLink(item.href)} {...(item.current ? { "aria-current": "page" } : {})}>
      {icon ? <Icon name={icon} /> : null}
      {icon ? " " : null}
      {item.label}
    </a>
  );
}
function Navigation({ items }: { items: ReadonlyArray<NavigationLink | NavigationGroup> }) {
  return (
    <nav>
      <ul>
        {items.map((item) =>
          "links" in item ? (
            <li>
              <details open={item.open} name="sidebar-nav">
                <summary>
                  <Icon name={item.icon} /> {item.label}
                </summary>
                <ul>
                  {item.links.map((link) => (
                    <li>
                      <Link item={link} />
                    </li>
                  ))}
                </ul>
              </details>
            </li>
          ) : (
            <li>
              <Link item={item} icon={item.icon ?? "grid"} />
            </li>
          ),
        )}
      </ul>
    </nav>
  );
}
/** The project's name and a menu of every project, each opened through the handoff. */
function Switcher({ switcher }: { switcher: ProjectSwitcher }) {
  return (
    <ot-dropdown class="project-switcher" data-testid="project-switcher">
      <button
        popovertarget="project-menu"
        type="button"
        class="ghost small"
        data-testid="project-switcher-button"
        aria-label={`Switch project (${switcher.name})`}
      >
        <Icon name="grid" /> <span data-testid="project-name">{switcher.name}</span>
      </button>
      <menu popover="" id="project-menu">
        {switcher.projects.map((project) => (
          <a
            href={project.href}
            role="menuitem"
            class="button ghost"
            {...(project.current ? { "aria-current": "true" } : {})}
          >
            {project.name}
          </a>
        ))}
        <hr />
        <a href={switcher.instance} role="menuitem" class="button ghost">
          <Icon name="settings" /> Projects
        </a>
      </menu>
    </ot-dropdown>
  );
}
const themeModes = [
  ["auto", "monitor", "globals.terms.system"],
  ["light", "sun", "globals.terms.light"],
  ["dark", "moon", "globals.terms.dark"],
] as const;

/** Unified left desktop / bottom mobile feature rail shared with Inbox. */
function AppRail({
  switcher,
  rail,
}: {
  switcher?: ProjectSwitcher | undefined;
  rail?: AdminRail | undefined;
}) {
  const settingsActive = Boolean(rail?.settingsHref && rail?.settingsActive);
  return (
    <nav class="app-rail" aria-label="Applications">
      <a href="/_/inbox">
        <Icon name="inbox" />
        <span>Inbox</span>
      </a>
      <a href="/_/admin" {...(!settingsActive ? { "aria-current": "page" } : {})}>
        <Icon name="grid" />
        <span>Admin</span>
      </a>
      {switcher ? (
        <a href={switcher.instance}>
          <Icon name="layers" />
          <span>Projects</span>
        </a>
      ) : null}
      {rail?.settingsHref ? (
        <a
          href={localLink(rail.settingsHref)}
          {...(settingsActive ? { "aria-current": "page" } : {})}
        >
          <Icon name="settings" />
          <span>Settings</span>
        </a>
      ) : null}
    </nav>
  );
}

/** The sidebar and top bar around a page's content. */
function Chrome(props: AdminShellProps) {
  const { siteName, assetVersion, i18n, navigation, profile, children } = props;
  const base = `/_/admin/static`;
  return (
    <div id="app" data-sidebar-layout="" {...(props.showInbox ? { class: "has-app-rail" } : {})}>
      {props.showInbox ? <AppRail switcher={props.switcher} rail={props.rail} /> : null}
      <aside data-sidebar="">
        <header class="sidebar-branding">
          <a href="/_/admin">
            <img src={`${base}/logo.svg?v=${assetVersion}`} alt={siteName} />
          </a>
        </header>
        {navigation && <Navigation items={navigation} />}
      </aside>
      <main>
        <header class="main-bar">
          <div class="mobile-branding">
            <button
              data-sidebar-toggle=""
              type="button"
              aria-label="Toggle sidebar menu"
              class="small"
            >
              <Icon name="menu" />
            </button>
            <a href="/_/admin">
              <img src={`${base}/favicon.png?v=${assetVersion}`} alt={siteName} />
            </a>
          </div>
          {props.switcher ? <Switcher switcher={props.switcher} /> : null}
          {profile && (
            <ot-dropdown>
              <button
                popovertarget="user-menu"
                type="button"
                class="user-nav-button ghost small user-trigger"
              >
                <span class="avatar">
                  <span class="avatar-icon avatar-user">
                    <span class="avatar-initials" aria-hidden="true">
                      {initials(profile.name)}
                    </span>
                  </span>
                  <span class="avatar-label user-label">{profile.name}</span>
                </span>
              </button>
              <menu popover="" id="user-menu">
                <a href="/_/admin/user/profile" role="menuitem" class="button ghost">
                  <Icon name="user" /> {i18n.T("globals.terms.profile")}
                </a>
                <button
                  type="button"
                  role="menuitem"
                  class="ghost"
                  {...{ "@click": "onLogout('/_/admin/login')" }}
                >
                  <Icon name="log-out" /> {i18n.T("globals.buttons.logout")}
                </button>
                <hr />
                <div class="theme-switch" role="group" aria-label="Theme">
                  {themeModes.map(([mode, icon, label]) => (
                    <button
                      type="button"
                      class="ghost small"
                      title={i18n.T(label)}
                      {...{
                        "@click": `setTheme('${mode}')`,
                        ":class": `{ 'is-active': theme === '${mode}' }`,
                        ":aria-pressed": `theme === '${mode}'`,
                      }}
                    >
                      <Icon name={icon} />
                    </button>
                  ))}
                </div>
              </menu>
            </ot-dropdown>
          )}
        </header>
        {props.hold ? (
          <div role="alert" data-variant="danger" data-testid="restore-hold">
            {props.hold}
          </div>
        ) : null}
        <div class="container">{children}</div>
      </main>
    </div>
  );
}
function AdminShell(props: AdminShellProps) {
  const { title, siteName, assetVersion, i18n, config, children } = props;
  const { faviconUrl, script, customAssets } = props;
  if (script !== undefined && !/^[a-z][a-z0-9-]*$/.test(script)) {
    throw new TypeError("Invalid view script");
  }
  if (!/^[a-f0-9]{10}$/.test(assetVersion)) {
    throw new TypeError("Invalid asset version");
  }
  const keys = new Set([
    "globals.buttons.ok",
    "globals.buttons.cancel",
    "globals.messages.confirm",
    ...(props.translationKeys ?? []),
  ]);
  const translations = Object.fromEntries([...keys].map((key) => [key, i18n.T(key)]));
  const bootstrap = scriptJSON({ i18n: translations, config });
  const base = `/_/admin/static`;
  return (
    <html>
      <head>
        <meta http-equiv="Content-Type" content="text/html; charset=utf-8" />
        <title>
          {title} - {siteName}
        </title>
        <meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1" />
        <meta name="color-scheme" content="light dark" />
        {/* Data, not script: js/boot.js reads it, as the policy allows no inline code. */}
        <script id="admin-bootstrap" type="application/json">
          {raw(bootstrap)}
        </script>
        <script src={`${base}/js/boot.js?v=${assetVersion}`}></script>
        <link
          rel="preload"
          href={`${base}/fonts/Geist-Variable.woff2`}
          as="font"
          type="font/woff2"
          crossorigin="anonymous"
        />
        <link href={`${base}/oat.min.css?v=${assetVersion}`} rel="stylesheet" type="text/css" />
        {props.showInbox && (
          <link href={`${base}/app-rail.css?v=${assetVersion}`} rel="stylesheet" />
        )}
        <link href={`${base}/style.css?v=${assetVersion}`} rel="stylesheet" type="text/css" />
        {customAssets ? (
          <link href={`/_/admin/custom.css?v=${assetVersion}`} rel="stylesheet" type="text/css" />
        ) : null}
        {faviconUrl ? (
          <link href={faviconUrl} rel="icon" type="image/x-icon" />
        ) : (
          <link href={`${base}/favicon.png?v=${assetVersion}`} rel="icon" type="image/png" />
        )}
      </head>
      <body x-data="adminApp" {...(props.bare ? { class: "media-fragment" } : {})}>
        {props.bare ? <div class="container">{children}</div> : <Chrome {...props} />}
        <template id="session-dialog-template">
          <dialog class="confirm-dialog session-dialog" aria-labelledby="session-title">
            <div class="dialog-card content">
              <section class="dialog-body">
                <h2 id="session-title" class="text-4">
                  Sign in to resume editing
                </h2>
                <p>
                  Your changes are still in this tab. Sign in with the same account in another tab,
                  then come back here.
                </p>
                <p role="alert" hidden>
                  Couldn’t confirm access to this page. Please try again.
                </p>
              </section>
              <footer class="dialog-foot">
                <button type="button" class="outline">
                  Resume editing
                </button>
                <a class="button" target="_blank" rel="noreferrer">
                  Sign in
                </a>
              </footer>
            </div>
          </dialog>
        </template>
        <template id="confirm-dialog-template">
          <dialog class="confirm-dialog">
            <div class="dialog-card content">
              <section class="dialog-body">
                <div data-field="">
                  <p data-confirm-message=""></p>
                </div>
              </section>
              <footer class="dialog-foot align-right">
                <button type="button" autofocus data-variant="primary" data-confirm-ok="">
                  {i18n.T("globals.buttons.ok")}
                </button>
                <button type="button" class="outline" data-confirm-cancel="">
                  {i18n.T("globals.buttons.cancel")}
                </button>
              </footer>
            </div>
          </dialog>
        </template>
        {script ? (
          <script
            type="module"
            src={`${base}/js/views/${script}.js?v=${assetVersion}`}
            defer
          ></script>
        ) : null}
        <script type="module" src={`${base}/js/main.js?v=${assetVersion}`} defer></script>
        {customAssets ? <script src={`/_/admin/custom.js?v=${assetVersion}`} defer></script> : null}
      </body>
    </html>
  );
}
export function renderAdminShell(props: AdminShellProps): string {
  return `<!DOCTYPE html>${render(<AdminShell {...props} />)}`;
}
