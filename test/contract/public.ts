// Reference: listmonk cmd/public.go, cmd/archive.go, cmd/handlers.go (public routes, hasUUID,
// hasSub, noIndex, serveCustomAppearance), cmd/subscribers.go (makeOptinNotifyHook,
// SubscriberSendOptin, exportSubscriberData), internal/core/subscribers.go and
// static/public/templates at 6fcd95f. Shared results run against both the pinned reference
// and the compiled executable; declared differences are marked D-public-… below and listed
// in docs/design/07-api-and-ui.md. Mail is read from the invocation-owned Mailpit.
import { randomBytes } from "node:crypto";
import { assertOwnedMailpit, referenceMailpit } from "@/test/perf/runtime-compat/smtp-env";
import { header } from "@/test/perf/runtime-compat/smtp-expect";
import { settingsFetch } from "@/test/contract/settings-reference-fetch";
import { altchaPayload, solveAltcha } from "@/test/public/altcha-solver";
import type { AltchaChallenge } from "@/test/public/altcha-solver";
import type { Credentials, Mode } from "@/test/contract/types";
import { asBody } from "@/test/read-body";
import { untilState } from "@/test/wait";
import { TEST_TIMEOUT_MS } from "@/../scripts/test";

const uuidText = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const dummy = "00000000-0000-0000-0000-000000000000";
const missing = "11111111-1111-4111-8111-111111111111";
const form = { "content-type": "application/x-www-form-urlencoded" };
const decodeEntities = (html: string) =>
  html.replaceAll("&amp;", "&").replaceAll("&#43;", "+").replaceAll("&#x2B;", "+");

const check = (condition: unknown, label: string) => {
  if (!condition) {
    throw new Error(`FAIL public-${label}`);
  }
};
const privacyForms = (text: string) =>
  text.includes('id="data-form"') &&
  text.includes('value="export"') &&
  text.includes('value="wipe"');
const invalid = (response: { status: number; text: string }) =>
  response.status === 400 && response.text.includes("Invalid CAPTCHA.");

