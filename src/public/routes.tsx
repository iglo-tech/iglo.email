// Public subscriber pages and APIs, adapted from listmonk cmd/public.go, cmd/handlers.go
// (public routes, hasUUID, hasSub, noIndex, serveCustomAppearance) and
// static/public/templates (optin.html, subscription-form.html) at 6fcd95f. The captcha
// handlers (AltchaChallenge, SubscriptionForm) use @/captcha/captcha.
import type { Database } from "bun:sqlite";
import type { Captcha } from "@/captcha/captcha";
import { testSendUUID } from "@/campaigns/render";
import { writeTransaction } from "@/db/transaction";
import type { Translation } from "@/i18n/i18n";
import { render } from "@/jsx/render";
import type { ListReferences } from "@/lists/references";
import { trimSpace } from "@/lists/store";
import { publicCors } from "@/public/cors";
import { parseBool, readFields } from "@/public/form";
import type { Fields } from "@/public/form";
import { PublicShell } from "@/public/layout";
import type { SubscriberMail } from "@/public/mail";
import { must } from "@/invariant";
import { publicMessage, publicNotFound } from "@/public/message";
import type { PublicSettings } from "@/public/settings";
import { assetVersion } from "@/server/asset-manifest";
import type { Middleware, RequestContext } from "@/server/context";
import { HttpError, ok } from "@/server/response";
import type { Router } from "@/server/router";
import { allowedDomain, sanitizeEmail } from "@/subscribers/email";
import type { Verdict, VerifyOptions } from "@/validation/validator";
import type { SubscriberStore } from "@/subscribers/store";
import { customJsHeld } from "@/settings/custom-js";

export const uuidPattern =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const noIndex = { "X-Robots-Tag": "noindex" };
const stdInputMaxLen = 2000;

export interface PublicLimits {
  subscribe: Middleware;
  optin: Middleware;
}

