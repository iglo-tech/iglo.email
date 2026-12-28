// Adapted from listmonk cmd/auth.go, internal/utils/utils.go and static/public/templates/login.html at 6fcd95f.
import { posix } from "node:path";
import { render } from "@/jsx/render";
import { PublicShell } from "@/public/layout";
import type { PageSite } from "@/public/layout";
import { assetVersion } from "@/server/asset-manifest";
import type { Handler, RequestContext } from "@/server/context";
import { HttpError } from "@/server/response";
import { loginFormAction, operatorPage, pageRedirect } from "@/server/operator";
import { strHasLen } from "@/server/validation";
import type { Authentication } from "@/users/auth";
import { readBody } from "@/users/input";
import { validPassword } from "@/users/password";

function unsafeCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 || character === "\\";
  });
}

function sanitizeNext(value: string): string {
  const text = value.trim();
  if (!text || unsafeCharacters(text)) {
    return "/";
  }
  try {
    // Reject against the original decoded path: WHATWG URL parsing resolves
    // dot segments. Discard only scheme, authority, query and fragment here;
    // URL below still validates and selects the final local destination.
    const rawPath =
      text
        .replace(/^[a-z][a-z\d+.-]*:/i, "")
        .replace(/^\/\/[^/?#]*/, "")
        .split(/[?#]/, 1)[0] ?? "";
    const original = decodeURIComponent(rawPath);
    if (original.includes("..") || unsafeCharacters(original)) {
      return "/";
    }
    const url = new URL(text, "http://login.invalid/");
    const decoded = decodeURIComponent(url.pathname);
    if (decoded.includes("..") || unsafeCharacters(decoded)) {
      return "/";
    }
    const path = posix.normalize(decoded).replace(/\/+$/, "") || "/";
    // Clean the decoded path as upstream does, then preserve path delimiters
    // while escaping segment contents for a single, safe Location interpretation.
    if (!path.startsWith("/") || path.startsWith("//")) {
      return "/";
    }
    if (path === "/_/admin/login" || path === "/_/admin/login/twofa") {
      return "/_/admin";
    }
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    // Keep filters, tabs and nested handoff targets on UI links. Other destinations
    // retain listmonk's path-only contract.
    return operatorPage(encoded) ? encoded + url.search + url.hash : encoded;
  } catch {
    return "/";
  }
}

function loginNext(value: string | null): string {
  const next = sanitizeNext(value ?? "");
  return next === "/" ? "/_/admin" : next;
}

function expiredChallenge(next: string): Response {
  const path = next.split(/[?#]/, 1)[0] ?? "";
  return pageRedirect(operatorPage(path) ? next : "/_/admin");
}

function page(
  context: RequestContext,
  auth: Authentication,
  site: PageSite,
  next: string,
  message = "",
): Response {
  const nonce = auth.nonce(context.request);
  const i18n = context.app.i18n;
  const title = i18n.T("globals.buttons.login");
  const body = render(
    <PublicShell title={title} site={site} assetVersion={assetVersion} customAssets={false}>
      <section class="login">
        <h2>{title}</h2>
        {/* D26 installs no first-account form; a fresh install says how to provision instead. */}
        {auth.provisioned() ? null : <p>{i18n.T("users.firstTimeProvision")}</p>}
        <form method="post" action={loginFormAction("/_/admin/login", next)} class="form">
          <div>
            <input type="hidden" name="nonce" value={nonce.value} />
            <input type="hidden" name="next" value={next === "/" ? "/_/admin" : next} />
            <p>
              <label for="username">{i18n.T("globals.fields.username")}</label>
              <input id="username" type="text" name="username" autofocus required minlength="3" />
            </p>
            <p>
              <label for="password">{i18n.T("globals.fields.password")}</label>
              <input id="password" type="password" name="password" required minlength="8" />
            </p>
            {message ? (
              <p>
                <span class="error">{message}</span>
              </p>
            ) : null}
            <p class="submit">
              <button class="button" type="submit">
                {title}
              </button>
            </p>
          </div>
        </form>
        <p class="center small">
          <a href="/_/admin/forgot">{i18n.T("users.forgotPassword")}</a>
        </p>
      </section>
    </PublicShell>,
  );
  return new Response(`<!DOCTYPE html>${body}`, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=UTF-8",
      "Set-Cookie": nonce.cookie,
      "Cache-Control": "no-store",
    },
  });
}

/** The sign-in and two-factor pages: the site's branding, read for each request (B121). */
export function createLoginHandlers(auth: Authentication, site: () => PageSite) {
  const getLogin: Handler = (context) => {
    const target = loginNext(context.url.searchParams.get("next"));
    if (!context.request.headers.has("authorization") && auth.session(context.request)) {
      return pageRedirect(target);
    }
    const handoff = auth.instanceHandoff(context.request, target);
    return handoff ? pageRedirect(handoff) : page(context, auth, site(), target);
  };
  const postLogin: Handler = async (context) => {
    auth.limit(auth.clientAddress(context));
    auth.checkOrigin(context.request);
    if (
      context.request.headers.get("content-type")?.split(";", 1)[0]?.trim() !==
      "application/x-www-form-urlencoded"
    ) {
      throw new HttpError(415);
    }
    const fields = new URLSearchParams(await readBody(context.request));
    if (!auth.nonceValid(context.request, fields.get("nonce") ?? "")) {
      throw new HttpError(403, "invalid nonce");
    }
    const username = (fields.get("username") ?? "").trim();
    const password = fields.get("password") ?? "";
    const next = sanitizeNext(fields.get("next") ?? "");
    if (!strHasLen(username, 3, 2000)) {
      return page(
        context,
        auth,
        site(),
        next,
        context.app.i18n.Ts("globals.messages.invalidFields", "name", "username"),
      );
    }
    if (!validPassword(password)) {
      return page(
        context,
        auth,
        site(),
        next,
        context.app.i18n.Ts("globals.messages.invalidFields", "name", "password"),
      );
    }
    const session = await auth.login(username, password, (error) =>
      context.app.logger.error(error),
    );
    if (!session) {
      return page(context, auth, site(), next, context.app.i18n.T("users.invalidLogin"));
    }
    if ("token" in session) {
      const params = new URLSearchParams({ token: session.token, next });
      return new Response(null, {
        status: 302,
        headers: { Location: `/_/admin/login/twofa?${params}`, "Cache-Control": "no-store" },
      });
    }
    const headers = new Headers({ Location: next, "Cache-Control": "no-store" });
    for (const value of auth.loginCookies(context.request, session)) {
      headers.append("Set-Cookie", value);
    }
    return new Response(null, { status: 302, headers });
  };
  function twofaPage(context: RequestContext, token: string, next: string, message = ""): Response {
    const nonce = auth.nonce(context.request);
    const i18n = context.app.i18n;
    const title = i18n.T("users.twoFA");
    const body = render(
      <PublicShell title={title} site={site()} assetVersion={assetVersion} customAssets={false}>
        <section class="login">
          <h2>{title}</h2>
          <p>{i18n.T("users.totpCodeHelp")}</p>
          <form method="post" action={loginFormAction("/_/admin/login/twofa", next)} class="form">
            <input type="hidden" name="token" value={token} />
            <input type="hidden" name="next" value={next} />
            <input type="hidden" name="nonce" value={nonce.value} />
            <div>
              <p>
                <input
                  id="totp_code"
                  name="totp_code"
                  type="text"
                  autofocus
                  required
                  pattern="[0-9]{6}"
                  maxlength="6"
                  placeholder="• • • • • •"
                  aria-label={i18n.T("users.totpCode")}
                />
              </p>
              {message ? (
                <p>
                  <span class="error">{message}</span>
                </p>
              ) : null}
              <p class="submit">
                <button class="button" type="submit">
                  {i18n.T("globals.buttons.continue")}
                </button>
              </p>
            </div>
          </form>
        </section>
      </PublicShell>,
    );
    return new Response(`<!DOCTYPE html>${body}`, {
      headers: {
        "Content-Type": "text/html; charset=UTF-8",
        "Set-Cookie": nonce.cookie,
        "Cache-Control": "no-store",
      },
    });
  }
  const getTwofa: Handler = (context) => {
    const token = context.url.searchParams.get("token") ?? "";
    const next = loginNext(context.url.searchParams.get("next"));
    return auth.challengeExists(token) ? twofaPage(context, token, next) : expiredChallenge(next);
  };
  const postTwofa: Handler = async (context) => {
    auth.limit(auth.clientAddress(context));
    auth.checkOrigin(context.request);
    if (
      context.request.headers.get("content-type")?.split(";", 1)[0]?.trim() !==
      "application/x-www-form-urlencoded"
    ) {
      throw new HttpError(415);
    }
    const fields = new URLSearchParams(await readBody(context.request));
    if (!auth.nonceValid(context.request, fields.get("nonce") ?? "")) {
      throw new HttpError(403, "invalid nonce");
    }
    const token = fields.get("token") ?? "";
    const next = loginNext(fields.get("next"));
    if (!auth.challengeExists(token)) {
      return expiredChallenge(next);
    }
    const session = auth.verifyChallenge(token, (fields.get("totp_code") ?? "").trim());
    if (!session) {
      return twofaPage(context, token, next, context.app.i18n.T("globals.messages.invalidValue"));
    }
    const headers = new Headers({ Location: next, "Cache-Control": "no-store" });
    for (const value of auth.loginCookies(context.request, session)) {
      headers.append("Set-Cookie", value);
    }
    return new Response(null, { status: 302, headers });
  };
  return { getLogin, postLogin, getTwofa, postTwofa };
}
