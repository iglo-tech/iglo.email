import { prefixHint, validPrefix } from "@/intake/keys";
import { isIP } from "node:net";
import { validateAbsoluteUrl } from "@/config/bootstrap";
import { validateDKIM } from "@/settings/dkim";
import { isMask, keptSecret, mask } from "@/settings/secret";
import { validTrustedURL } from "@/settings/url";
// Settings model and transformations adapted from listmonk models/settings.go and cmd/settings.go at 6fcd95f.
import { defaults } from "@/settings/defaults";
import { trimSpace } from "@/lists/store";
import { simpleLower } from "@/subscribers/unicode-lower";
import { validFromAddress } from "@/settings/mail";
import { goDuration, intervalStart, sessionDuration } from "@/settings/duration";
import { cronError } from "@/settings/cron";
import { cloneJson, int64, Members } from "@/settings/json";
import { validTopicArn } from "@/bounces/ses";
import { parseProxy } from "@/server/client-address";
import { HttpError } from "@/server/response";
import { settingSides } from "@/settings/keys";
import { sanitizeEmail } from "@/subscribers/email";
import { normalizeLocalDomain } from "@/projects/domains";
import { normalizeValidationSettings } from "@/validation/settings";
import { validateFilterRules } from "@/inbox/filter";
import { brandShape, validateFilterBrands } from "@/inbox/brands";
import type { SettingKey } from "@/settings/keys";
import { normalizePreferenceFields, preferenceFieldShape } from "@/public/preference-fields";
import {
  grantRuleShape,
  normalizePrivateHosts,
  normalizeSource,
  scalarShape,
} from "@/sources/settings";

export type Settings = Record<string, any>;

// The brand settings (B129, D127): the fixed font choices, the header modes, and the shape of a
// Google Fonts family name (letters and digits, single spaces, at most 60 characters).
const systemFontNames = new Set(["system-sans", "system-serif", "system-mono"]);
const brandHeaders = new Set(["auto", "logo", "name", "logo_and_name"]);
const googleFamily = /^[A-Za-z][A-Za-z0-9]*(?: [A-Za-z0-9]+)*$/;
// The SES API keys (B139, D154): an AWS region name, a long-term IAM access key ID, and a secret of
// printable characters without spaces (AWS issues 40 of them).
const sesRegion = /^[a-z]{2}(?:-[a-z]+)+-[0-9]{1,2}$/;
const sesKeyId = /^AKIA[A-Z0-9]{16}$/;
const sesSecretFormat = /^[!-~]{16,128}$/;
// D154: a role ID names a role of one project, and OIDC is not built (D89), so the instance checks
// an OIDC role ID's shape only: a positive whole number. Upstream also checks that the role exists.
const roleId = (id: number | null, _type: "user" | "list") =>
  id !== null && Number.isSafeInteger(id) && id > 0;
const fail = (message = "Invalid data."): never => {
  throw new HttpError(400, message);
};
const smtpShape = {
  name: "",
  uuid: "",
  enabled: false,
  host: "",
  hello_hostname: "",
  port: 0,
  auth_protocol: "",
  username: "",
  password: "",
  email_headers: [{ "*": "" }],
  max_conns: 0,
  max_msg_retries: 0,
  msg_retry_delay: "",
  idle_timeout: "",
  wait_timeout: "",
  tls_type: "",
  tls_skip_verify: false,
  from_addresses: [""],
  exclude_from_default: false,
  dkim: { domain_name: "", key_selector: "", private_key: "" },
};
const messengerShape = {
  uuid: "",
  enabled: false,
  name: "",
  root_url: "",
  username: "",
  password: "",
  max_conns: 0,
  timeout: "",
  max_msg_retries: 0,
};
const mailboxShape = {
  uuid: "",
  enabled: false,
  type: "",
  host: "",
  port: 0,
  auth_protocol: "",
  return_path: "",
  username: "",
  password: "",
  tls_enabled: false,
  tls_skip_verify: false,
  scan_interval: "",
};
const oidcRoleShape = {
  claim: "",
  match: "",
  user_role_id: null,
  list_role_id: null,
};
export const shapes: Record<string, unknown> = {
  ...defaults,
  smtp: [smtpShape],
  messengers: [messengerShape],
  "bounce.mailboxes": [mailboxShape],
  "security.oidc": { ...defaults["security.oidc"], roles: [oidcRoleShape] },
  "bounce.actions": { "*": { count: 0, action: "" } },
  // #401: each rule id maps to its mode word; any other value is refused in normalizeInstance.
  "inbox.filter.rules": { "*": "shadow" },
  // #406: each watched brand with its legitimate sending domains; checked in normalizeInstance.
  "inbox.filter.brands": [brandShape],
  "privacy.preference_fields": [preferenceFieldShape],
  "source.grant_lists": [grantRuleShape],
};
const arrays = new Set([
  "app.from_email",
  "app.notify_emails",
  "privacy.exportable",
  "privacy.domain_blocklist",
  "privacy.domain_allowlist",
  "security.trusted_urls",
  "security.trusted_proxies",
  "bounce.ses_topic_arns",
  "inbox.owner_senders",
  "inbox.ses_topic_arns",
  "inbox.filter.brands",
  "upload.extensions",
  "smtp",
  "messengers",
  "bounce.mailboxes",
  "privacy.preference_fields",
  "sources.private_hosts",
  "source.grant_lists",
  "validation.disposable_lists",
  "validation.known_providers",
  "validation.dns_servers",
]);
const strings = new Set([
  "sources.private_hosts",
  "validation.disposable_lists",
  "validation.known_providers",
  "validation.dns_servers",
  "app.from_email",
  "app.notify_emails",
  "privacy.exportable",
  "privacy.domain_blocklist",
  "privacy.domain_allowlist",
  "security.trusted_urls",
  "security.trusted_proxies",
  "bounce.ses_topic_arns",
  "inbox.owner_senders",
  "inbox.ses_topic_arns",
  "upload.extensions",
]);
for (const key of strings) {
  shapes[key] = [""];
}
/**
 * B191 (D207): a number that may have a fraction. Every other numeric setting binds as Go's int64,
 * as upstream's; these native keys are a cost in dollars and rates in percent.
 */
