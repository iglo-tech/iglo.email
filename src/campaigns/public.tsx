// Campaign unsubscribe page, one-click unsubscribe, view pixel and tracked-link redirect,
// adapted from listmonk cmd/public.go (SubscriptionPage, SubscriptionPrefs, LinkRedirect,
// RegisterCampaignView), cmd/handlers.go (hasUUID, hasSub, noIndex) and
// queries/subscribers.sql (unsubscribe-by-campaign) at 6fcd95f. Preferences management
// and the page itself are src/public/preferences.tsx; view in browser and the archive are
// src/public/archive.tsx.
import type { Database } from "bun:sqlite";
import { deflateSync, crc32 } from "node:zlib";
import { must } from "@/invariant";
import { writeTransaction } from "@/db/transaction";
import type { Translation } from "@/i18n/i18n";
import { parseBool, readPreferences } from "@/public/form";
import type { PreferenceForm } from "@/public/form";
import { publicMessage } from "@/public/message";
import { savePendingLists, savePreferences, subscriptionPage } from "@/public/preferences";
import type { PageMode, PageOptions } from "@/public/preferences";
import type { Privacy } from "@/public/privacy";
import type { Middleware, RequestContext } from "@/server/context";
import { HttpError } from "@/server/response";
import type { Router } from "@/server/router";
import type { SubscriberStore } from "@/subscribers/store";
import type { UnsubscribeEffects } from "@/unsubscribe/routes";
import type { Tracking } from "@/unsubscribe/tracking";
import { dummyUUID, testSendUUID } from "@/campaigns/render";
import type { CampaignStore } from "@/campaigns/store";

const uuidPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const noIndex = { "X-Robots-Tag": "noindex" };
export interface PublicCampaignSettings {
  siteName: string;
  allowBlocklist: boolean;
  disableTracking: boolean;
  individualTracking: boolean;
}

const chunk = (type: string, data: Uint8Array) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};
/** Go image/png encoding of a transparent 1x1 RGBA image, as listmonk's pixelPNG. */
function transparentPixel(): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc(5))),
    chunk("IEND", new Uint8Array()),
  ]);
}
/** D117: a test send's links carry `testSendUUID` and answer the test page for any subscriber. */
const isTestSend = (context: RequestContext) =>
  must(context.params.campUUID, "campaign UUID").toLowerCase() === testSendUUID;