export function registerPublicRoutes(
  router: Router,
  deps: {
    db: Database;
    lists: ListReferences;
    subscribers: SubscriberStore;
    mail: SubscriberMail;
    settings: () => PublicSettings;
    captcha: Captcha;
    /** security.captcha.altcha.complexity. */
    altchaComplexity: () => number;
    limits: PublicLimits;
    clientAddress: (context: RequestContext) => string;
    /**
     * B186 (D206): the project's address policy. The form checks the rules, the disposable lists
     * and DNS, never stored history, so its answer still never depends on stored subscribers.
     */
    addresses?: { verify(email: string, options: VerifyOptions): Promise<Verdict> };
  },
) {
  const message = (
    t: Translation,
    status: number,
    title: string,
    text: string,
    headers: Record<string, string> = {},
  ) => {
    const settings = deps.settings();
    return publicMessage(
      t,
      {
        status,
        title,
        message: text,
        site: settings,
      },
      headers,
    );
  };
  const failed = (t: Translation, status: number, text: string, headers = {}) =>
    message(t, status, t.T("globals.terms.error"), text, headers);
  const html = (t: Translation, title: string, children: unknown, headers = {}, status = 200) => {
    const settings = deps.settings();
    const body = render(
      <PublicShell
        title={title}
        assetVersion={assetVersion}
        archiveTitle={t.T("public.archiveTitle")}
        site={settings}
      >
        {children as never}
      </PublicShell>,
    );
    return new Response(`<!DOCTYPE html>${body}`, {
      status,
      headers: { "Content-Type": "text/html; charset=UTF-8", ...headers },
    });
  };
  /** hasUUID and hasSub. */
  const subscriber = (context: RequestContext, headers: Record<string, string> = {}) => {
    const t = context.app.i18n;
    const uuid = context.params.subUUID ?? "";
    if (!uuidPattern.test(uuid)) {
      return failed(t, 400, t.T("public.linkNotValid"), headers);
    }
    return (
      deps.subscribers.byUuid(uuid.toLowerCase()) ??
      message(
        t,
        404,
        t.T("globals.terms.notFound"),
        t.Ts("globals.messages.notFound", "name", t.T("globals.terms.subscriber")),
        headers,
      )
    );
  };

  /** processSubForm. Returns has_optin; the answer never depends on stored subscribers. */
  async function subscribe(t: Translation, fields: Fields): Promise<boolean> {
    const settings = deps.settings();
    let uuids: Array<string>;
    try {
      uuids = fields.list("l", "list_uuids");
    } catch {
      throw new HttpError(400, t.T("globals.messages.invalidData"));
    }
    const email = fields.get("email") ?? "";
    const rawName = fields.get("name") ?? "";
    if (typeof email !== "string" || typeof rawName !== "string") {
      throw new HttpError(400, t.T("globals.messages.invalidData"));
    }
    if (!uuids.length) {
      throw new HttpError(400, t.T("public.noListsSelected"));
    }
    if (Buffer.byteLength(email) > 1000) {
      throw new HttpError(400, t.T("globals.messages.invalidEmail"));
    }
    const address = sanitizeEmail(email);
    if (address === undefined) {
      throw new HttpError(400, t.T("globals.messages.invalidEmail"));
    }
    if (!allowedDomain(address, settings.domainAllowlist, settings.domainBlocklist)) {
      throw new HttpError(400, t.T("subscribers.domainBlocklisted"));
    }
    // An address rule is stored data about one person, so the form does not reveal it: a blocked
    // address gets the answer an accepted one gets and nothing is written, as for a blocklisted
    // subscriber. The other refusals (syntax, a domain, DNS) say nothing about a person (D206).
    let silent = false;
    if (deps.addresses) {
      const verdict = await deps.addresses.verify(address, { history: false });
      silent = verdict.rule?.kind === "address" && verdict.rule.action === "block";
      const reasons = silent
        ? verdict.reasons.filter((reason) => reason !== "blocked")
        : verdict.reasons;
      // One translated answer for every refusal: the reason is the operator's, not the visitor's.
      if (reasons.length) {
        throw new HttpError(400, t.T("globals.messages.invalidEmail"));
      }
    }
    let name = trimSpace(rawName);
    if (!name) {
      name = must(address.split("@")[0], "address local part");
    } else if (Buffer.byteLength(name) > stdInputMaxLen || name.includes("\0")) {
      throw new HttpError(400, t.T("globals.messages.invalidName"));
    }
    if (uuids.some((uuid) => !uuidPattern.test(uuid))) {
      throw new HttpError(400, t.T("globals.messages.invalidUUID"));
    }
    const lists = deps.lists.byUuids(uuids.map((uuid) => uuid.toLowerCase()));
    if (lists.some((list) => list.type === "private")) {
      throw new HttpError(400, t.T("globals.messages.invalidUUID"));
    }
    // D82: the form hides archived lists, so a hand-made post cannot join one either.
    const open = lists.filter((list) => list.status !== "archived");
    if (lists.length && !open.length) {
      throw new HttpError(400, t.T("public.noListsSelected"));
    }
    const hasOptin = settings.sendOptin && open.some((list) => list.optin === "double");
    if (silent) {
      return hasOptin;
    }
    const row = writeTransaction(deps.db, () =>
      deps.subscribers.publicSubscribe(
        { email: address, name },
        open.map((list) => list.id),
      ),
    );
    // Every subscriber state takes this path; the conditional mail work runs later.
    deps.mail.acceptSignup(row.id);
    return hasOptin;
  }

  router.use(publicCors(deps.settings));
  // B121: every unmatched path answers the public 404 with the site's branding.
  router.notFound("/", (context) =>
    publicNotFound(context.app.i18n, context.request.method, deps.settings()),
  );
  router.route("GET", "/api/public/lists", () =>
    Response.json(deps.lists.publicLists().map((list) => ({ uuid: list.uuid, name: list.name }))),
  );
  router.route("GET", "/api/public/captcha/altcha", async (context) => {
    if (deps.settings().captcha.provider !== "altcha") {
      throw new HttpError(404, "captcha not enabled");
    }
    let challenge: string;
    try {
      challenge = await deps.captcha.challenge(deps.altchaComplexity());
    } catch (error) {
      context.app.logger.error(error);
      throw new HttpError(500, "Error generating challenge");
    }
    return new Response(challenge, {
      headers: { "Content-Type": "application/json" },
    });
  });
  router.route(
    "POST",
    "/api/public/subscription",
    async (context) => {
      const t = context.app.i18n;
      if (!deps.settings().subscriptionPage) {
        throw new HttpError(400, t.T("public.invalidFeature"));
      }
      let fields: Fields;
      try {
        fields = await readFields(context.request);
      } catch (error) {
        if (error instanceof HttpError) {
          throw error;
        }
        throw new HttpError(400, t.T("globals.messages.invalidData"));
      }
      return ok({ has_optin: await subscribe(t, fields) });
    },
    deps.limits.subscribe,
  );

  router.route("GET", "/subscription/form", (context) => {
    const t = context.app.i18n;
    const settings = deps.settings();
    // B126 (D123): a form that is off is a missing page, so it answers the branded "Page not found".
    if (!settings.subscriptionPage) {
      return publicNotFound(t, context.request.method, settings);
    }
    const lists = deps.lists.publicLists();
    // B121 (D119): an empty list set is a configuration state, not a fault: the branded message at
    // 200, under the form's own title (a 200 page is not an error).
    if (!lists.length) {
      return message(t, 200, t.T("globals.buttons.subscribe"), t.T("public.noListsAvailable"));
    }
    const title = t.T("globals.buttons.subscribe");
    return html(
      t,
      title,
      <section>
        <h2>{title}</h2>
        <form method="post" action="" class="form">
          <div>
            <p>
              <label for="email">{t.T("globals.fields.email")}</label>
              <input
                id="email"
                name="email"
                required
                type="email"
                placeholder={t.T("globals.fields.email")}
                autofocus
              />
              <input name="nonce" class="nonce" value="" />
            </p>
            <p>
              <label for="name">{t.T("public.subName")}</label>
              <input id="name" name="name" type="text" placeholder={t.T("public.subName")} />
            </p>
            <ul class="lists">
              <h2>{t.T("globals.terms.lists")}</h2>
              {lists.map((list) => (
                <li>
                  <input checked id={`l-${list.uuid}`} type="checkbox" name="l" value={list.uuid} />{" "}
                  <label for={`l-${list.uuid}`}>{list.name}</label>
                  {list.description ? <p class="description">{list.description}</p> : null}
                </li>
              ))}
            </ul>
            {settings.captcha.provider === "hcaptcha" ? (
              <div class="captcha">
                <div class="h-captcha" data-sitekey={settings.captcha.key}></div>
                <script src="https://js.hcaptcha.com/1/api.js" async defer></script>
              </div>
            ) : settings.captcha.provider === "altcha" ? (
              <div class="captcha">
                <altcha-widget
                  challenge={`${settings.rootUrl}/api/public/captcha/altcha`}
                ></altcha-widget>
                <script
                  type="module"
                  src={`/public/static/altcha.umd.js?v=${assetVersion}`}
                  async
                  defer
                ></script>
              </div>
            ) : null}
            <p>
              <button type="submit" class="button">
                {title}
              </button>
            </p>
            {settings.archive ? (
              <p class="right">
                <a href={`${settings.rootUrl}/archive`}>{t.T("public.archiveTitle")}</a>
              </p>
            ) : null}
          </div>
        </form>
      </section>,
    );
  });

  router.route(
    "POST",
    "/subscription/form",
    async (context) => {
      const t = context.app.i18n;
      const settings = deps.settings();
      if (!settings.subscriptionPage) {
        return publicNotFound(t, context.request.method, settings);
      }
      let fields: Fields;
      try {
        fields = await readFields(context.request);
      } catch (error) {
        if (error instanceof HttpError) {
          throw error;
        }
        return failed(t, 400, t.T("globals.messages.invalidData"));
      }
      const value = (name: string) => {
        const found = fields.get(name) ?? context.url.searchParams.get(name) ?? "";
        return typeof found === "string" ? found : "";
      };
      // If there's a nonce value, a bot could've filled the form.
      if (value("nonce")) {
        throw new HttpError(502, t.T("public.invalidFeature"));
      }
      // Process CAPTCHA, before any transaction: hCaptcha is a network call.
      const provider = settings.captcha.provider;
      if (provider) {
        const solution = value(provider === "altcha" ? "altcha" : "h-captcha-response");
        if (!solution || !(await deps.captcha.verify(provider, solution))) {
          return failed(t, 400, t.T("public.invalidCaptcha"));
        }
      }
      let hasOptin: boolean;
      try {
        hasOptin = await subscribe(t, fields);
      } catch (error) {
        if (error instanceof HttpError) {
          return failed(t, error.status, error.message);
        }
        throw error;
      }
      const next = trimSpace(value("next"));
      if (next && next !== "*" && settings.trustedUrls.includes(next)) {
        return new Response(null, { status: 303, headers: { Location: next } });
      }
      return message(
        t,
        200,
        t.T("globals.buttons.subscribe"),
        t.T(hasOptin ? "public.subOptinPending" : "public.subConfirmed"),
      );
    },
    deps.limits.subscribe,
  );

  /** OptinPage. A GET only ever shows the page; confirming takes a POST. */
  const optin = async (context: RequestContext) => {
    const t = context.app.i18n;
    const post = context.request.method === "POST";
    const headers = post ? {} : noIndex;
    // D117: a test send's opt-in link answers the test page and confirms nothing.
    if (context.params.subUUID?.toLowerCase() === testSendUUID) {
      return message(t, 200, t.T("public.testSendTitle"), t.T("public.testSendOptinInfo"), headers);
    }
    const sub = subscriber(context, headers);
    if (sub instanceof Response) {
      return sub;
    }
    // D81: a blocklisted subscriber has nothing to confirm.
    if (sub.status === "blocklisted") {
      return message(t, 200, t.T("public.noSubTitle"), t.T("public.noSubInfo"), headers);
    }
    let confirm = false;
    let uuids = context.url.searchParams.getAll("l");
    if (post) {
      try {
        const fields = await readFields(context.request);
        confirm =
          parseBool(fields.get("confirm") ?? context.url.searchParams.get("confirm")) === true;
        uuids = fields.list("l", "l");
      } catch (error) {
        if (error instanceof HttpError) {
          throw error;
        }
        return failed(t, 400, t.T("globals.messages.invalidData"));
      }
    }
    if (uuids.some((uuid) => !uuidPattern.test(uuid))) {
      return failed(t, 400, t.T("public.linkNotValid"), headers);
    }
    const wanted = new Set(uuids.map((uuid) => uuid.toLowerCase()));
    const lists = deps.subscribers
      .unconfirmedLists(sub.id)
      .filter((list) => !wanted.size || wanted.has(list.uuid));
    if (!lists.length) {
      return message(t, 200, t.T("public.noSubTitle"), t.T("public.noSubInfo"), headers);
    }
    const settings = deps.settings();
    if (post && (confirm || !settings.showOptinPage)) {
      const meta: Record<string, string> = settings.recordOptinIp
        ? { optin_ip: deps.clientAddress(context) }
        : {};
      writeTransaction(deps.db, () =>
        deps.subscribers.confirmOptin(
          sub.id,
          lists.map((list) => BigInt(list.id)),
          meta,
        ),
      );
      return message(t, 200, t.T("globals.terms.confirmed"), t.T("public.subConfirmed"));
    }
    return html(
      t,
      t.T("globals.buttons.confirmSubscription"),
      <section>
        <h2>{t.T("globals.buttons.confirm")}</h2>
        <p>{t.T("public.confirmSubInfo")}</p>
        <form method="post" class="optin-form">
          <ul>
            {lists.map((list) => (
              <>
                <input type="hidden" name="l" value={list.uuid} />
                <li>{list.type === "public" ? list.name : t.T("public.subPrivateList")}</li>
              </>
            ))}
          </ul>
          <p>
            <input type="hidden" name="confirm" value="true" />
            <button type="submit" class="button" id="btn-unsub">
              {t.T("globals.buttons.confirmSubscription")}
            </button>
          </p>
        </form>
      </section>,
      headers,
    );
  };
  router.route("GET", "/subscription/optin/:subUUID", optin, deps.limits.optin);
  router.route("POST", "/subscription/optin/:subUUID", optin, deps.limits.optin);

  // B123 (D126): the sub-only export and wipe are retired. A subscriber UUID alone reaches no
  // privacy action; a send's or a campaign's manage page does, through its paired path.
  for (const action of ["export", "wipe"]) {
    router.route("POST", `/subscription/${action}/:subUUID`, (context) =>
      publicNotFound(context.app.i18n, context.request.method, deps.settings()),
    );
  }

  const appearance = (type: string, value: (settings: PublicSettings) => string) => () =>
    new Response(value(deps.settings()), {
      headers: { "Content-Type": `${type}; charset=utf-8` },
    });
  router.route(
    "GET",
    "/public/custom.css",
    appearance("text/css", (s) => s.customCss),
  );
  router.route(
    "GET",
    "/public/custom.js",
    // D201: a script stored before the instance admin alone wrote it is empty on every host until
    // the instance admin saves it (src/settings/custom-js.ts).
    appearance("application/javascript", (s) => (customJsHeld(deps.db) ? "" : s.customJs)),
  );
}