export async function runPublicContract(target: {
  mode: Mode;
  baseUrl: string;
  credentials: Credentials;
  restart?: () => Promise<void>;
}) {
  const reference = target.mode === "reference";
  const sink = referenceMailpit(process.env);
  await assertOwnedMailpit(sink);
  const marker = `m25${randomBytes(8).toString("hex")}`;
  const authorization = `Basic ${btoa(`${target.credentials.user}:${target.credentials.token}`)}`;
  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await settingsFetch(
      `${target.baseUrl}${path}`,
      {
        method,
        headers: {
          authorization,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      },
      reference,
    );
    const text = await response.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* Not JSON. */
    }
    return { status: response.status, body: parsed, text };
  };
  // Public pages are fetched like a browser or mail provider: no credentials.
  const visit = async (path: string, init: RequestInit = {}) => {
    const response = await settingsFetch(
      path.startsWith("http") ? path : `${target.baseUrl}${path}`,
      { redirect: "manual", ...init, signal: AbortSignal.timeout(TEST_TIMEOUT_MS) },
      reference,
    );
    return {
      status: response.status,
      headers: response.headers,
      text: await response.text(),
    };
  };
  const post = (path: string, body: string | URLSearchParams = "") =>
    visit(path, { method: "POST", headers: form, body: body.toString() });
  const postJson = (path: string, body: unknown) =>
    visit(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const mailpit = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${sink.api}${path}`, {
      ...init,
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`FAIL public-mailpit-${response.status}`);
    }
    return response;
  };
  const mails = async (address: string) => {
    const query = new URLSearchParams({
      query: `to:"${address}"`,
      limit: "50",
    });
    const found = asBody<{ messages: Array<{ ID: string; Subject: string }> }>(
      await (await mailpit(`/api/v1/search?${query}`)).json(),
    );
    return found.messages;
  };
  const received = async (address: string, count = 1) => {
    let found: Array<{ ID: string; Subject: string }> = [];
    // An address that does not get count mails returns what is there; the caller's check names it.
    await untilState(
      async () => {
        found = await mails(address);
        return found.length >= count;
      },
      { label: `mail to ${address}`, progress: () => String(found.length), stallMs: 10_000 },
    ).catch(() => undefined);
    return found;
  };
  const message = async (id: string) =>
    asBody<{
      HTML: string;
      Attachments: Array<{ PartID: string; FileName: string; ContentType: string }>;
    }>(await (await mailpit(`/api/v1/message/${encodeURIComponent(id)}`)).json());
  const raw = async (id: string) =>
    await (await mailpit(`/api/v1/message/${encodeURIComponent(id)}/raw`)).text();
  const owned = {
    lists: [] as Array<number>,
    subscribers: new Set<number>(),
    campaigns: [] as Array<number>,
    addresses: [] as Array<string>,
  };
  const address = (name: string) => {
    const value = `${name}-${marker}@example.test`;
    owned.addresses.push(value);
    return value;
  };
  /** Find a public signup's subscriber through the admin API and own it. */
  const adminSubscriber = async (email: string) => {
    const query = new URLSearchParams({
      query: `subscribers.email = '${email}'`,
      per_page: "1",
    });
    const found = (await call(`/api/subscribers?${query}`)).body?.data?.results?.[0];
    if (found) {
      owned.subscribers.add(found.id);
    }
    return asBody<{
      id: number;
      uuid: string;
      name: string;
      status: string;
      lists: Array<any>;
    }>(found);
  };
  const membership = async (id: number, list: number) =>
    asBody<Array<{ id: number; subscription_status?: string; [field: string]: any }> | undefined>(
      (await call(`/api/subscribers/${id}`)).body?.data?.lists,
    )?.find((l) => l.id === list);
  const status = async (id: number, list: number) =>
    (await membership(id, list))?.subscription_status;
  const createList = async (name: string, type: string, optin: string) => {
    const response = await call("/api/lists", "POST", {
      name: `${marker} ${name}`,
      type,
      optin,
    });
    check(response.status === 200, `list-${name}`);
    owned.lists.push(response.body.data.id);
    return asBody<{ id: number; uuid: string; name: string }>(response.body.data);
  };
  const createSubscriber = async (name: string, lists: Array<number>, preconfirm = false) => {
    const email = address(name);
    const response = await call("/api/subscribers", "POST", {
      email,
      name,
      lists,
      preconfirm_subscriptions: preconfirm,
    });
    check(response.status === 200, `subscriber-${name}`);
    owned.subscribers.add(response.body.data.id);
    return {
      id: asBody<number>(response.body.data.id),
      uuid: asBody<string>(response.body.data.uuid),
      email,
    };
  };
  /**
   * B123 (D126, deliberate difference): upstream's privacy actions take a subscriber UUID alone. Here
   * the path names a campaign the runner delivered to the subscriber, so the reference target keeps
   * its sub-only path and production pairs the subscriber through a campaign of their own.
   */
  const privacyPath = async (
    who: { id: number; uuid: string },
    action: "export" | "wipe",
    confirmed = true,
  ) => {
    const path = reference
      ? `/subscription/${action}/${who.uuid}`
      : `/subscription/${await pairedCampaign(who)}/${action}/${who.uuid}`;
    // B126 (D123, deliberate difference): production's wipe deletes only a confirmed POST.
    return action === "wipe" && !reference && confirmed ? `${path}?confirm=true` : path;
  };
  /** A campaign the runner has delivered to this subscriber: its UUID (D126, production). */
  const pairedCampaign = async (who: { id: number }, body = "<p>Paired</p>") => {
    const list = await call("/api/lists", "POST", {
      name: `${marker} paired ${randomBytes(4).toString("hex")}`,
      type: "public",
      optin: "single",
    });
    check(list.status === 200, "paired-list");
    owned.lists.push(asBody<number>(list.body.data.id));
    check(
      (
        await call("/api/subscribers/lists", "PUT", {
          ids: [who.id],
          action: "add",
          target_list_ids: [list.body.data.id],
          status: "confirmed",
        })
      ).status === 200,
      "paired-member",
    );
    const fromEmail = asBody<string>((await call("/api/settings")).body.data["app.from_email"][0]);
    const created = await call("/api/campaigns", "POST", {
      name: `${marker} paired campaign`,
      subject: `${marker} paired subject`,
      lists: [list.body.data.id],
      type: "regular",
      content_type: "html",
      messenger: "email",
      from_email: fromEmail,
      body,
    });
    check(created.status === 200, "paired-campaign");
    owned.campaigns.push(asBody<number>(created.body.data.id));
    check(
      (await call(`/api/campaigns/${created.body.data.id}/status`, "PUT", { status: "running" }))
        .status === 200,
      "paired-start",
    );
    let current = "";
    await untilState(
      async () =>
        (current = (await call(`/api/campaigns/${created.body.data.id}`)).body.data.status) ===
        "finished",
      { label: "paired-finish", progress: () => current, stallMs: 10_000 },
    );
    return asBody<string>(created.body.data.uuid);
  };
  const setSetting = async (key: string, value: unknown) => {
    const response = await call(`/api/settings/${key}`, "PUT", value);
    check(response.status === 200, `setting-${key}`);
    // Upstream reloads asynchronously after a settings write.
    if (reference) {
      // Kept: the old process answers /health for a moment after the write, before it reloads.
      await Bun.sleep(1200);
      let reloading = "down";
      // The reload has no progress signal beyond /health; the stall window is its limit (15 s).
      await untilState(
        async () => {
          try {
            const health = await fetch(`${target.baseUrl}/health`, {
              signal: AbortSignal.timeout(1000),
            });
            reloading = `status ${health.status}`;
            return health.ok;
          } catch {
            reloading = "unreachable";
            return false;
          }
        },
        { label: "settings reload", progress: () => reloading, stallMs: 15_000 },
      ).catch(() => undefined);
    }
  };
  const originals = new Map<string, unknown>();
  const withSetting = async (key: string, value: unknown, run: () => Promise<void>) => {
    const settings = (await call("/api/settings")).body.data;
    originals.set(key, settings[key]);
    await setSetting(key, value);
    try {
      await run();
    } finally {
      await setSetting(key, originals.get(key));
      originals.delete(key);
    }
  };

  let cleanupFailures = 0;
  try {
    const settings = (await call("/api/settings")).body.data;
    if (!reference) {
      const smtp = [
        {
          ...settings.smtp[0],
          enabled: true,
          host: sink.host,
          port: sink.port,
          auth_protocol: "none",
          username: "",
          password: "",
          tls_type: "none",
          email_headers: [],
        },
      ];
      check((await call("/api/settings/smtp", "PUT", smtp)).status === 200, "smtp-settings");
    }
    const rootUrl = asBody<string>(settings["app.root_url"]).replace(/\/+$/, "");
    const single = await createList("single", "public", "single");
    const double = await createList("double", "public", "double");
    const hidden = await createList("hidden", "private", "single");
    const hiddenDouble = await createList("hidden-double", "private", "double");

    // GET /api/public/lists: minimal fields, public lists only.
    const lists = await visit("/api/public/lists");
    const listed = asBody<Array<Record<string, unknown>>>(JSON.parse(lists.text));
    check(
      lists.status === 200 &&
        listed.some((l) => l.uuid === single.uuid && l.name === single.name) &&
        listed.some((l) => l.uuid === double.uuid) &&
        !listed.some((l) => l.uuid === hidden.uuid || l.uuid === hiddenDouble.uuid) &&
        listed.every((l) => Object.keys(l).sort().join() === "name,uuid"),
      "lists",
    );
    check(
      (await visit("/api/public/captcha/altcha")).status === 404 &&
        JSON.parse((await visit("/api/public/captcha/altcha")).text).message ===
          "captcha not enabled",
      "altcha-disabled",
    );

    // The form page lists public lists only and carries the bot field.
    const page = await visit("/subscription/form");
    check(
      page.status === 200 &&
        page.headers.get("content-type")?.toLowerCase().startsWith("text/html") &&
        page.text.includes('<form method="post"') &&
        page.text.includes('name="email"') &&
        page.text.includes('name="nonce"') &&
        page.text.includes(`value="${single.uuid}"`) &&
        page.text.includes(`value="${double.uuid}"`) &&
        !page.text.includes(hidden.uuid) &&
        !page.text.includes(hidden.name),
      "form-page",
    );

    // JSON signup to a single opt-in list.
    const adaEmail = address("ada");
    const ada = await postJson("/api/public/subscription", {
      email: adaEmail,
      name: "Ada",
      list_uuids: [single.uuid],
    });
    check(ada.status === 200 && JSON.parse(ada.text).data.has_optin === false, "api-single");
    const adaRow = await adminSubscriber(adaEmail);
    check(
      adaRow?.name === "Ada" &&
        adaRow.status === "enabled" &&
        (await status(adaRow.id, single.id)) === "unconfirmed",
      "api-single-stored",
    );
    check((await mails(adaEmail)).length === 0, "api-single-no-mail");

    // A missing name becomes the raw local part, not the admin title-cased default.
    const lowEmail = address("low.part");
    check(
      (
        await postJson("/api/public/subscription", {
          email: lowEmail,
          list_uuids: [single.uuid],
        })
      ).status === 200,
      "api-no-name",
    );
    check((await adminSubscriber(lowEmail))?.name === lowEmail.split("@")[0], "api-no-name-stored");

    // Double opt-in: unconfirmed, confirmation mail, then the link confirms.
    const bobEmail = address("bob");
    const bob = await postJson("/api/public/subscription", {
      email: bobEmail,
      name: "Bob Builder",
      list_uuids: [double.uuid],
    });
    check(bob.status === 200 && JSON.parse(bob.text).data.has_optin === true, "api-double");
    const bobRow = await adminSubscriber(bobEmail);
    check((await status(bobRow.id, double.id)) === "unconfirmed", "api-double-unconfirmed");
    const [bobMail] = await received(bobEmail);
    check(bobMail?.Subject === "Confirm subscription", "optin-subject");
    const bobHtml = decodeEntities((await message(bobMail!.ID)).HTML);
    const bobRaw = await raw(bobMail!.ID);
    const optinLink = new RegExp(`href="([^"]*/subscription/optin/${uuidText}\\?[^"]*)"`).exec(
      bobHtml,
    )?.[1];
    check(optinLink === `${rootUrl}/subscription/optin/${bobRow.uuid}?l=${double.uuid}`, "link");
    check(bobHtml.includes("Hi Bob"), "optin-greeting");
    check(bobHtml.includes(double.name), "optin-list-name");
    check(
      bobHtml.includes(`${rootUrl}/subscription/${dummy}/${bobRow.uuid}?manage=true`),
      "optin-manage-link",
    );
    check(
      header(bobRaw, "X-Listmonk-Subscriber") === bobRow.uuid &&
        header(bobRaw, "List-Unsubscribe") ===
          `<${rootUrl}/subscription/${dummy}/${bobRow.uuid}>` &&
        header(bobRaw, "List-Unsubscribe-Post") === "List-Unsubscribe=One-Click",
      "optin-headers",
    );

    // A repeated signup for the same pending lists is throttled to one mail.
    const again = await postJson("/api/public/subscription", {
      email: bobEmail,
      name: "Another Name",
      list_uuids: [double.uuid],
    });
    check(again.status === 200 && JSON.parse(again.text).data.has_optin === true, "api-repeat");
    await Bun.sleep(200);
    check((await mails(bobEmail)).length === 1, "optin-throttled");
    // An existing subscriber's stored name is not overwritten by a public request.
    check((await adminSubscriber(bobEmail)).name === "Bob Builder", "api-repeat-name");

    // GET shows the page and never confirms.
    const optinPath = optinLink!.slice(rootUrl.length);
    const optinPage = await visit(optinPath);
    check(
      optinPage.status === 200 &&
        optinPage.headers.get("x-robots-tag") === "noindex" &&
        optinPage.text.includes('class="optin-form"') &&
        optinPage.text.includes(`value="${double.uuid}"`) &&
        optinPage.text.includes('name="confirm"') &&
        optinPage.text.includes(double.name),
      "optin-page",
    );
    check((await status(bobRow.id, double.id)) === "unconfirmed", "optin-get-no-change");
    // A POST without confirm shows the same page.
    check(
      (await post(optinPath)).text.includes('class="optin-form"') &&
        (await status(bobRow.id, double.id)) === "unconfirmed",
      "optin-post-unconfirmed",
    );
    // A hostile prefetch with confirm in the query (D-public-get-confirm).
    const prefetch = await visit(`${optinPath}&confirm=true`);
    if (reference) {
      check((await status(bobRow.id, double.id)) === "confirmed", "reference-get-confirm");
      check(
        (
          await call(`/api/subscribers/lists/${bobRow.id}`, "PUT", {
            ids: [bobRow.id],
            action: "add",
            target_list_ids: [double.id],
            status: "unconfirmed",
          })
        ).status === 200,
        "reference-reset",
      );
    } else {
      check(
        prefetch.status === 200 && (await status(bobRow.id, double.id)) === "unconfirmed",
        "optin-get-query-no-change",
      );
    }
    // Malformed list filter and identifiers.
    check((await visit(`/subscription/optin/${bobRow.uuid}?l=nope`)).status === 400, "optin-bad-l");
    check((await visit("/subscription/optin/not-a-uuid")).status === 400, "optin-bad-uuid");
    check((await visit(`/subscription/optin/${missing}`)).status === 404, "optin-missing");
    check((await post(`/subscription/optin/${missing}`, "confirm=true")).status === 404, "forged");
    // Confirm.
    const confirmed = await post(
      `/subscription/optin/${bobRow.uuid}`,
      new URLSearchParams({ confirm: "true", l: double.uuid }),
    );
    check(
      confirmed.status === 200 &&
        confirmed.text.includes("Subscribed successfully.") &&
        (await status(bobRow.id, double.id)) === "confirmed",
      "optin-confirm",
    );
    const none = await visit(`/subscription/optin/${bobRow.uuid}`);
    check(
      none.status === 200 && none.text.includes("There are no subscriptions to confirm."),
      "optin-none",
    );

    // Existing subscribers are not revealed (D-public-enumeration): a confirmed one signing
    // up to the same double opt-in list gets a new address's answer; upstream says false.
    const repeat = await postJson("/api/public/subscription", {
      email: bobEmail,
      list_uuids: [double.uuid],
    });
    check(
      repeat.status === 200 && JSON.parse(repeat.text).data.has_optin === !reference,
      "api-existing-confirmed",
    );
    check((await status(bobRow.id, double.id)) === "confirmed", "api-existing-stays-confirmed");

    // D82 (deliberate difference): an archived list is ignored, as the form hides it; upstream
    // subscribes to it by UUID.
    const archivedList = await createList("archived", "public", "single");
    const archiveSet = await call(`/api/lists/${archivedList.id}`, "PUT", {
      name: archivedList.name,
      type: "public",
      optin: "single",
      status: "archived",
    });
    check(archiveSet.status === 200, "archived-list-set");
    const mixedEmail = address("mixed");
    const mixed = await postJson("/api/public/subscription", {
      email: mixedEmail,
      list_uuids: [single.uuid, archivedList.uuid],
    });
    const mixedRow = await adminSubscriber(mixedEmail);
    check(mixed.status === 200 && mixedRow, "archived-mixed-signup");
    check((await status(mixedRow.id, single.id)) === "unconfirmed", "archived-mixed-live");
    check(
      (await status(mixedRow.id, archivedList.id)) === (reference ? "unconfirmed" : undefined),
      "archived-mixed-ignored-d82",
    );
    const onlyEmail = address("archived-only");
    const only = await postJson("/api/public/subscription", {
      email: onlyEmail,
      list_uuids: [archivedList.uuid],
    });
    check(only.status === (reference ? 200 : 400), "archived-only-d82");
    const onlyRow = await adminSubscriber(onlyEmail);
    check(reference ? Boolean(onlyRow) : !onlyRow, "archived-only-subscriber-d82");

    // B121 (D119, deliberate difference): with no public list to show, the form page is the
    // branded message at 200; upstream answers 500. The public lists are archived for the check
    // and restored after it, so the rest of the suite sees them as before.
    const minimal = asBody<{ results: Array<{ id: number; type: string }> }>(
      (await call("/api/lists?minimal=true&status=active")).body.data,
    );
    const publicIds = minimal.results
      .filter((list) => list.type === "public")
      .map((list) => list.id);
    // The check must have something to archive; an empty set would pass without testing anything.
    check(publicIds.length > 0, "form-empty-lists-present");
    const setStatus = async (id: number, status: "active" | "archived") => {
      const full = asBody<{ name: string; type: string; optin: string }>(
        (await call(`/api/lists/${id}`)).body.data,
      );
      return call(`/api/lists/${id}`, "PUT", {
        name: full.name,
        type: full.type,
        optin: full.optin,
        status,
      });
    };
    for (const id of publicIds) {
      await setStatus(id, "archived");
    }
    const emptyForm = await visit("/subscription/form");
    check(
      emptyForm.status === (reference ? 500 : 200) &&
        emptyForm.text.includes("No lists available to subscribe."),
      "form-empty-d119",
    );
    for (const id of publicIds) {
      await setStatus(id, "active");
    }

    // An unsubscribed membership resubscribes as unconfirmed; only a public signup can.
    const carol = await createSubscriber("carol", [single.id], true);
    check(
      (await post(`/subscription/${dummy}/${carol.uuid}`)).status === 200,
      "dummy-unsubscribe-page",
    );
    check((await status(carol.id, single.id)) === "confirmed", "dummy-keeps-confirmed");
    check(
      (
        await call(`/api/subscribers/lists/${carol.id}`, "PUT", {
          ids: [carol.id],
          action: "unsubscribe",
          target_list_ids: [single.id],
        })
      ).status === 200,
      "carol-unsubscribe",
    );
    check(
      (
        await postJson("/api/public/subscription", {
          email: carol.email,
          list_uuids: [single.uuid],
        })
      ).status === 200 && (await status(carol.id, single.id)) === "unconfirmed",
      "api-resubscribe",
    );

    // A blocklisted subscriber stays blocked, gets no mail and is not revealed.
    const dora = await createSubscriber("dora", []);
    check((await call(`/api/subscribers/${dora.id}/blocklist`, "PUT")).status === 200, "dora");
    const doraSignup = await postJson("/api/public/subscription", {
      email: dora.email,
      list_uuids: [double.uuid],
    });
    check(
      doraSignup.status === 200 &&
        JSON.parse(doraSignup.text).data.has_optin === !reference &&
        (await status(dora.id, double.id)) === "unsubscribed" &&
        (await adminSubscriber(dora.email)).status === "blocklisted",
      "api-blocklisted",
    );
    await Bun.sleep(200);
    check((await mails(dora.email)).length === 0, "blocklisted-no-mail");

    // Input errors.
    const fail = async (body: unknown, code: number, text: string, label: string) => {
      const response = await postJson("/api/public/subscription", body);
      check(response.status === code && JSON.parse(response.text).message === text, label);
    };
    await fail(
      { email: address("none"), list_uuids: [] },
      400,
      "No valid lists selected to subscribe.",
      "api-no-lists",
    );
    await fail({ email: "bad", list_uuids: [single.uuid] }, 400, "Invalid email.", "api-email");
    await fail(
      { email: `${"a".repeat(1001)}@example.test`, list_uuids: [single.uuid] },
      400,
      "Invalid email.",
      "api-email-long",
    );
    await fail(
      { email: address("private"), list_uuids: [hidden.uuid] },
      400,
      "Invalid UUID(s)",
      "api-private",
    );
    await fail(
      { email: address("mixed"), list_uuids: [single.uuid, hiddenDouble.uuid] },
      400,
      "Invalid UUID(s)",
      "api-private-mixed",
    );
    await fail(
      {
        email: address("long"),
        name: "n".repeat(2001),
        list_uuids: [single.uuid],
      },
      400,
      "Invalid name.",
      "api-name-long",
    );
    // An unknown but well-formed list UUID subscribes to nothing.
    const stray = address("stray");
    const unknown = await postJson("/api/public/subscription", {
      email: stray,
      list_uuids: [missing],
    });
    check(
      unknown.status === 200 &&
        JSON.parse(unknown.text).data.has_optin === false &&
        (await adminSubscriber(stray))?.lists.length === 0,
      "api-unknown-list",
    );

    // The HTML form post, url-encoded and multipart.
    const formData = (email: string) =>
      new URLSearchParams({ email, name: "Form", nonce: "", l: double.uuid });
    const eveEmail = address("eve");
    const posted = await post("/subscription/form", formData(eveEmail));
    check(
      posted.status === 200 &&
        posted.text.includes("An e-mail has been sent to you to confirm your subscription(s)."),
      "form-optin",
    );
    const eveRow = await adminSubscriber(eveEmail);
    check(eveRow?.name === "Form", "form-stored");
    const fredEmail = address("fred");
    const multipart = new FormData();
    multipart.set("email", fredEmail);
    multipart.append("l", single.uuid);
    multipart.append("l", double.uuid);
    const posted2 = await visit("/subscription/form", {
      method: "POST",
      body: multipart,
    });
    check(posted2.status === 200, "form-multipart");
    const fredRow = await adminSubscriber(fredEmail);
    check(fredRow?.lists.length === 2, "form-multipart-lists");
    await received(fredEmail);
    const [fredMail] = await mails(fredEmail);
    const fredHtml = decodeEntities((await message(fredMail!.ID)).HTML);
    // The confirmation names only the double opt-in list.
    check(
      fredHtml.includes(double.name) &&
        !fredHtml.includes(single.name) &&
        fredHtml.includes(`?l=${double.uuid}"`),
      "form-mail-double-only",
    );
    const gusEmail = address("gus");
    const gus = await post(
      "/subscription/form",
      new URLSearchParams({
        email: gusEmail,
        l: single.uuid,
      }),
    );
    check(gus.status === 200 && gus.text.includes("Subscribed successfully."), "form-single");
    await adminSubscriber(gusEmail);
    // Bot field: Echo's 502 JSON error.
    const bot = await post(
      "/subscription/form",
      new URLSearchParams({
        email: address("bot"),
        nonce: "x",
        l: single.uuid,
      }),
    );
    check(bot.status === 502, "form-nonce");
    check(!(await adminSubscriber(`bot-${marker}@example.test`)), "form-nonce-no-write");
    const noLists = await post("/subscription/form", new URLSearchParams({ email: eveEmail }));
    check(
      noLists.status === 400 &&
        noLists.headers.get("content-type")?.toLowerCase().startsWith("text/html") &&
        noLists.text.includes("No valid lists selected to subscribe."),
      "form-no-lists",
    );

    // Opt-in of a private double opt-in list reads as a private list.
    const henry = await createSubscriber("henry", [hiddenDouble.id]);
    const [henryMail] = await received(henry.email);
    check(henryMail?.Subject === "Confirm subscription", "admin-create-mail");
    const henryHtml = decodeEntities((await message(henryMail!.ID)).HTML);
    check(
      henryHtml.includes("Private list") && !henryHtml.includes(hiddenDouble.name),
      "admin-create-private",
    );
    check(
      (await visit(`/subscription/optin/${henry.uuid}`)).text.includes("Private list"),
      "optin-page-private",
    );
    // preconfirm_subscriptions and single opt-in lists send nothing.
    const ida = await createSubscriber("ida", [double.id], true);
    const jay = await createSubscriber("jay", [single.id]);
    await Bun.sleep(200);
    check((await mails(ida.email)).length === 0, "admin-preconfirm-no-mail");
    check((await mails(jay.email)).length === 0, "admin-single-no-mail");
    // Updating with a new double list mails for the unconfirmed one.
    check(
      (
        await call(`/api/subscribers/${jay.id}`, "PUT", {
          email: jay.email,
          name: "jay",
          lists: [single.id, double.id],
        })
      ).status === 200,
      "admin-update",
    );
    check((await received(jay.email)).length === 1, "admin-update-mail");
    // The explicit endpoint.
    check(
      (await call(`/api/subscribers/${jay.id}/optin`, "POST")).body?.data === true,
      "admin-optin",
    );
    check((await received(jay.email, 2)).length === 2, "admin-optin-mail");
    check(
      (await call(`/api/subscribers/${ida.id}/optin`, "POST")).body?.data === true,
      "admin-optin-nothing",
    );
    await Bun.sleep(200);
    check((await mails(ida.email)).length === 0, "admin-optin-no-pending");
    check(
      (await call("/api/subscribers/2000000000/optin", "POST")).status === 400,
      "admin-optin-missing",
    );

    // Preferences.
    const kim = await createSubscriber("kim", [single.id, double.id, hidden.id], true);
    const prefs = `/subscription/${dummy}/${kim.uuid}`;
    // B123 r1 (D126, deliberate difference): upstream's placeholder page saves names and lists. Production's
    // placeholder page changes pending opt-ins only, so its saves below go through a campaign delivered to Kim.
    const managed = reference ? prefs : `/subscription/${await pairedCampaign(kim)}/${kim.uuid}`;
    const unsubPage = await visit(prefs);
    // B123 (D126, deliberate difference): the placeholder campaign's page offers no privacy form in
    // production, since its links pair no send or campaign; upstream's page offers them.
    // B130 (D128, deliberate difference): this page's manage view changes pending opt-ins only, and Kim has
    // none, so production shows no manage link; upstream always shows it.
    check(
      unsubPage.status === 200 &&
        unsubPage.headers.get("x-robots-tag") === "noindex" &&
        unsubPage.text.includes('class="unsub-form"') &&
        unsubPage.text.includes('href="?manage=true"') === reference &&
        privacyForms(unsubPage.text) === reference &&
        !unsubPage.text.includes("manage-form"),
      reference ? "prefs-unsub-page" : "prefs-unsub-page-no-manage-d128",
    );
    const managePage = await visit(`${managed}?manage=true`);
    check(
      managePage.status === 200 &&
        managePage.text.includes('class="manage-form"') &&
        managePage.text.includes('name="manage"') &&
        managePage.text.includes('value="kim"') &&
        managePage.text.includes(`value="${single.uuid}"`) &&
        managePage.text.includes(`value="${double.uuid}"`) &&
        !managePage.text.includes(hidden.uuid) &&
        !managePage.text.includes(hidden.name),
      "prefs-manage-page",
    );
    if (!reference) {
      // The placeholder page's save changes no name and no confirmed list (D126, r1).
      const nameBefore = (await call(`/api/subscribers/${kim.id}`)).body.data.name;
      const placeholderSave = await post(
        prefs,
        new URLSearchParams({ manage: "true", name: "Hacked" }),
      );
      check(
        placeholderSave.status === 200 &&
          (await call(`/api/subscribers/${kim.id}`)).body.data.name === nameBefore &&
          (await status(kim.id, single.id)) === "confirmed",
        "prefs-placeholder-save",
      );
    }
    check(
      (await post(managed, new URLSearchParams({ manage: "true", name: "  " }))).status === 400,
      "prefs-empty-name",
    );
    check(
      (await post(managed, new URLSearchParams({ manage: "true", name: "n".repeat(257) })))
        .status === 400,
      "prefs-long-name",
    );
    const saved = await post(
      managed,
      new URLSearchParams({
        manage: "true",
        name: " Kim Renamed ",
        l: single.uuid,
      }),
    );
    check(
      saved.status === 200 && saved.text.includes("Your preferences have been saved."),
      "prefs-saved",
    );
    check(
      (await call(`/api/subscribers/${kim.id}`)).body.data.name === "Kim Renamed" &&
        (await status(kim.id, single.id)) === "confirmed" &&
        (await status(kim.id, double.id)) === "unsubscribed" &&
        (await status(kim.id, hidden.id)) === "confirmed",
      "prefs-stored",
    );
    // Upstream's manage page lists only current subscriptions. B147 (D160, deliberate difference): production's
    // manage view is a preference center that offers every active public list, so the list Kim left is shown
    // again, unchecked, to opt back in.
    const revisited = (await visit(`${managed}?manage=true`)).text;
    check(
      revisited.includes(`value="${double.uuid}"`) === !reference &&
        !revisited.includes(`value="${double.uuid}" checked`),
      reference ? "prefs-unsubscribed-hidden" : "prefs-unsubscribed-offered-d160",
    );
    // B147 (D160, deliberate difference): a checked public list the subscriber is not on is joined, as the
    // public form would join it (single opt-in: unconfirmed, which is active). Upstream ignores a list UUID the
    // subscriber has no membership of.
    const extra = await createList("extra", "public", "single");
    const kept = (...more: Array<[string, string]>) =>
      new URLSearchParams([
        ["manage", "true"],
        ["name", "Kim Renamed"],
        ["l", single.uuid],
        ["l", extra.uuid],
        ...more,
      ]);
    const joined = await post(managed, kept());
    check(
      joined.status === 200 &&
        (await status(kim.id, extra.id)) === (reference ? undefined : "unconfirmed") &&
        (await status(kim.id, single.id)) === "confirmed",
      reference ? "prefs-optin-ignored" : "prefs-optin-d160",
    );
    // An attribute the page does not offer is never written, on both targets (B147, D160): upstream binds
    // name and lists only, and production with no preference fields configured offers none.
    const attribsBefore = JSON.stringify(
      (await call(`/api/subscribers/${kim.id}`)).body.data.attribs,
    );
    const unlisted = await post(
      managed,
      kept(["profile", "true"], ["attribs.role", "admin"], ["attribs", '{"role":"admin"}']),
    );
    check(
      unlisted.status === 200 &&
        JSON.stringify((await call(`/api/subscribers/${kim.id}`)).body.data.attribs) ===
          attribsBefore,
      "prefs-attribs-unlisted",
    );
    if (!reference) {
      // B147 (D160): the fields an admin chose, with their types and rules. Native: upstream has no such setting.
      const fields = [
        {
          key: "city",
          label: "City",
          type: "text",
          editable: true,
          required: true,
          min: 2,
          max: 40,
          options: [],
        },
        { key: "age", label: "Age", type: "number", editable: true, min: 13, max: 120 },
        {
          key: "format",
          label: "Format",
          type: "select",
          editable: true,
          options: ["html", "text"],
        },
        { key: "vip", label: "VIP", type: "boolean", editable: false },
      ];
      await withSetting("privacy.preference_fields", fields, async () => {
        const page = await visit(`${managed}?manage=true`);
        check(
          page.status === 200 &&
            page.text.includes('name="attribs.city"') &&
            page.text.includes('name="attribs.age"') &&
            page.text.includes('<option value="text"') &&
            !page.text.includes('name="attribs.vip"') &&
            page.text.includes('name="profile"'),
          "prefs-fields-page-d160",
        );
        const attribs = async () =>
          asBody<Record<string, unknown>>(
            (await call(`/api/subscribers/${kim.id}`)).body.data.attribs,
          );
        const profile = (city: string, age: string, ...more: Array<[string, string]>) =>
          kept(["profile", "true"], ["attribs.city", city], ["attribs.age", age], ...more);
        const valid = await post(
          managed,
          profile(
            " Oslo ",
            "30",
            ["attribs.format", "text"],
            ["attribs.vip", "true"],
            ["attribs.role", "admin"],
          ),
        );
        const stored = await attribs();
        check(
          valid.status === 200 &&
            stored.city === "Oslo" &&
            stored.age === 30 &&
            stored.format === "text" &&
            !("vip" in stored) &&
            !("role" in stored),
          "prefs-fields-valid-d160",
        );
        // B149d (D167): a refused save writes nothing at all. Each refused body also renames Kim, drops
        // `extra` (an unsubscribe) and checks `double`, which Kim left (a join); none of it happens.
        const snapshot = async () =>
          JSON.stringify({
            attribs: await attribs(),
            name: (await call(`/api/subscribers/${kim.id}`)).body.data.name,
            lists: await Promise.all(
              [single, double, extra].map((list) => status(kim.id, list.id)),
            ),
          });
        const unchanged = await snapshot();
        const refused = async (body: URLSearchParams, label: string) => {
          body.set("name", "Mallory");
          body.delete("l");
          body.append("l", single.uuid);
          body.append("l", double.uuid);
          const response = await post(managed, body);
          check(response.status === 400 && (await snapshot()) === unchanged, label);
        };
        await refused(profile("Oslo", "thirty"), "prefs-fields-type-d160");
        await refused(profile("Oslo", "5"), "prefs-fields-range-d160");
        await refused(profile("", "30"), "prefs-fields-required-d160");
        await refused(profile("Oslo", "30", ["attribs.format", "pdf"]), "prefs-fields-choice-d160");
        // Opting in to a double opt-in list sends today's opt-in mail and stays pending until confirmed:
        // one Kim left (rejoined) and one Kim was never on (joined).
        const fresh = await createList("fresh double", "public", "double");
        const before = (await mails(kim.email)).length;
        const optin = await post(managed, kept(["l", double.uuid], ["l", fresh.uuid]));
        check(
          optin.status === 200 &&
            (await status(kim.id, double.id)) === "unconfirmed" &&
            (await status(kim.id, fresh.id)) === "unconfirmed",
          "prefs-double-pending-d160",
        );
        const confirmMail = (await received(kim.email, before + 1)).find(
          (mail) => mail.Subject === "Confirm subscription",
        );
        check(confirmMail !== undefined, "prefs-double-mail-d160");
        check(
          (await status(kim.id, double.id)) === "unconfirmed" &&
            (await status(kim.id, fresh.id)) === "unconfirmed",
          "prefs-double-unconfirmed-d160",
        );
        const confirmed = await post(
          `/subscription/optin/${kim.uuid}`,
          new URLSearchParams([
            ["confirm", "true"],
            ["l", double.uuid],
            ["l", fresh.uuid],
          ]),
        );
        check(
          confirmed.status === 200 &&
            (await status(kim.id, double.id)) === "confirmed" &&
            (await status(kim.id, fresh.id)) === "confirmed",
          "prefs-double-confirmed-d160",
        );
        // Opting out of a list is the save without it.
        const optedOut = await post(
          managed,
          new URLSearchParams([
            ["manage", "true"],
            ["name", "Kim Renamed"],
            ["l", single.uuid],
            ["l", double.uuid],
          ]),
        );
        check(
          optedOut.status === 200 &&
            (await status(kim.id, extra.id)) === "unsubscribed" &&
            (await status(kim.id, double.id)) === "confirmed",
          "prefs-optout-d160",
        );
        // Reach path: a campaign's `{{ manage_url }}` opens this page with the fields.
        const ora = await createSubscriber("ora", [single.id], true);
        const oraCampaign = await pairedCampaign(
          ora,
          '<p><a href="{{ manage_url }}">Prefs</a></p>',
        );
        const oraMail = (await received(ora.email)).find((m) => m.Subject.includes("paired"));
        const oraLink = decodeEntities((await message(oraMail!.ID)).HTML).match(
          new RegExp(`https?://[^"]+/subscription/${oraCampaign}/${ora.uuid}\\?manage=true`),
        )?.[0];
        const oraPage = oraLink ? await visit(oraLink) : null;
        check(
          oraPage?.status === 200 &&
            oraPage.text.includes('class="manage-form"') &&
            oraPage.text.includes('name="attribs.city"') &&
            oraPage.text.includes(`value="${extra.uuid}"`),
          "prefs-reach-campaign-d160",
        );
        // Reach path: a transactional mail's `{{ manage_url }}` opens its manage view, which offers the lists and,
        // like the name (D137), no profile field.
        const template = await call("/api/templates", "POST", {
          name: `${marker} prefs tx`,
          type: "tx",
          subject: `${marker} prefs tx`,
          body: '<p><a href="{{ manage_url }}">Prefs</a></p>',
        });
        check(template.status === 200, "prefs-tx-template");
        try {
          check(
            (
              await call("/api/tx", "POST", {
                subscriber_id: ora.id,
                template_id: template.body.data.id,
              })
            ).status === 200,
            "prefs-tx-send",
          );
          const txMail = (await received(ora.email, 2)).find((m) => m.Subject.includes("prefs tx"));
          const txLink = decodeEntities((await message(txMail!.ID)).HTML).match(
            new RegExp(`https?://[^"]+/m/${uuidText}/unsubscribe/${ora.uuid}\\?manage=true`),
          )?.[0];
          const txPage = txLink ? await visit(txLink) : null;
          check(
            txPage?.status === 200 &&
              txPage.text.includes('class="manage-form"') &&
              txPage.text.includes(`value="${fresh.uuid}"`) &&
              !txPage.text.includes('name="attribs.city"'),
            "prefs-reach-tx-d160",
          );
          // B149d (D167): a transactional view offers double opt-in lists only; the single opt-in
          // list `extra`, which a campaign's view offers Ora above, is not offered here.
          check(
            txPage !== null && !txPage.text.includes(`value="${extra.uuid}"`),
            "prefs-tx-double-only-d167",
          );
        } finally {
          await call(`/api/templates/${template.body.data.id}`, "DELETE");
        }
      });
    }
    // Blocklist through the manage form. B123 (D126, deliberate difference): upstream's placeholder
    // page blocklists a subscriber UUID alone; production refuses that and blocklists through a
    // campaign the runner delivered to the subscriber.
    const lee = await createSubscriber("lee", [single.id, hidden.id], true);
    if (!reference) {
      const refused = await post(
        `/subscription/${dummy}/${lee.uuid}`,
        new URLSearchParams({ manage: "true", blocklist: "true", name: "Lee" }),
      );
      check(
        refused.status === 404 &&
          (await call(`/api/subscribers/${lee.id}`)).body.data.status === "enabled",
        "prefs-blocklist-placeholder",
      );
    }
    const leeCampaign = reference ? dummy : await pairedCampaign(lee);
    const blocked = await post(
      `/subscription/${leeCampaign}/${lee.uuid}`,
      new URLSearchParams({ manage: "true", blocklist: "true", name: "Lee" }),
    );
    // B130 (D128, deliberate difference): upstream's box blocklists the person. Here "Unsubscribe from all
    // mailing lists" unsubscribes from every list and records a marketing suppression, and the status stays
    // enabled, so transactional mail keeps flowing. The reference run keeps upstream's answer.
    check(
      blocked.status === 200 &&
        blocked.text.includes("You have unsubscribed successfully.") &&
        (await call(`/api/subscribers/${lee.id}`)).body.data.status ===
          (reference ? "blocklisted" : "enabled") &&
        (await status(lee.id, hidden.id)) === "unsubscribed",
      reference ? "prefs-blocklist" : "prefs-all-lists-d128",
    );
    const leePage = await visit(`/subscription/${leeCampaign}/${lee.uuid}`);
    check(
      leePage.status === 200 &&
        leePage.text.includes(
          reference
            ? "Permanently unsubscribed."
            : "You are already unsubscribed from these emails",
        ),
      reference ? "prefs-blocklisted-page" : "prefs-all-lists-page",
    );
    // B147 (D160): a subscriber who left every list cannot opt back in from the manage view. Upstream blocklisted
    // Lee and ignores a list it has no open membership of; production suppressed Lee (D128) and offers no list.
    const leeSave = await post(
      `/subscription/${leeCampaign}/${lee.uuid}`,
      new URLSearchParams([
        ["manage", "true"],
        ["name", "Lee"],
        ["l", single.uuid],
        ["l", extra.uuid],
      ]),
    );
    check(
      leeSave.status === 200 &&
        (await status(lee.id, single.id)) === "unsubscribed" &&
        (await status(lee.id, extra.id)) === undefined,
      reference ? "prefs-blocklisted-lee-no-optin" : "prefs-suppressed-no-optin-d160",
    );
    if (!reference) {
      const leeManage = await visit(`/subscription/${leeCampaign}/${lee.uuid}?manage=true`);
      check(
        leeManage.status === 200 &&
          !leeManage.text.includes(`value="${single.uuid}"`) &&
          !leeManage.text.includes(`value="${extra.uuid}"`),
        "prefs-suppressed-offers-none-d160",
      );
    }
    // An admin-blocklisted subscriber cannot opt in either, on both targets.
    const pia = await createSubscriber("pia", [single.id], true);
    const piaCampaign = reference ? dummy : await pairedCampaign(pia);
    check(
      (await call(`/api/subscribers/${pia.id}/blocklist`, "PUT")).status === 200,
      "pia-blocklist",
    );
    const piaSave = await post(
      `/subscription/${piaCampaign}/${pia.uuid}`,
      new URLSearchParams([
        ["manage", "true"],
        ["name", "Pia"],
        ["l", single.uuid],
        ["l", extra.uuid],
      ]),
    );
    check(
      piaSave.status === 200 &&
        (await status(pia.id, single.id)) === "unsubscribed" &&
        (await status(pia.id, extra.id)) === undefined,
      "prefs-blocklisted-no-optin",
    );
    // The dummy campaign (the opt-in mail's unsubscribe link) ends unconfirmed memberships.
    const mia = await createSubscriber("mia", [single.id, double.id]);
    await received(mia.email);
    check(
      (
        await call(`/api/subscribers/lists/${mia.id}`, "PUT", {
          ids: [mia.id],
          action: "add",
          target_list_ids: [single.id],
          status: "confirmed",
        })
      ).status === 200,
      "mia-confirm",
    );
    check((await post(`/subscription/${dummy}/${mia.uuid}`)).status === 200, "dummy-post");
    check(
      (await status(mia.id, double.id)) === "unsubscribed" &&
        (await status(mia.id, single.id)) === "confirmed",
      "dummy-unsub-unconfirmed",
    );
    // B117f (D137, deliberate difference, 07): the placeholder link ends pending double opt-ins only. Upstream ends
    // every unconfirmed membership, so its unconfirmed single opt-in list is ended there and kept here.
    const nia = await createSubscriber("nia", [single.id, double.id]);
    await received(nia.email);
    check((await post(`/subscription/${dummy}/${nia.uuid}`)).status === 200, "dummy-post-d137");
    check(
      (await status(nia.id, double.id)) === "unsubscribed" &&
        (await status(nia.id, single.id)) === (reference ? "unsubscribed" : "unconfirmed"),
      "dummy-keeps-single-unconfirmed-d137",
    );
    // Forged UUIDs.
    check((await visit(`/subscription/${dummy}/${missing}`)).status === 404, "prefs-forged");
    check((await post(`/subscription/${dummy}/${missing}`)).status === 404, "prefs-forged-post");
    check((await visit(`/subscription/nope/${kim.uuid}`)).status === 400, "prefs-bad-camp");

    // Export: a data file by mail, nothing in the response.
    const noa = await createSubscriber("noa", [single.id, hidden.id], true);
    const exported = await post(await privacyPath(noa, "export"));
    check(
      exported.status === 200 &&
        exported.text.includes("Your data has been e-mailed to you as an attachment.") &&
        !exported.text.includes(noa.email),
      "export",
    );
    // Production's paired campaign mailed Noa too: wait for both, and take the export by its subject.
    // B126 (D123, deliberate difference): production's subject names the site; upstream's is "Your data".
    const exportSubject = reference ? "Your data" : "Your data from Mailing list";
    const noaMail = (await received(noa.email, reference ? 1 : 2)).find(
      (m) => m.Subject === exportSubject,
    );
    check(noaMail?.Subject === exportSubject, "export-subject");
    const noaMessage = await message(noaMail!.ID);
    check(noaMessage.Attachments.length === 1, "export-attachment");
    const attachment = noaMessage.Attachments[0]!;
    check(
      attachment.FileName === "data.json" && attachment.ContentType.includes("application/json"),
      "export-attachment-type",
    );
    const data = JSON.parse(
      Buffer.from(
        await (
          await mailpit(
            `/api/v1/message/${encodeURIComponent(noaMail!.ID)}/part/${encodeURIComponent(attachment.PartID)}`,
          )
        ).arrayBuffer(),
      ).toString("utf-8"),
    );
    check(
      data.profile[0].email === noa.email &&
        data.profile[0].uuid === noa.uuid &&
        // Production's paired list (privacyPath) is one more subscription of Noa's.
        data.subscriptions.length === (reference ? 2 : 3) &&
        asBody<{ subscriptions: Array<{ name: string }> }>(data).subscriptions.some(
          (s) => s.name === single.name,
        ) &&
        asBody<{ subscriptions: Array<{ name: string }> }>(data).subscriptions.some(
          (s) => s.name === "Private list",
        ) &&
        !JSON.stringify(data).includes(hidden.name) &&
        Array.isArray(data.campaign_views) &&
        Array.isArray(data.link_clicks) &&
        // D-public-export: sends and events are native additions.
        (reference || (Array.isArray(data.sends) && Array.isArray(data.events))),
      "export-data",
    );
    check((await post(`/subscription/export/${missing}`)).status === 404, "export-forged");
    // B123 (D126): production retires the sub-only path, so any value there is a 404, not a 400.
    check(
      (await post("/subscription/export/nope")).status === (reference ? 400 : 404),
      "export-bad-uuid",
    );
    // B125 (deliberate difference, 07): a repeat export inside the throttle window answers the same
    // page as the first, so the answer reveals nothing; the mail count is checked on the clock in
    // test/public/public.test.ts. Upstream has no throttle, so it is production only.
    if (!reference) {
      const again = await post(await privacyPath(noa, "export"));
      check(again.status === 200 && again.text === exported.text, "export-throttled-same-answer");
    }
    // B125 (deliberate difference, 07): personal pages send the hardening headers; upstream sends none.
    if (!reference) {
      const page = await visit(`/subscription/${dummy}/${noa.uuid}?manage=true`);
      const csp = page.headers.get("content-security-policy") ?? "";
      check(
        page.headers.get("cache-control") === "no-store" &&
          page.headers.get("referrer-policy") === "no-referrer" &&
          page.headers.get("x-frame-options") === "DENY" &&
          csp.includes("frame-ancestors 'none'"),
        "personal-page-headers",
      );
      // B125 (lead decisions, D122): the signup form shows no subscriber data, so it may be framed.
      const signup = await visit("/subscription/form");
      check(
        signup.headers.get("cache-control") === "no-store" &&
          signup.headers.get("referrer-policy") === "no-referrer" &&
          signup.headers.get("x-frame-options") === null &&
          !(signup.headers.get("content-security-policy") ?? "").includes("frame-ancestors"),
        "signup-form-frameable",
      );
    }

    // Wipe.
    const oli = await createSubscriber("oli", [single.id], true);
    // B126 (D123, deliberate difference): production asks first on its own page and deletes nothing
    // until the confirmed POST; upstream deletes on the first POST.
    if (!reference) {
      const asked = await post(await privacyPath(oli, "wipe", false));
      check(
        asked.status === 200 &&
          asked.text.includes("Delete your email data?") &&
          (await call(`/api/subscribers/${oli.id}`)).status === 200,
        "wipe-asks",
      );
    }
    const wiped = await post(await privacyPath(oli, "wipe"));
    check(
      wiped.status === 200 &&
        wiped.text.includes(
          reference
            ? "Your subscriptions and all associated data have been removed."
            : "Your email data has been deleted.",
        ),
      "wipe",
    );
    check((await call(`/api/subscribers/${oli.id}`)).status === 400, "wipe-gone");
    owned.subscribers.delete(oli.id);
    check((await post(`/subscription/wipe/${oli.uuid}`)).status === 404, "wipe-repeat");
    check((await post(`/subscription/wipe/${missing}`)).status === 404, "wipe-forged");
    // B124 (D125, deliberate difference): a wiped address is suppressed. Creating it again takes no
    // list in production, where upstream re-subscribes it to the list it had; the answer names the lists.
    const recreated = await call("/api/subscribers", "POST", {
      email: oli.email,
      name: "Oli",
      lists: [single.id],
    });
    check(
      recreated.status === 200 && recreated.body.data.lists.length === (reference ? 1 : 0),
      "wipe-suppresses-create",
    );
    owned.subscribers.add(recreated.body.data.id);
    if (!reference) {
      // D25: every subscriber deletion anonymizes the retained send journal.
      const created = await call("/api/templates", "POST", {
        name: `tx-${marker}`,
        type: "tx",
        subject: "Receipt",
        body: "<p>Receipt</p>",
      });
      check(created.status === 200, "wipe-template");
      const removals: Array<[string, (who: { id: number; uuid: string }) => Promise<number>]> = [
        ["wipe", async (who) => (await post(await privacyPath(who, "wipe"))).status],
        [
          "bulk",
          async (who) =>
            (
              await call("/api/subscribers/query/delete", "POST", {
                query: `subscribers.id = ${who.id}`,
              })
            ).status,
        ],
      ];
      for (const [label, remove] of removals) {
        const who = await createSubscriber(`anon-${label}`, [single.id], true);
        const sent = await call("/api/tx", "POST", {
          subscriber_email: who.email,
          template_id: created.body.data.id,
        });
        check(sent.status === 200, `anon-${label}-send`);
        await received(who.email);
        const listed = await call(`/api/sends?subscriber_id=${who.id}`);
        const send = asBody<number>(listed.body.data.results[0].id);
        check((await remove(who)) === 200, `anon-${label}-remove`);
        owned.subscribers.delete(who.id);
        const row = (await call(`/api/sends/${send}`)).body.data;
        check(
          row.to_email === "" && row.subscriber_id === null && row.status === "sent",
          `anon-${label}-row`,
        );
      }
      check(
        (await call(`/api/templates/${created.body.data.id}`, "DELETE")).status === 200,
        "anon-end",
      );
    }

    // A finished campaign: view in browser, template URLs and the archive.
    const reader = await createSubscriber("reader", [single.id], true);
    const templates = asBody<Array<{ id: number; name: string; is_default: boolean }>>(
      (await call("/api/templates?no_body=true")).body.data,
    );
    const archiveTemplate = templates.find((t) => t.name === "Default archive template")!.id;
    const defaultTemplate = templates.find((t) => t.is_default)!.id;
    const urls = reference
      ? `<a href="{{ MessageURL }}">view</a> <a href="{{ ManageURL }}">manage</a> <a href="{{ ArchiveURL }}">all</a> <a href="{{ OptinURL }}">confirm</a> Hi {{ .Subscriber.FirstName }}`
      : `<a href="{{ message_url }}">view</a> <a href="{{ manage_url }}">manage</a> <a href="{{ archive_url }}">all</a> <a href="{{ optin_url }}">confirm</a> Hi {{ subscriber.first_name }}`;
    const created = await call("/api/campaigns", "POST", {
      name: `${marker} campaign`,
      subject: `${marker} subject`,
      lists: [single.id],
      type: "regular",
      content_type: "html",
      messenger: "email",
      from_email: settings["app.from_email"][0],
      body: urls,
      template_id: defaultTemplate,
      archive: true,
      archive_template_id: archiveTemplate,
      archive_meta: { name: "Archive Reader", email: "archive@example.test" },
      archive_slug: `${marker}-slug`,
    });
    check(created.status === 200, "campaign-create");
    const campaign = asBody<{ id: number; uuid: string }>(created.body.data);
    owned.campaigns.push(campaign.id);

    const view = `/campaign/${campaign.uuid}/${reader.uuid}`;
    const draftView = await visit(view);
    // B123 r1 (D126, deliberate difference): a view in browser pairs a subscriber the campaign was
    // delivered to. Upstream shows an undelivered draft to any subscriber UUID; production answers 404.
    check(
      reference
        ? draftView.status === 200 && draftView.headers.get("x-robots-tag") === "noindex"
        : draftView.status === 404,
      "view-draft",
    );
    // Upstream falls through to a 500 page; a forged UUID is a safe 404 here.
    check(
      (await visit(`/campaign/${campaign.uuid}/${missing}`)).status === (reference ? 500 : 404),
      "view-no-sub",
    );
    check((await visit(`/campaign/${missing}/${reader.uuid}`)).status === 404, "view-no-camp");
    check((await visit(`/campaign/nope/${reader.uuid}`)).status === 400, "view-bad-uuid");
    const notYet = await visit(`/archive/${campaign.uuid}`);
    // D-public-archive-draft: upstream publishes an unsent draft by its UUID or slug.
    check(notYet.status === (reference ? 200 : 404), "archive-draft-hidden");
    check(
      (
        await call(`/api/campaigns/${campaign.id}/status`, "PUT", {
          status: "running",
        })
      ).status === 200,
      "campaign-start",
    );
    let finishing = "";
    await untilState(
      async () =>
        (finishing = (await call(`/api/campaigns/${campaign.id}`)).body.data.status) === "finished",
      { label: "campaign-finish", progress: () => finishing, stallMs: 10_000 },
    );
    const [readerMail] = (await received(reader.email)).filter(
      (m) => m.Subject === `${marker} subject`,
    );
    check(readerMail, "campaign-mail");
    const readerHtml = decodeEntities((await message(readerMail!.ID)).HTML);
    check(
      readerHtml.includes(`href="${rootUrl}/campaign/${campaign.uuid}/${reader.uuid}"`) &&
        readerHtml.includes(
          `href="${rootUrl}/subscription/${campaign.uuid}/${reader.uuid}?manage=true"`,
        ) &&
        readerHtml.includes(`href="${rootUrl}/archive"`) &&
        // Upstream appends an empty query mark; the link resolves identically.
        readerHtml.includes(
          `href="${rootUrl}/subscription/optin/${reader.uuid}${reference ? "?" : ""}"`,
        ),
      "campaign-urls",
    );
    const viewed = await visit(view);
    check(
      viewed.status === 200 &&
        viewed.headers.get("content-type")?.toLowerCase().startsWith("text/html") &&
        viewed.text.includes(`/campaign/${campaign.uuid}/${reader.uuid}`) &&
        viewed.text.includes("Hi reader"),
      "view",
    );

    // Archive API, list page, feed, single and latest pages. Only sample data shows.
    const archive = await visit("/api/public/archive?per_page=50");
    const archived = JSON.parse(archive.text).data;
    const entry = asBody<{ results: Array<{ uuid: string; [field: string]: any }> }>(
      archived,
    ).results.find((r) => r.uuid === campaign.uuid);
    check(
      archive.status === 200 &&
        entry?.subject === `${marker} subject` &&
        entry.content === "" &&
        entry.url === `${rootUrl}/archive/${marker}-slug` &&
        typeof entry.created_at === "string" &&
        archived.per_page === 50 &&
        archived.page === 1 &&
        archived.total >= 1,
      "archive-api",
    );
    const archivePage = await visit("/archive");
    check(
      archivePage.status === 200 &&
        archivePage.text.includes(`href="${rootUrl}/archive/${marker}-slug"`) &&
        archivePage.text.includes(`${marker} subject`) &&
        archivePage.text.includes("Mailing list archive") &&
        archivePage.text.includes(`${rootUrl}/archive.xml`),
      "archive-page",
    );
    const feed = await visit("/archive.xml");
    check(
      feed.status === 200 &&
        feed.text.includes('<rss version="2.0"') &&
        feed.text.includes(`<title>${marker} subject</title>`) &&
        feed.text.includes(`<link>${rootUrl}/archive/${marker}-slug</link>`) &&
        feed.text.includes("<description>Mailing list archive</description>"),
      "archive-feed",
    );
    const bySlug = await visit(`/archive/${marker}-slug`);
    const byUuid = await visit(`/archive/${campaign.uuid}`);
    check(
      bySlug.status === 200 &&
        byUuid.status === 200 &&
        bySlug.text.includes("Hi Archive") &&
        !bySlug.text.includes(reader.email) &&
        !bySlug.text.includes(reader.uuid),
      "archive-single",
    );
    const latest = await visit("/archive/latest");
    check(latest.status === 200 && latest.text.includes("Hi Archive"), "archive-latest");
    check((await visit(`/archive/${missing}`)).status === 404, "archive-missing");
    check((await visit(`/archive/no-such-${marker}`)).status === 404, "archive-missing-slug");
    const pageTwo = await visit("/api/public/archive?page=5000&per_page=1");
    check(
      pageTwo.status === 200 && JSON.parse(pageTwo.text).data.results.length === 0,
      "archive-past-end",
    );

    // Custom appearance.
    if (reference) {
      await withSetting("appearance.public.custom_css", `/* ${marker} */`, async () => {
        const css = await visit("/public/custom.css");
        check(
          css.status === 200 &&
            css.headers.get("content-type") === "text/css; charset=utf-8" &&
            css.text === `/* ${marker} */`,
          "custom-css",
        );
      });
    } else {
      // D201 (deliberate difference): the public custom CSS and JS are the instance admin's to
      // write (`PUT /api/instance/projects/{slug}/appearance`); a project's settings API, with any
      // credential, refuses a change by name with 403, and the stored value stays.
      for (const key of ["appearance.public.custom_css", "appearance.public.custom_js"]) {
        const refused = await call(`/api/settings/${key}`, "PUT", `/* ${marker} */`);
        check(
          refused.status === 403 && String(refused.body.message).includes(key),
          `custom-refused-d201-${key.slice("appearance.public.".length)}`,
        );
      }
      const css = await visit("/public/custom.css");
      check(
        css.status === 200 &&
          css.headers.get("content-type") === "text/css; charset=utf-8" &&
          !css.text.includes(marker),
        "custom-css-d201",
      );
    }
    // B172 (D200, deliberate difference): this host is the instance's, where the instance login's
    // credentials are typed, so production answers the primary project's custom JS as an empty
    // script; upstream serves the setting.
    if (reference) {
      await withSetting("appearance.public.custom_js", `/* ${marker} */`, async () => {
        const js = await visit("/public/custom.js");
        check(
          js.status === 200 &&
            js.headers.get("content-type") === "application/javascript; charset=utf-8" &&
            js.text === `/* ${marker} */`,
          "custom-js-d200",
        );
      });
    } else {
      const js = await visit("/public/custom.js");
      check(
        js.status === 200 &&
          js.headers.get("content-type") === "application/javascript; charset=utf-8" &&
          js.text === "",
        "custom-js-d200",
      );
    }
    check((await visit("/subscription/form")).text.includes("/public/custom.css"), "custom-link");

    // Settings gates.
    await withSetting("app.enable_public_subscription_page", false, async () => {
      check((await visit("/subscription/form")).status === 404, "gate-form-page");
      check(
        (await post("/subscription/form", new URLSearchParams({ email: address("gate") })))
          .status === 404,
        "gate-form-post",
      );
      const api = await postJson("/api/public/subscription", {
        email: address("gate"),
        list_uuids: [single.uuid],
      });
      check(
        api.status === 400 && JSON.parse(api.text).message === "That feature is not available.",
        "gate-api",
      );
      check((await visit("/api/public/lists")).status === 200, "gate-lists-open");
    });
    await withSetting("security.trusted_urls", ["https://example.test/thanks"], async () => {
      const trusted = await post(
        "/subscription/form",
        new URLSearchParams({
          email: address("next"),
          l: single.uuid,
          next: "https://example.test/thanks",
        }),
      );
      check(
        trusted.status === 303 && trusted.headers.get("location") === "https://example.test/thanks",
        "next-trusted",
      );
      const foreign = await post(
        "/subscription/form",
        new URLSearchParams({
          email: address("next2"),
          l: single.uuid,
          next: "https://attacker.test/",
        }),
      );
      check(foreign.status === 200 && !foreign.headers.get("location"), "next-foreign");
      // Upstream's CORS for origins of trusted URLs, on the public API.
      const origin = { origin: "https://example.test" };
      const read = await visit("/api/public/lists", { headers: origin });
      check(
        read.status === 200 &&
          read.headers.get("access-control-allow-origin") === "https://example.test" &&
          read.headers.get("vary") === "Origin",
        "cors-read",
      );
      const preflight = await visit("/api/public/subscription", {
        method: "OPTIONS",
        headers: { ...origin, "access-control-request-method": "POST" },
      });
      check(
        preflight.status === 204 &&
          preflight.headers.get("access-control-allow-origin") === "https://example.test" &&
          preflight.headers.get("access-control-allow-methods") ===
            "GET,HEAD,PUT,PATCH,POST,DELETE" &&
          preflight.headers.get("access-control-allow-headers") ===
            "Origin,Content-Type,Accept,Authorization" &&
          preflight.headers.get("vary") ===
            "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
        "cors-preflight",
      );
      const denied = await visit("/api/public/subscription", {
        method: "OPTIONS",
        headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
      });
      check(
        denied.status === 204 && !denied.headers.get("access-control-allow-origin"),
        "cors-foreign",
      );
      const invalid = await visit("/api/public/subscription", {
        method: "POST",
        headers: { ...origin, "content-type": "application/json" },
        body: "{}",
      });
      check(
        invalid.status === 400 &&
          invalid.headers.get("access-control-allow-origin") === "https://example.test",
        "cors-error",
      );
      // A pasted form loads the ALTCHA widget as a module script, which a browser fetches in
      // CORS mode: the trusted origin gets the same header, another origin none.
      const widget = await visit("/public/static/altcha.umd.js", { headers: origin });
      check(
        widget.status === 200 &&
          widget.headers.get("access-control-allow-origin") === "https://example.test" &&
          widget.headers.get("vary")?.includes("Origin"),
        "cors-widget",
      );
      const widgetForeign = await visit("/public/static/altcha.umd.js", {
        headers: { origin: "https://evil.example" },
      });
      check(
        widgetForeign.status === 200 && !widgetForeign.headers.get("access-control-allow-origin"),
        "cors-widget-foreign",
      );
      await adminSubscriber(`next-${marker}@example.test`);
      await adminSubscriber(`next2-${marker}@example.test`);
    });
    if (!reference) {
      // D60: forwarded addresses count only from a configured proxy, for public and login limits.
      const signup = (client: string) =>
        visit("/api/public/subscription", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": client },
          body: "{}",
        });
      const login = (client: string) =>
        visit("/admin/login", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-forwarded-for": client,
          },
          body: "username=nobody&password=wrong",
        });
      const budget = { subscribe: 3, optin: 60, unsubscribe: 300, privacy: 10 };
      for (const bad of ["not-an-ip", "10.0.0.0/33", "0.0.0.0/0", "::/0", "1.2.3.4/8/8"]) {
        check(
          (await call("/api/settings/security.trusted_proxies", "PUT", [bad])).status === 400,
          "proxy-invalid",
        );
      }
      check(
        (
          await call("/api/settings/security.public_rate_limit", "PUT", {
            ...budget,
            subscribe: 0,
          })
        ).status === 400,
        "budget-invalid",
      );
      await withSetting("security.public_rate_limit", budget, async () => {
        await withSetting("security.trusted_proxies", ["127.0.0.0/8", "::1"], async () => {
          for (let i = 0; i < 3; i++) {
            check((await signup("203.0.113.1")).status === 400, "proxy-own-budget");
          }
          const limited = await signup("203.0.113.1");
          check(
            limited.status === 429 && Number(limited.headers.get("retry-after")) > 0,
            "proxy-limited",
          );
          check((await signup("203.0.113.2")).status === 400, "proxy-other-visitor");
          check((await signup("9.9.9.9, 203.0.113.1")).status === 429, "proxy-spoofed-prefix");
          for (let i = 0; i < 20; i++) {
            check((await login("203.0.113.3")).status !== 429, "proxy-login-budget");
          }
          const locked = await login("203.0.113.3");
          check(
            locked.status === 429 && Number(locked.headers.get("retry-after")) > 0,
            "proxy-login-limited",
          );
          check((await login("203.0.113.4")).status !== 429, "proxy-login-other");
        });
        // Without a configured proxy the same header is only client input.
        // The peer spent budget above, so new header values only ever reach its one limit.
        for (let i = 0; i < 3; i++) {
          await signup(`198.51.100.${i}`);
        }
        check((await signup("198.51.100.200")).status === 429, "proxy-untrusted-limited");
      });
    }
    await withSetting("privacy.domain_blocklist", ["blocked.example"], async () => {
      const response = await postJson("/api/public/subscription", {
        email: `someone-${marker}@blocked.example`,
        list_uuids: [single.uuid],
      });
      check(
        response.status === 400 &&
          JSON.parse(response.text).message === "The e-mail domain is blocklisted.",
        "gate-blocklist",
      );
    });
    await withSetting("privacy.allow_preferences", false, async () => {
      const off = await visit(`${prefs}?manage=true`);
      check(
        off.status === 200 &&
          off.text.includes('class="unsub-form"') &&
          !off.text.includes('href="?manage=true"') &&
          !off.text.includes('class="manage-form"'),
        "gate-prefs-page",
      );
      check(
        (await post(prefs, new URLSearchParams({ manage: "true", name: "X" }))).status === 400,
        "gate-prefs-post",
      );
    });
    await withSetting("privacy.allow_export", false, async () => {
      check((await post(await privacyPath(noa, "export"))).status === 400, "gate-export");
      const withoutExport = await visit(`/subscription/${dummy}/${noa.uuid}`);
      check(!withoutExport.text.includes('value="export"'), "gate-export-page");
    });
    await withSetting("privacy.allow_wipe", false, async () => {
      check((await post(await privacyPath(noa, "wipe"))).status === 400, "gate-wipe");
      check((await call(`/api/subscribers/${noa.id}`)).status === 200, "gate-wipe-kept");
    });
    await withSetting("app.send_optin_confirmation", false, async () => {
      const email = address("quiet");
      const quiet = await postJson("/api/public/subscription", {
        email,
        list_uuids: [double.uuid],
      });
      // Without the confirmation hook no signup reports an opt-in.
      check(
        quiet.status === 200 && JSON.parse(quiet.text).data.has_optin === false,
        "gate-no-optin-mail",
      );
      await adminSubscriber(email);
      await Bun.sleep(200);
      check((await mails(email)).length === 0, "gate-no-mail");
    });
    await withSetting("app.show_optin_page", false, async () => {
      const rae = await createSubscriber("rae", [double.id]);
      const direct = await visit(`/subscription/optin/${rae.uuid}`);
      // D-public-get-confirm: GET never confirms, even with the page setting off.
      check(
        direct.status === 200 &&
          (await status(rae.id, double.id)) === (reference ? "confirmed" : "unconfirmed"),
        "gate-optin-page",
      );
    });
    await withSetting("privacy.record_optin_ip", true, async () => {
      const sam = await createSubscriber("sam", [double.id]);
      const headers = { ...form, "x-forwarded-for": "203.0.113.7" };
      await visit(`/subscription/optin/${sam.uuid}`, {
        method: "POST",
        headers,
        body: "confirm=true",
      });
      const stored = (await membership(sam.id, double.id))?.subscription_meta?.optin_ip;
      // D-public-optin-ip: the transport peer, not a client-supplied header.
      check(stored === (reference ? "203.0.113.7" : "127.0.0.1"), "gate-optin-ip");
    });
    await withSetting("app.enable_public_archive", false, async () => {
      check((await visit("/archive")).status === 404, "gate-archive");
      check((await visit("/archive.xml")).status === 404, "gate-archive-xml");
      check((await visit(`/archive/${campaign.uuid}`)).status === 404, "gate-archive-one");
      check((await visit("/archive/latest")).status === 404, "gate-archive-latest");
      check((await visit("/api/public/archive")).status === 404, "gate-archive-api");
    });

    // B4 CAPTCHA. ALTCHA is solved here as a widget does; hCaptcha is only checked up to the
    // point where upstream would call hcaptcha.com, which tests never do. Expiry needs the
    // injected clock and is in test/public/captcha.test.ts.
    const captchaChecks = async () => {
      const hcaptcha = { enabled: false, key: "", secret: "" };
      await withSetting(
        "security.captcha",
        { altcha: { enabled: true, complexity: 1000 }, hcaptcha },
        async () => {
          const issued = await visit("/api/public/captcha/altcha");
          const challenge = asBody<AltchaChallenge>(JSON.parse(issued.text));
          check(
            issued.status === 200 &&
              issued.headers.get("content-type") === "application/json" &&
              Object.keys(challenge).join() === "parameters,signature" &&
              Object.keys(challenge.parameters).join() ===
                "algorithm,nonce,salt,cost,keyLength,keyPrefix,expiresAt" &&
              challenge.parameters.algorithm === "SHA-256" &&
              challenge.parameters.cost === 1 &&
              challenge.parameters.keyLength === 32 &&
              /^[0-9a-f]{32}$/.test(challenge.parameters.keyPrefix) &&
              /^[0-9a-f]{32}$/.test(challenge.parameters.salt) &&
              /^[0-9a-f]{32}$/.test(challenge.parameters.nonce) &&
              /^[0-9a-f]{64}$/.test(challenge.signature) &&
              Math.abs(challenge.parameters.expiresAt - (Date.now() / 1000 + 300)) < 30,
            "altcha-challenge",
          );
          const solution = solveAltcha(challenge);
          check(solution.counter <= 1000, "altcha-counter");
          const page = await visit("/subscription/form");
          check(
            page.text.includes(
              `<altcha-widget challenge="${rootUrl}/api/public/captcha/altcha"></altcha-widget>`,
            ) &&
              /<script type="module" src="[^"]*\/public\/static\/altcha\.umd\.js[^"]*"/.test(
                page.text,
              ),
            "altcha-form-page",
          );
          const signup = (email: string, extra: Record<string, string>) =>
            post("/subscription/form", new URLSearchParams({ email, l: single.uuid, ...extra }));
          check(invalid(await signup(address("altcha-none"), {})), "altcha-missing");
          const payload = altchaPayload(challenge, solution);
          const tampered = altchaPayload(challenge, { ...solution, counter: solution.counter + 1 });
          check(
            invalid(await signup(address("altcha-bad"), { altcha: tampered })),
            "altcha-tampered",
          );
          check(invalid(await signup(address("altcha-junk"), { altcha: "%%%" })), "altcha-junk");
          const solvedEmail = address("altcha-ok");
          const solved = await signup(solvedEmail, { altcha: payload });
          check(
            solved.status === 200 && solved.text.includes("Subscribed successfully."),
            "altcha-solved",
          );
          check((await adminSubscriber(solvedEmail))?.lists.length === 1, "altcha-stored");
          const replayEmail = address("altcha-replay");
          check(invalid(await signup(replayEmail, { altcha: payload })), "altcha-replay");
          check(!(await adminSubscriber(replayEmail)), "altcha-replay-not-stored");
          const api = await postJson("/api/public/subscription", {
            email: address("altcha-api"),
            list_uuids: [single.uuid],
          });
          check(api.status === 200, "altcha-api-without-captcha");
        },
      );
      await withSetting(
        "security.captcha",
        {
          altcha: { enabled: false, complexity: 300_000 },
          hcaptcha: { enabled: true, key: "site-key", secret: "" },
        },
        async () => {
          check((await visit("/api/public/captcha/altcha")).status === 404, "hcaptcha-no-altcha");
          const page = await visit("/subscription/form");
          check(
            page.text.includes('<div class="h-captcha" data-sitekey="site-key"></div>') &&
              page.text.includes('<script src="https://js.hcaptcha.com/1/api.js" async defer>') &&
              !page.text.includes("altcha-widget"),
            "hcaptcha-form-page",
          );
          const missing = await post(
            "/subscription/form",
            new URLSearchParams({ email: address("hcaptcha-none"), l: single.uuid }),
          );
          check(
            missing.status === 400 && missing.text.includes("Invalid CAPTCHA."),
            "hcaptcha-missing",
          );
        },
      );
    };
    // The subscribe budget is native; the checks above must not meet it.
    if (reference) {
      await captchaChecks();
    } else {
      await withSetting(
        "security.public_rate_limit",
        { ...settings["security.public_rate_limit"], subscribe: 1000 },
        captchaChecks,
      );
    }

    if (target.restart) {
      await target.restart();
      check((await status(bobRow.id, double.id)) === "confirmed", "restart");
    }

    // Excess public requests get 429 per peer; these bad addresses write nothing.
    if (!reference) {
      let limited: Awaited<ReturnType<typeof post>> | undefined;
      for (let i = 0; i < 40 && !limited; i++) {
        const response = await post("/subscription/form", "email=bad&l=" + single.uuid);
        if (response.status === 429) {
          limited = response;
        }
      }
      check(limited?.headers.get("retry-after"), "rate-limit");
    }
  } finally {
    for (const [key, value] of originals) {
      await setSetting(key, value);
    }
    for (const id of owned.campaigns) {
      const response = await call(`/api/campaigns/${id}`, "DELETE");
      if (response.status !== 200 && response.status !== 400) {
        cleanupFailures += 1;
      }
    }
    for (const id of owned.subscribers) {
      const response = await call(`/api/subscribers/${id}`, "DELETE");
      if (response.status !== 200 && response.status !== 400) {
        cleanupFailures += 1;
      }
    }
    for (const id of owned.lists) {
      if ((await call(`/api/lists/${id}`, "DELETE")).status !== 200) {
        cleanupFailures += 1;
      }
    }
    for (const email of owned.addresses) {
      for (const found of await mails(email).catch(() => [])) {
        await mailpit("/api/v1/messages", {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ IDs: [found.ID] }),
        }).catch(() => {});
      }
    }
  }
  if (cleanupFailures > 0) {
    throw new Error("FAIL public-cleanup");
  }
}

if (import.meta.main) {
  try {
    if (process.argv[2] !== "reference") {
      throw new Error("Invalid mode");
    }
    const {
      REFERENCE_URL: baseUrl,
      REFERENCE_API_USER: user,
      REFERENCE_API_TOKEN: token,
    } = process.env;
    if (!baseUrl || !user || !token) {
      throw new Error("Missing reference credentials");
    }
    await runPublicContract({
      mode: "reference",
      baseUrl,
      credentials: { user, token },
    });
    process.stdout.write("PASS public reference contract\n");
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error && /^FAIL [a-zA-Z0-9-]+$/.test(error.message) ? error.message : `Public contract failed: ${error instanceof Error ? error.message : ""}`}\n`,
    );
    process.exitCode = 1;
  }
}