const floatShape = Symbol("float");
/** A stored or cloned fraction is raw JSON (src/settings/json.ts), which keeps its digits. */
const floatValue = (value: unknown) =>
  typeof value === "number"
    ? value
    : value && typeof value === "object" && "rawJSON" in value
      ? Number(value.rawJSON)
      : Number.NaN;
for (const key of ["ses.cost_per_1000", "ses.warning_bounce_rate", "ses.warning_complaint_rate"]) {
  shapes[key] = floatShape;
}
function zero(shape: any): any {
  if (shape === null || Array.isArray(shape)) {
    return null;
  }
  if (typeof shape === "object") {
    return Object.fromEntries(
      Object.entries(shape)
        .filter(([key]) => key !== "*" && !(shape === smtpShape && key === "dkim"))
        .map(([key, value]) => [key, zero(value)]),
    );
  }
  if (typeof shape === "string") {
    return "";
  }
  if (typeof shape === "boolean") {
    return false;
  }
  return 0;
}
function entries(value: unknown): Array<[string, unknown]> {
  if (value instanceof Members) {
    return value.entries;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.entries(value);
  }
  return fail();
}
// All JSON field tags here are ASCII. Go's simple folding also admits long s
// and Kelvin sign, without multi-character expansions such as ß -> SS.
const foldField = (value: string) => value.replaceAll("ſ", "s").replaceAll("K", "k").toLowerCase();
// Folded name -> declared name for one static shape; the first declared match wins, as with find.
const foldedNames = new WeakMap<object, Map<string, string>>();
function lookup(shape: Record<string, unknown>, key: string): string | undefined {
  let names = foldedNames.get(shape);
  if (!names) {
    names = new Map();
    for (const name of Object.keys(shape)) {
      const folded = foldField(name);
      if (!names.has(folded)) {
        names.set(folded, name);
      }
    }
    foldedNames.set(shape, names);
  }
  return names.get(foldField(key));
}
/** Whether a decoded settings object names a top-level key, with Go field folding. */
export function hasField(value: unknown, key: string): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return entries(value).some(([name]) => foldField(name) === foldField(key));
}
/**
 * Each top-level name of a decoded settings object and the declared key it binds to, with Go field
 * folding; undefined for a name that binds to none.
 */