export function registerCampaignPublicRoutes(
  router: Router,
  deps: {
    db: Database;
    store: CampaignStore;
    subscribers: SubscriberStore;
    tracking: Tracking;
    settings: () => PublicCampaignSettings;
    effects: UnsubscribeEffects;
    /** The site's branding and the privacy options, read for each page (B121). */
    page: () => PageOptions;
    limit?: Middleware;
    /** The export and wipe answers of a campaign's subscriber (B123, D126). */
    privacy: Privacy;
    privacyLimit?: Middleware;
    /** Counts own-tracking opens and clicks on the delivery's SES message (D207). */
    engaged?: (
      message: { campaignUuid: string; subscriberUuid: string },
      kind: "open" | "click",
    ) => void;
  },
) {
  const limit = deps.limit ? [deps.limit] : [];
  const privacyLimit = deps.privacyLimit ? [deps.privacyLimit] : [];
  const options = deps.page;
  const pixel = transparentPixel();
  // B121: every page of these routes is the branded public page, from the same site settings.
  const page = (
    i18n: Translation,
    status: number,
    title: string,
    message: string,
    headers: Record<string, string> = {},
  ) => {
    const site = options();
    return publicMessage(i18n, { status, title, message, site }, headers);
  };
  const invalidUUID = (context: RequestContext, ...names: Array<string>) =>
    names.some((name) => !uuidPattern.test(context.params[name] ?? ""))
      ? page(
          context.app.i18n,
          400,
          context.app.i18n.T("globals.terms.error"),
          context.app.i18n.T("public.linkNotValid"),
          noIndex,
        )
      : null;
  /**
   * D126: the subscriber a campaign path pairs. A real campaign pairs only the subscribers the
   * runner delivered it to. The placeholder campaign (`dummyUUID`) pairs any subscriber, for the
   * opt-in and transactional mail the server sent them, and its `campaign` is null: that mail's
   * links cannot blocklist or reach a privacy action. Null when the path pairs nobody.
   */
  const pairing = (campUuid: string, subUuid: string) => {
    const subscriber = deps.subscribers.byUuid(subUuid.toLowerCase());
    if (!subscriber) {
      return null;
    }
    if (campUuid === dummyUUID) {
      return { subscriber, campaign: null };
    }
    const campaign = deps.store.byUuid(campUuid);
    if (!campaign || !deps.store.delivered(campaign.id, subscriber.id)) {
      return null;
    }
    return { subscriber, campaign: campaign.id };
  };
  /** The subscriber a privacy action pairs: only a campaign's own delivery does (D126). */
  const privacySubscriber = (campUuid: string, subUuid: string) => {
    const found = pairing(campUuid, subUuid);
    return found && found.campaign !== null ? found.subscriber : null;
  };
  /**
   * The base of this campaign's paired routes, for its manage page's forms; none for the placeholder.
   * The placeholder's mail manages pending lists only (D126, r1). A campaign's link covers its own lists,
   * so its already-unsubscribed check reads only those (B126, D123).
   */
  const pageMode = (campUuid: string, campaign: bigint | null): PageMode =>
    campaign === null
      ? { kind: "pending" }
      : {
          kind: "paired",
          base: `/subscription/${campUuid}`,
          blocklist: true,
          privacy: true,
          lists: deps.store.listIds(campaign),
        };
  /** Answers a path that pairs nobody. The same page for an unknown subscriber, so none is revealed. */
  const unpaired = (t: Translation) =>
    page(t, 404, t.T("globals.terms.notFound"), t.T("globals.messages.invalidLink"), noIndex);

  const testPage = (t: Translation) =>
    page(t, 200, t.T("public.testSendTitle"), t.T("public.testSendInfo"), noIndex);

  router.route("GET", "/subscription/:campUUID/:subUUID", (context) => {
    if (isTestSend(context)) {
      return testPage(context.app.i18n);
    }
    const t = context.app.i18n;
    const bad = invalidUUID(context, "campUUID", "subUUID");
    if (bad) {
      return bad;
    }
    const camp = must(context.params.campUUID, "campaign UUID").toLowerCase();
    const found = pairing(camp, must(context.params.subUUID, "subscriber UUID"));
    if (!found) {
      return unpaired(t);
    }
    if (found.subscriber.status === "blocklisted") {
      return page(t, 200, t.T("public.noSubTitle"), t.T("public.blocklisted"), noIndex);
    }
    const manage = parseBool(context.url.searchParams.get("manage")) === true;
    return subscriptionPage(
      t,
      deps.subscribers,
      found.subscriber,
      options(),
      manage,
      noIndex,
      pageMode(camp, found.campaign),
    );
  });

  // RFC 8058 one-click and the page form: no login, CSRF token or CAPTCHA.
  router.route(
    "POST",
    "/subscription/:campUUID/:subUUID",
    async (context) => {
      // D117: a one-click or page-form POST to a test send changes nothing.
      if (isTestSend(context)) {
        return testPage(context.app.i18n);
      }
      const t = context.app.i18n;
      const bad = invalidUUID(context, "campUUID", "subUUID");
      if (bad) {
        return bad;
      }
      const camp = must(context.params.campUUID, "campaign UUID").toLowerCase();
      const subUuid = must(context.params.subUUID, "subscriber UUID");
      if (!pairing(camp, subUuid)) {
        return unpaired(t);
      }
      let form: PreferenceForm;
      try {
        form = await readPreferences(context.request);
      } catch (error) {
        if (error instanceof HttpError) {
          throw error;
        }
        return page(t, 400, t.T("globals.terms.error"), t.T("globals.messages.invalidData"));
      }
      const blocklist = deps.settings().allowBlocklist && form.blocklist;
      // D126: the placeholder campaign pairs no campaign, so its mail cannot blocklist anyone.
      if (blocklist && camp === dummyUUID) {
        return unpaired(t);
      }
      if (form.manage && !blocklist) {
        // The placeholder's save ends pending lists only; a campaign's save manages its subscriber.
        const current = () => pairing(camp, subUuid)?.subscriber ?? null;
        const save =
          camp === dummyUUID
            ? savePendingLists({ ...deps, effects: deps.effects }, t, options(), form, current)
            : savePreferences(
                { ...deps, effects: deps.effects },
                t,
                options(),
                form,
                current,
                true,
              );
        return save ?? unpaired(t);
      }
      // Whether this POST changed anything: the placeholder's answer says so when nothing was pending (B117f).
      let changed = false;
      writeTransaction(deps.db, () => {
        // Re-read inside the write: unsubscribe from the campaign's lists, or blocklist.
        const found = pairing(camp, subUuid);
        if (!found) {
          return;
        }
        const sub = found.subscriber;
        // The placeholder campaign is the opt-in mail's link: it ends pending double opt-ins only, never an
        // active single opt-in (B117b, D137 item 3).
        if (found.campaign === null) {
          const ended = deps.subscribers.unsubscribeDoubleOptinPending(sub.id);
          changed = ended.length > 0;
          for (const list of ended) {
            deps.effects.unsubscribed({
              subscriberId: sub.id,
              listId: list,
              listIds: [list],
            });
          }
          return;
        }
        const lists = deps.store.listIds(found.campaign);
        if (blocklist) {
          // B130 (D128): every list and a marketing suppression, not the admin blocklist (see unsubscribe/routes.tsx).
          deps.subscribers.unsubscribeAll(sub.id);
          deps.effects.unsubscribedAll({ subscriberId: sub.id });
          return;
        }
        for (const list of lists) {
          const changed = deps.subscribers.unsubscribe(sub.id, list);
          deps.effects.unsubscribed({
            subscriberId: sub.id,
            listId: list,
            listIds: changed,
          });
        }
      });
      // The placeholder's POST with nothing pending ended nothing, so it does not say it unsubscribed (B117f).
      if (camp === dummyUUID && !changed) {
        return page(t, 200, t.T("public.emailSettings"), t.T("public.nothingToManage"));
      }
      return page(t, 200, t.T("globals.terms.unsubscribed"), t.T("public.unsubbedInfo"));
    },
    ...limit,
  );

  // B123 (D126): the manage page's privacy forms of a campaign's subscriber.
  router.route(
    "POST",
    "/subscription/:campUUID/export/:subUUID",
    (context) => {
      if (isTestSend(context)) {
        return testPage(context.app.i18n);
      }
      const bad = invalidUUID(context, "campUUID", "subUUID");
      if (bad) {
        return bad;
      }
      const camp = must(context.params.campUUID, "campaign UUID").toLowerCase();
      return (
        deps.privacy.export(context, () =>
          privacySubscriber(camp, must(context.params.subUUID, "subscriber UUID")),
        ) ?? unpaired(context.app.i18n)
      );
    },
    ...privacyLimit,
  );
  router.route(
    "POST",
    "/subscription/:campUUID/wipe/:subUUID",
    (context) => {
      if (isTestSend(context)) {
        return testPage(context.app.i18n);
      }
      const bad = invalidUUID(context, "campUUID", "subUUID");
      if (bad) {
        return bad;
      }
      const camp = must(context.params.campUUID, "campaign UUID").toLowerCase();
      // B126 (D123): the confirmation's "Keep my data" returns to this campaign's page, with the manage view
      // only when preferences are on.
      const manage = `/subscription/${camp}/${must(context.params.subUUID, "subscriber UUID").toLowerCase()}${options().allowPreferences ? "?manage=true" : ""}`;
      return (
        deps.privacy.wipe(
          context,
          () => privacySubscriber(camp, must(context.params.subUUID, "subscriber UUID")),
          manage,
        ) ?? unpaired(context.app.i18n)
      );
    },
    ...privacyLimit,
  );

  router.route("GET", "/campaign/:campUUID/:subUUID/px.png", (context) => {
    const bad = invalidUUID(context, "campUUID", "subUUID");
    if (bad) {
      return bad;
    }
    const settings = deps.settings();
    const campUuid = must(context.params.campUUID, "campaign UUID").toLowerCase();
    const subUuid = must(context.params.subUUID, "subscriber UUID").toLowerCase();
    // D126 (r2): a view is recorded only for a delivered campaign. With individual tracking, the
    // pixel's subscriber must be one the campaign was delivered to, and the view names them. Without
    // it, a pixel counts anonymously when it names the dummy subscriber of a campaign with any delivery
    // (mail sent with tracking off), or a subscriber the campaign was delivered to (mail sent while
    // tracking was on, now off). That view names nobody. The preview's dummy campaign is never recorded.
    // Every other request gets the same pixel.
    if (!settings.disableTracking && campUuid !== dummyUUID) {
      try {
        const campaign = deps.store.byUuid(campUuid);
        if (campaign) {
          const sub = deps.subscribers.byUuid(subUuid);
          if (settings.individualTracking) {
            if (sub && deps.store.delivered(campaign.id, sub.id)) {
              deps.store.registerView(campaign.id, sub.id);
              deps.engaged?.({ campaignUuid: campUuid, subscriberUuid: subUuid }, "open");
            }
          } else {
            const counted =
              subUuid === dummyUUID
                ? deps.store.hasDeliveries(campaign.id)
                : Boolean(sub && deps.store.delivered(campaign.id, sub.id));
            if (counted) {
              deps.store.registerView(campaign.id, null);
            }
          }
        }
      } catch (error) {
        // listmonk always answers with the pixel and logs a registration failure.
        context.app.logger.error(error);
      }
    }
    return new Response(Uint8Array.from(pixel), {
      status: 200,
      headers: { "Content-Type": "image/png", "Cache-Control": "no-cache", ...noIndex },
    });
  });

  router.route("GET", "/link/:linkUUID/:campUUID/:subUUID", (context) => {
    const t = context.app.i18n;
    const bad = invalidUUID(context, "linkUUID", "campUUID", "subUUID");
    if (bad) {
      return bad;
    }
    const link = deps.tracking.get(must(context.params.linkUUID, "link UUID").toLowerCase());
    const settings = deps.settings();
    const invalid = () =>
      page(t, 400, t.T("globals.terms.error"), t.T("globals.messages.invalidLink"), noIndex);
    if (!link) {
      return invalid();
    }
    const campaign = deps.store.byUuid(
      must(context.params.campUUID, "campaign UUID").toLowerCase(),
    );
    if (!settings.disableTracking && !campaign) {
      return invalid();
    }
    // Only links this campaign's content registered redirect, so a URL registered by another
    // send can't use the campaign domain as an open redirect (a deliberate difference).
    if (!campaign || !deps.store.hasLink(campaign.id, link.id)) {
      return page(
        t,
        404,
        t.T("globals.terms.notFound"),
        t.T("globals.messages.invalidLink"),
        noIndex,
      );
    }
    if (!settings.disableTracking) {
      // RegisterCampaignLinkClick: the subscriber is optional.
      const sub = settings.individualTracking
        ? deps.subscribers.byUuid(must(context.params.subUUID, "subscriber UUID").toLowerCase())
        : null;
      deps.store.registerClick(campaign.id, link.id, sub?.id ?? null);
      if (sub) {
        deps.engaged?.({ campaignUuid: campaign.uuid, subscriberUuid: sub.uuid }, "click");
      }
    }
    return new Response(null, { status: 307, headers: { Location: link.url, ...noIndex } });
  });
}