export function bodyFields(value: unknown): Array<[string, string | undefined]> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return [];
  }
  return entries(value).map(([name]) => [name, lookup(shapes, name)]);
}
/** A source grant rule's `data.*` value (B150a, D170): text, a finite number or a boolean. */
function jsonScalar(value: unknown): string | number | boolean {
  if (typeof value === "string") {
    return value.toWellFormed();
  }
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
    return value;
  }
  const source = (value as { rawJSON?: unknown } | null)?.rawJSON;
  const number = typeof source === "string" ? Number(source) : Number.NaN;
  // A whole number past 2^53 would change on the way through a double, so it is refused.
  if (
    !Number.isFinite(number) ||
    (/^-?\d+$/.test(String(source)) && !Number.isSafeInteger(number))
  ) {
    return fail("Invalid data: a value is text, a number or true/false.");
  }
  return number;
}
function bind(value: unknown, shape: any, previous: any = zero(shape)): any {
  // Before the null rule below: a scalar value has no zero to fall back to, so null is refused.
  if (shape === scalarShape) {
    return jsonScalar(value);
  }
  if (shape === floatShape) {
    const number = floatValue(value);
    return Number.isFinite(number) ? number : fail();
  }
  if (value === null) {
    return shape === null ||
      Array.isArray(shape) ||
      (shape && typeof shape === "object" && Object.hasOwn(shape, "*"))
      ? null
      : previous;
  }
  if (shape === null) {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      return fail();
    }
    return value;
  }
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) {
      return fail();
    }
    // D48 discards truncated elements rather than retaining Go slice backing capacity.
    return value.map((item, index) => bind(item, shape[0], previous?.[index] ?? zero(shape[0])));
  }
  if (typeof shape === "object") {
    const members = entries(value);
    const result: Record<string, unknown> = previous ? cloneJson(previous) : {};
    if (Object.hasOwn(shape, "*")) {
      for (const [key, entry] of members) {
        Object.defineProperty(result, key, {
          value: bind(entry, shape["*"]),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    }
    for (const [key, fallback] of Object.entries(shape)) {
      if (key !== "dkim" && !Object.hasOwn(result, key)) {
        result[key] = zero(fallback);
      }
    }
    for (const [key, entry] of members) {
      const match = lookup(shape, key);
      if (match === "dkim" && shape === smtpShape) {
        try {
          if (entry === null) {
            result[match] = null;
          } else {
            const fields = entries(entry);
            for (const required of ["domain_name", "key_selector", "private_key"]) {
              const values = fields.filter(([name]) => foldField(name) === required);
              if (!values.length || values.some(([, value]) => typeof value !== "string")) {
                return fail("Invalid DKIM configuration.");
              }
            }
            result[match] = bind(entry, shape[match], zero(shape[match]));
          }
        } catch {
          return fail("Invalid DKIM configuration.");
        }
      } else if (match) {
        result[match] = bind(entry, shape[match], result[match]);
      }
    }
    return result;
  }
  if (typeof shape === "number") {
    return int64(value) ?? fail();
  }
  if (typeof value !== typeof shape) {
    return fail();
  }
  return typeof value === "string" ? value.toWellFormed() : value;
}
export function projectRaw(value: Settings, root: string): Settings {
  const out = bindFull(value, root);
  for (const key of arrays) {
    out[key] ??= [];
  }
  for (const key of ["smtp", "messengers", "bounce.mailboxes"]) {
    for (const item of out[key]) {
      if (!item.password) {
        delete item.password;
      }
      if (key === "smtp" && !item.dkim) {
        delete item.dkim;
      }
    }
  }
  return out;
}
export function bindFull(value: unknown, root: string): Settings {
  if (value !== null && (typeof value !== "object" || Array.isArray(value))) {
    return fail();
  }
  const out: Settings = {};
  for (const [key, shape] of Object.entries(shapes)) {
    if (Array.isArray(shape)) {
      out[key] = null;
    } else if (shape && typeof shape === "object") {
      out[key] = bind({}, shape);
    } else {
      out[key] = typeof shape === "string" ? "" : typeof shape === "boolean" ? false : 0;
    }
  }
  for (const [key, entry] of value === null ? [] : entries(value)) {
    const match = lookup(shapes, key);
    if (match) {
      out[match] = bind(entry, shapes[match], out[match]);
    }
  }
  out["app.root_url"] = root;
  out["app.check_updates"] = false;
  return out;
}
export function bindKey(current: Settings, key: string, value: unknown): Settings {
  if (
    !Object.hasOwn(shapes, key) ||
    (key === "app.check_updates" && value !== false) ||
    (value === null && !arrays.has(key))
  ) {
    return fail();
  }
  const out = cloneJson(current);
  out[key] = bind(value, shapes[key]);
  return out;
}
// B51: an item without a uuid is new and matches no stored item, so it never takes another's secret.
// B56: an item with auth none stores no password, typed or stored (deliberate difference, 07-api-and-ui.md):
// a server with no authentication has no use for one, and switching back to login needs a new one.
// B57: for an SMTP server, an empty auth protocol is no authentication too (email.ts makeTransport), so
// it is treated as none. A bounce mailbox with "" still logs in (upstream pop.go), so it keeps its password.
// D210: the mask a read serves keeps the stored password as a blank does (src/settings/secret.ts).
function preserve(item: Settings, old: Array<Settings>, smtp: boolean, label: string) {
  const previous = item.uuid ? old.findLast((v) => v.uuid === item.uuid) : undefined;
  if (!item.uuid) {
    item.uuid = crypto.randomUUID();
  }
  if (item.auth_protocol === "none" || (smtp && item.auth_protocol === "")) {
    delete item.password;
  } else {
    item.password = keptSecret(item.password, previous?.password, `${label} password`);
  }
  if (!item.password) {
    delete item.password;
  }
}
// B56: two items of one list with the same uuid would share a secret, so the whole save is refused.
// Items without a uuid are new and are not compared.
function refuseDuplicateUUIDs(items: Array<Settings>, label: string) {
  const seen = new Set<string>();
  for (const item of items) {
    const uuid = item?.uuid;
    if (!uuid) {
      continue;
    }
    if (seen.has(uuid)) {
      fail(`Duplicate uuid in ${label}: each item needs its own.`);
    }
    seen.add(uuid);
  }
}
/** Checks and normalizes a project-key save (B139): `next` and `current` hold project keys. */
export function normalizeProject(next: Settings, current: Settings, now: number): Settings {
  for (const key of arrays) {
    if (settingSides[key as SettingKey] === "project") {
      next[key] ??= [];
    }
  }
  const addresses: Array<string> = [];
  if (next["app.from_email"].length > 250) {
    return fail("omax 250 `from` addresses are allowed");
  }
  // B117a (D136): an address already stored is not checked again, so an entry an older build saved does
  // not block a save of anything else. A new or changed entry is checked as before. B117f (D136 item 2): the
  // default (first) address is the sender, so a stored one that a save moves into first place is checked too.
  const storedFrom = new Set<string>(current["app.from_email"] ?? []);
  const storedDefault = current["app.from_email"]?.[0];
  for (const raw of next["app.from_email"]) {
    const value = trimSpace(raw ?? "");
    if (!value) {
      continue;
    }
    const isDefault = addresses.length === 0;
    const stored = storedFrom.has(value) && (!isDefault || value === storedDefault);
    if (!stored && Array.from(value).length > 2000) {
      return fail("`from` address cannot exceed 2000 characters");
    }
    const opening = value.indexOf("{{");
    const tpl = opening >= 0 && value.includes("}}", opening + 2);
    if (tpl && !addresses.length) {
      return fail("default (first) `from` address cannot contain template expressions");
    }
    if (!tpl && !stored) {
      if (!validFromAddress(value)) {
        return fail(`invalid from email address: ${value}`);
      }
    }
    if (!addresses.includes(value)) {
      addresses.push(value);
    }
  }
  if (!addresses.length) {
    return fail("at least one `from` address is required");
  }
  next["app.from_email"] = addresses;
  // B117a (D136): every administrator address is checked as a from address is. An address already stored
  // is kept as it is, so an entry an older build saved does not block saving anything else; blank entries
  // stay blank, as a send skips them.
  // The stored entries are compared trimmed, as the new ones are.
  const storedNotify = new Set<string>(
    (current["app.notify_emails"] ?? []).map((raw: string) => trimSpace(raw ?? "")),
  );
  next["app.notify_emails"] = next["app.notify_emails"].map((raw: string) => {
    const value = trimSpace(raw ?? "");
    if (!value || storedNotify.has(value)) {
      return value;
    }
    if (Array.from(value).length > 2000) {
      return fail("notification email address cannot exceed 2000 characters");
    }
    if (!validFromAddress(value)) {
      return fail(`invalid notification email address: ${value}`);
    }
    return value;
  });
  // B126 (D123): the operator's own site, an absolute http(s) URL under the root URL rules (D107). It is
  // checked when it changes (D136), so a stored value an older build saved does not block a save.
  next["app.site_url"] = trimSpace(next["app.site_url"] ?? "");
  if (next["app.site_url"] && next["app.site_url"] !== current["app.site_url"]) {
    try {
      validateAbsoluteUrl(next["app.site_url"], "site-url");
    } catch (error) {
      return fail(`Invalid data: ${(error as Error).message}`);
    }
  }
  // B129 (D127): the brand. A colour is hex only, so nothing can inject CSS; a font is a fixed system
  // stack or a Google Fonts family name, which holds letters, digits and single spaces only.
  next["appearance.brand.accent"] = trimSpace(next["appearance.brand.accent"] ?? "");
  if (
    next["appearance.brand.accent"] &&
    !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(next["appearance.brand.accent"])
  ) {
    return fail("brand accent colour must be a hex colour, #rgb or #rrggbb");
  }
  next["appearance.brand.font"] = trimSpace(next["appearance.brand.font"] ?? "") || "system-sans";
  const font = next["appearance.brand.font"];
  if (!systemFontNames.has(font) && !(googleFamily.test(font) && Array.from(font).length <= 60)) {
    return fail(
      "brand font must be system-sans, system-serif, system-mono or a Google Fonts family name",
    );
  }
  next["appearance.brand.header"] = trimSpace(next["appearance.brand.header"] ?? "") || "auto";
  if (!brandHeaders.has(next["appearance.brand.header"])) {
    return fail("brand header must be auto, logo, name or logo_and_name");
  }
  // The admin form offers these (listmonk's own UI); the API takes nothing outside them.
  // A stored rule an older build accepted must not block saving anything else: only new or changed rules are checked.
  const storedRules = (current["bounce.actions"] ?? {}) as Settings;
  for (const [name, rule] of Object.entries<Settings>(next["bounce.actions"] ?? {})) {
    if (
      Object.hasOwn(storedRules, name) &&
      JSON.stringify(storedRules[name]) === JSON.stringify(rule)
    ) {
      continue;
    }
    if (!Number.isInteger(rule.count) || rule.count < 1 || rule.count > 1000) {
      return fail("Bounce action count must be between 1 and 1000.");
    }
    if (!["none", "unsubscribe", "blocklist", "delete"].includes(rule.action)) {
      return fail("Bounce action must be none, unsubscribe, blocklist or delete.");
    }
  }
  const hcaptcha = next["security.captcha"]?.hcaptcha;
  if (!hcaptcha) {
    return fail();
  }
  hcaptcha.secret = keptSecret(
    hcaptcha.secret,
    current["security.captcha"].hcaptcha.secret,
    "security.captcha hcaptcha.secret",
  );
  next["marketing.min_interval"] = trimSpace(next["marketing.min_interval"] ?? "");
  if (intervalStart(next["marketing.min_interval"], new Date(now)) === undefined) {
    return fail("Invalid marketing.min_interval: use an ISO 8601 duration such as P7D.");
  }
  // B147 (D160): the preference center's fields, each with a key, a label, a type and its rules.
  next["privacy.preference_fields"] = normalizePreferenceFields(next["privacy.preference_fields"]);
  for (const key of ["privacy.domain_blocklist", "privacy.domain_allowlist"]) {
    next[key] = next[key].map((d: string) => simpleLower(trimSpace(d ?? ""))).filter(Boolean);
  }
  next["upload.extensions"] = next["upload.extensions"].map((v: string) =>
    simpleLower(trimSpace(v ?? "").replace(/^\./, "")),
  );
  next["security.trusted_urls"] = next["security.trusted_urls"]
    .map((v: string) => trimSpace(v ?? ""))
    .filter(Boolean);
  // B117a (D136): an entry already stored is not checked again, as an address is not (see app.from_email).
  const storedTrusted = new Set<string>(current["security.trusted_urls"] ?? []);
  for (const url of next["security.trusted_urls"]) {
    if (url !== "*" && !storedTrusted.has(url) && !validTrustedURL(url)) {
      return fail(`Invalid data: invalid trusted URL: ${url}`);
    }
  }
  for (const budget of Object.values(next["security.public_rate_limit"] ?? {})) {
    if (
      typeof budget !== "number" ||
      !Number.isSafeInteger(budget) ||
      budget < 1 ||
      budget > 1_000_000
    ) {
      return fail("Invalid security.public_rate_limit: use whole requests per minute.");
    }
  }
  // B150a (D170): the external source; its list IDs are checked against the project's lists by the
  // settings route's check (src/sources/routes.ts), which can read them.
  normalizeSource(next, current);
  next["app.root_url"] = current["app.root_url"];
  return next;
}
/** Checks and normalizes an instance-key save (B139): `next` and `current` hold instance keys. */
export function normalizeInstance(next: Settings, current: Settings, now: number): Settings {
  for (const key of arrays) {
    if (settingSides[key as SettingKey] === "instance") {
      next[key] ??= [];
    }
  }
  refuseDuplicateUUIDs(next.smtp, "SMTP servers");
  refuseDuplicateUUIDs(next["bounce.mailboxes"], "bounce mailboxes");
  refuseDuplicateUUIDs(next.messengers, "messengers");
  const names = new Set(["email"]);
  let hasDefault = false;
  for (const server of next.smtp) {
    if (!server || typeof server !== "object") {
      return fail();
    }
    if (server.enabled && !server.exclude_from_default) {
      hasDefault = true;
    }
    let name = simpleLower(trimSpace(server.name)).replaceAll(/[^a-z0-9-]/gu, "-");
    if (name) {
      if (!name.startsWith("email-")) {
        name = `email-${name}`;
      }
      if (names.has(name)) {
        return fail(`Duplicate messenger name: ${name}`);
      }
      names.add(name);
    }
    if (server.exclude_from_default && !name) {
      return fail("A name is required for an SMTP server excluded from the default messenger.");
    }
    server.name = name;
    server.host = trimSpace(server.host);
    // B51: a DKIM key is inherited only from the stored item with this uuid, never from one without.
    const prior = server.uuid
      ? current.smtp.findLast((item: Settings) => item.uuid === server.uuid)
      : undefined;
    preserve(server, current.smtp, true, "SMTP server");
    // B117a (D136): the sender reads an idle timeout from 1 s to 5 min and replaces any other with its
    // default, and no sender reads the retry delay yet, so a value that is not a duration is refused.
    // An empty value is the default, as at send time. A stored value that is kept is not checked again.
    if (server.idle_timeout && prior?.idle_timeout !== server.idle_timeout) {
      const idle = goDuration(server.idle_timeout);
      if (!(idle >= 1000 && idle <= 300_000)) {
        return fail(
          "Invalid SMTP idle timeout: use a Go duration from 1s to 5m, such as 15s, or leave it empty.",
        );
      }
    }
    if (server.msg_retry_delay && prior?.msg_retry_delay !== server.msg_retry_delay) {
      if (!(goDuration(server.msg_retry_delay) >= 0)) {
        return fail(
          "Invalid SMTP retry delay: use a Go duration, such as 10ms, or leave it empty.",
        );
      }
    }
    if (!Object.hasOwn(server, "dkim") && prior?.dkim) {
      server.dkim = cloneJson(prior.dkim);
    }
    if (server.dkim) {
      if ((!server.dkim.private_key || isMask(server.dkim.private_key)) && prior?.dkim) {
        server.dkim.private_key = prior.dkim.private_key;
      }
      validateDKIM(server.dkim);
    } else {
      delete server.dkim;
    }
    if (server.enabled) {
      server.from_addresses = (server.from_addresses ?? [])
        .map((a: string) => simpleLower(trimSpace(a ?? "")))
        .filter(Boolean);
    }
  }
  if (!hasDefault) {
    return fail(
      "At least one enabled SMTP server must be included in the default 'email' messenger.",
    );
  }
  for (const box of next["bounce.mailboxes"]) {
    if (!box || typeof box !== "object") {
      return fail();
    }
    box.host = trimSpace(box.host);
    if (!(goDuration(box.scan_interval) >= 60_000)) {
      return fail("Bounce scan interval should be minimum 1 minute.");
    }
    preserve(box, current["bounce.mailboxes"], false, "bounce mailbox");
  }
  for (const item of next.messengers) {
    if (!item || typeof item !== "object") {
      return fail();
    }
    preserve(item, current.messengers, false, "messenger");
    const name = simpleLower(item.name).replaceAll(/[^a-z0-9-]/g, "");
    if (names.has(name)) {
      return fail(`Duplicate messenger name: ${name}`);
    }
    if (!name) {
      return fail("Invalid messenger name.");
    }
    item.name = name;
    names.add(name);
  }
  for (const key of ["upload.s3.aws_secret_access_key", "bounce.sendgrid_key"]) {
    next[key] = keptSecret(next[key], current[key], key);
  }
  for (const [key, field] of [
    ["bounce.azure", "shared_secret"],
    ["bounce.postmark", "password"],
    ["bounce.forwardemail", "key"],
    ["bounce.lettermint", "key"],
    ["security.oidc", "client_secret"],
  ] as const) {
    if (!next[key]) {
      return fail();
    }
    next[key][field] = keptSecret(next[key][field], current[key][field], `${key} ${field}`);
  }
  const sendRate = next["messaging.max_send_rate"];
  if (
    typeof sendRate !== "number" ||
    !Number.isInteger(sendRate) ||
    sendRate < 0 ||
    sendRate > 10_000
  ) {
    return fail("Invalid messaging.max_send_rate: use an integer between 0 and 10000.");
  }
  // B139 (D154): the SES account's API keys, stored and masked; the SES account page and the capacity
  // forecast read them (src/messaging/ses-account.ts, B145a). All three are set or none is; an empty
  // secret keeps the stored one, and so does the mask a GET served (a client's GET then PUT
  // unchanged); an empty key ID clears the secret, and the stored region too when the save leaves
  // that region as it was, so clearing the key alone clears the account (B149d, D167).
  next["ses.api_region"] = trimSpace(next["ses.api_region"] ?? "");
  next["ses.api_access_key_id"] = trimSpace(next["ses.api_access_key_id"] ?? "");
  if (!next["ses.api_access_key_id"]) {
    next["ses.api_secret_access_key"] = "";
    if (current["ses.api_access_key_id"] && next["ses.api_region"] === current["ses.api_region"]) {
      next["ses.api_region"] = "";
    }
  } else if (
    !next["ses.api_secret_access_key"] ||
    (typeof next["ses.api_secret_access_key"] === "string" &&
      isMask(next["ses.api_secret_access_key"]))
  ) {
    next["ses.api_secret_access_key"] = current["ses.api_secret_access_key"] ?? "";
  }
  if (next["ses.api_region"] && !sesRegion.test(next["ses.api_region"])) {
    return fail("Invalid ses.api_region: use an AWS region such as eu-west-1.");
  }
  if (next["ses.api_access_key_id"] && !sesKeyId.test(next["ses.api_access_key_id"])) {
    return fail(
      "Invalid ses.api_access_key_id: use an IAM access key ID, AKIA and 16 letters or digits.",
    );
  }
  const sesSecret = next["ses.api_secret_access_key"];
  if (typeof sesSecret !== "string" || (sesSecret && !sesSecretFormat.test(sesSecret))) {
    return fail("Invalid ses.api_secret_access_key: use the secret access key AWS gave.");
  }
  const sesSet = [next["ses.api_region"], next["ses.api_access_key_id"], sesSecret].filter(Boolean);
  if (sesSet.length !== 0 && sesSet.length !== 3) {
    return fail(
      "Invalid SES API settings: set the region, the access key ID and the secret access key together.",
    );
  }
  // B191 (D207): the SES message log's cost estimate, warning rates, staleness and retention.
  const between = (key: string, min: number, max: number, integer: boolean) => {
    const value = floatValue(next[key]);
    next[key] = value;
    return (
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= min &&
      value <= max &&
      (!integer || Number.isInteger(value))
    );
  };
  if (!between("ses.cost_per_1000", 0, 1000, false)) {
    return fail("Invalid ses.cost_per_1000: use a number of dollars between 0 and 1000.");
  }
  if (!between("ses.warning_bounce_rate", 0.01, 100, false)) {
    return fail("Invalid ses.warning_bounce_rate: use a percentage between 0.01 and 100.");
  }
  if (!between("ses.warning_complaint_rate", 0.001, 100, false)) {
    return fail("Invalid ses.warning_complaint_rate: use a percentage between 0.001 and 100.");
  }
  if (!between("ses.events_stale_hours", 1, 720, true)) {
    return fail("Invalid ses.events_stale_hours: use a whole number of hours between 1 and 720.");
  }
  if (!between("ses.events_retention_days", 1, 400, true)) {
    return fail("Invalid ses.events_retention_days: use a whole number of days between 1 and 400.");
  }
  next["security.trusted_proxies"] = next["security.trusted_proxies"]
    .map((v: string) => trimSpace(v ?? ""))
    .filter(Boolean);
  for (const proxy of next["security.trusted_proxies"]) {
    if (!parseProxy(proxy)) {
      return fail(`Invalid data: invalid trusted proxy: ${proxy}`);
    }
  }
  // B150a (D169 amended, D170): source hosts that may resolve to a private address.
  next["sources.private_hosts"] = normalizePrivateHosts(next);
  // B186 (D206): the address validation keys; each refusal names the key and the entry.
  Object.assign(next, normalizeValidationSettings(next, fail));
  const access = next["inbox.s3_access_key"];
  const secret = next["inbox.s3_secret_key"];
  if (!access) {
    next["inbox.s3_secret_key"] = "";
  } else if (!secret || isMask(secret)) {
    next["inbox.s3_secret_key"] = current["inbox.s3_secret_key"] ?? "";
  }
  if (access && !sesKeyId.test(access)) {
    return fail(
      "Enter an S3 access key ID starting with AKIA followed by 16 uppercase letters or digits.",
    );
  }
  if (access && !sesSecretFormat.test(next["inbox.s3_secret_key"])) {
    return fail("Enter the secret access key for this S3 key ID, without spaces.");
  }
  if (next["inbox.s3_region"] && !sesRegion.test(next["inbox.s3_region"])) {
    return fail("Enter an S3 bucket region such as eu-west-1.");
  }
  const bucket = next["inbox.s3_bucket"];
  if (
    bucket &&
    (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || bucket.includes("..") || isIP(bucket))
  ) {
    return fail("Enter a bucket name such as example-mail, without a URL or path.");
  }
  if (!between("inbox.s3_keep_days", 0, Number.MAX_SAFE_INTEGER, true)) {
    return fail("Enter a whole number of days, zero or more, to keep delivered mail in S3.");
  }
  // #401: the antispam engine's per-rule modes; a rule it does not name runs in shadow.
  const filterRules = validateFilterRules(next["inbox.filter.rules"]);
  if (!filterRules) {
    return fail(
      'Invalid inbox.filter.rules: name each rule once with off, shadow or enforce, such as {"ses-verdict": "shadow"}.',
    );
  }
  next["inbox.filter.rules"] = filterRules;
  // #406: the brands the impersonation rule watches; an empty list watches none.
  const brands = validateFilterBrands(next["inbox.filter.brands"]);
  if (!brands) {
    return fail(
      'Invalid inbox.filter.brands: list each brand once with a name and its domains, such as [{"name":"Example","domains":["example.com"]}].',
    );
  }
  next["inbox.filter.brands"] = brands;
  // #412: the volume rules' 24-hour limits; zero disables that rule whatever its mode.
  if (!between("inbox.filter.volume_address_24h", 0, Number.MAX_SAFE_INTEGER, true)) {
    return fail(
      "Invalid inbox.filter.volume_address_24h: use a whole number of messages per 24 hours, zero or more (zero disables the volume-address rule).",
    );
  }
  if (!between("inbox.filter.volume_domain_24h", 0, Number.MAX_SAFE_INTEGER, true)) {
    return fail(
      "Invalid inbox.filter.volume_domain_24h: use a whole number of messages per 24 hours, zero or more (zero disables the volume-domain rule).",
    );
  }
  const senders = new Set<string>();
  for (const value of next["inbox.owner_senders"]) {
    const address = typeof value === "string" && !/[\p{Cc}*]/u.test(value) && sanitizeEmail(value);
    const at = address ? address.lastIndexOf("@") : -1;
    const domain = address && normalizeLocalDomain(address.slice(at + 1));
    if (!address || !domain || !validFromAddress(address)) {
      return fail("Enter complete Inbox sender addresses without display names or wildcards.");
    }
    senders.add(address.slice(0, at + 1) + domain);
  }
  next["inbox.owner_senders"] = [...senders];
  const prefix = next["inbox.s3_prefix"];
  if ((next["inbox.enabled"] || prefix !== "") && !validPrefix(prefix)) {
    return fail(prefixHint);
  }
  for (const key of ["bounce.ses_topic_arns", "inbox.ses_topic_arns"]) {
    next[key] = next[key].map((v: string) => trimSpace(v ?? "")).filter(Boolean);
    if (next[key].length > 100) {
      return fail("Invalid data: at most 100 SNS topic ARNs.");
    }
    for (const arn of next[key]) {
      if (!validTopicArn(arn)) {
        return fail(`Invalid data: invalid SNS topic ARN: ${arn}`);
      }
    }
  }
  const oidc = next["security.oidc"];
  if (!oidc) {
    return fail();
  }
  if (oidc.roles === null) {
    oidc.roles = current["security.oidc"].roles;
  }
  if (
    (oidc.auto_create_users || oidc.default_user_role_id !== null) &&
    !roleId(oidc.default_user_role_id, "user")
  ) {
    return fail(`OIDC default user role ID ${oidc.default_user_role_id ?? 0} does not exist`);
  }
  if (oidc.default_list_role_id !== null && !roleId(oidc.default_list_role_id, "list")) {
    return fail(`OIDC default list role ID ${oidc.default_list_role_id} does not exist`);
  }
  for (let i = 0; i < oidc.roles.length; i++) {
    const mapping = oidc.roles[i];
    if (!mapping.claim) {
      return fail(`OIDC role mapping ${i + 1}: claim is required`);
    }
    if (!mapping.match) {
      return fail(`OIDC role mapping ${i + 1}: match is required`);
    }
    if (mapping.user_role_id !== null && !roleId(mapping.user_role_id, "user")) {
      return fail(
        `OIDC role mapping ${i + 1}: user role ID ${mapping.user_role_id} does not exist`,
      );
    }
    if (mapping.list_role_id !== null && !roleId(mapping.list_role_id, "list")) {
      return fail(
        `OIDC role mapping ${i + 1}: list role ID ${mapping.list_role_id} does not exist`,
      );
    }
  }
  if (next["app.cache_slow_queries"]) {
    const error = cronError(next["app.cache_slow_queries_interval"]);
    if (error) {
      return fail(`Invalid data: slow query cron: ${error}`);
    }
  }
  sessionDuration(next["security.session_duration"], now);
  // B117a (D136): a value the server reads when its feature is on is checked when it is saved, as the
  // slow-query cron is. A value that is off or not changed is not checked, so an older stored value does
  // not block saving anything else.
  const changed = (...keys: Array<string>) =>
    keys.some((key) => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
  if (next["maintenance.db"]?.vacuum && changed("maintenance.db")) {
    const error = cronError(next["maintenance.db"].vacuum_cron_interval);
    if (error) {
      return fail(`Invalid data: vacuum cron: ${error}`);
    }
  }
  const expiry = next["upload.s3.expiry"];
  if (expiry && changed("upload.s3.expiry") && !(goDuration(expiry) > 0)) {
    return fail("Invalid upload.s3.expiry: use a Go duration, such as 167h, or leave it empty.");
  }
  next["app.check_updates"] = false;
  return next;
}
/** One side's settings with every secret masked; a key the object does not hold is skipped. */
export function masked(settings: Settings): Settings {
  const out = cloneJson(settings);
  const has = (key: string) => Object.hasOwn(out, key);
  for (const key of ["smtp", "messengers", "bounce.mailboxes"].filter(has)) {
    for (const item of out[key]) {
      if (item.password) {
        item.password = mask(item.password);
      }
      if (key === "smtp" && item.dkim) {
        item.dkim.private_key = mask(item.dkim.private_key);
      }
    }
  }
  for (const key of [
    "upload.s3.aws_secret_access_key",
    "bounce.sendgrid_key",
    "ses.api_secret_access_key",
    "inbox.s3_secret_key",
    "source.password",
  ]) {
    if (out[key]) {
      out[key] = mask(out[key]);
    }
  }
  for (const [key, field] of [
    ["bounce.azure", "shared_secret"],
    ["bounce.postmark", "password"],
    ["bounce.forwardemail", "key"],
    ["bounce.lettermint", "key"],
    ["security.oidc", "client_secret"],
  ] as const) {
    if (has(key)) {
      out[key][field] = mask(out[key][field]);
    }
  }
  if (has("security.captcha")) {
    out["security.captcha"].hcaptcha.secret = mask(out["security.captcha"].hcaptcha.secret);
  }
  for (const mapping of (has("security.oidc") && out["security.oidc"].roles) || []) {
    if (mapping.user_role_id === null) {
      delete mapping.user_role_id;
    }
    if (mapping.list_role_id === null) {
      delete mapping.list_role_id;
    }
  }
  if (has("upload.s3.aws_secret_access_key") && !out["upload.s3.aws_secret_access_key"]) {
    delete out["upload.s3.aws_secret_access_key"];
  }
  return out;
}
