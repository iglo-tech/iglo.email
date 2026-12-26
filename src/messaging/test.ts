// Notification rendering and SMTP testing adapted from listmonk cmd/settings.go, internal/notifs/notifs.go and static/email-templates at 6fcd95f.
import { systemTemplates } from "@/templates/builtins";
import { createMessageBudget } from "@/templates/renderer";
import type { TemplateRenderer } from "@/templates/renderer";
import { plainText } from "@/messaging/plain";
import type { Translation } from "@/i18n/i18n";
import type { SettingsStore } from "@/settings/store";
import type { SMTPServer } from "@/messaging/email";
import { validServer } from "@/messaging/email";
import type { Sender } from "@/messaging/dispatcher";
import { HttpError } from "@/server/response";
import { validateDKIM } from "@/settings/dkim";
import { isMask } from "@/settings/secret";
import { mailBrand } from "@/public/brand";

/** The saved SMTP servers, as the instance settings hold them. */
export type SavedServers = ReadonlyArray<SMTPServer>;

/** What decides where a login goes and how it travels: a stored password is used only if all match. */
const loginFields = [
  "host",
  "port",
  "username",
  "auth_protocol",
  "tls_type",
  "tls_skip_verify",
] as const;

/**
 * The password to test (D210): the typed one, or for a blank or a mask the one a save would keep, that
 * of the saved server with this uuid. A stored password is never sent to a server, or under a login,
 * it was not stored for.
 */
function testPassword(server: SMTPServer, saved: SMTPServer | undefined): string {
  const typed = server.password ?? "";
  if (server.auth_protocol === "" || server.auth_protocol === "none") {
    return "";
  }
  if (typed && !isMask(typed)) {
    return typed;
  }
  if (!saved?.password) {
    if (typed) {
      throw new HttpError(400, "Enter the password to test: this server has no saved one to use.");
    }
    return "";
  }
  if (loginFields.some((field) => server[field] !== saved[field])) {
    throw new HttpError(
      400,
      "Enter the password to test: the saved one is used only with the saved host, port, username, auth protocol and TLS settings.",
    );
  }
  return saved.password;
}

function parse(value: unknown, stored: SavedServers) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "Invalid data.");
  }
  const item = value as Record<string, unknown>;
  const strings = [
    "email",
    "host",
    "hello_hostname",
    "auth_protocol",
    "username",
    "password",
    "tls_type",
    "name",
    "uuid",
    "idle_timeout",
    "wait_timeout",
    "msg_retry_delay",
  ];
  for (const key of strings) {
    if (item[key] !== undefined && item[key] !== null && typeof item[key] !== "string") {
      throw new HttpError(400, "Invalid data.");
    }
  }
  for (const key of ["enabled", "exclude_from_default"]) {
    if (item[key] !== undefined && item[key] !== null && typeof item[key] !== "boolean") {
      throw new HttpError(400, "Invalid data.");
    }
  }
  for (const key of ["max_conns", "max_msg_retries"]) {
    if (
      item[key] !== undefined &&
      item[key] !== null &&
      (typeof item[key] !== "number" || !Number.isSafeInteger(item[key]))
    ) {
      throw new HttpError(400, "Invalid data.");
    }
  }
  if (
    item.from_addresses !== undefined &&
    item.from_addresses !== null &&
    (!Array.isArray(item.from_addresses) ||
      item.from_addresses.some((entry) => typeof entry !== "string"))
  ) {
    throw new HttpError(400, "Invalid data.");
  }
  if (
    item.port !== undefined &&
    item.port !== null &&
    (!Number.isSafeInteger(item.port) || typeof item.port !== "number")
  ) {
    throw new HttpError(400, "Invalid data.");
  }
  if (
    item.tls_skip_verify !== undefined &&
    item.tls_skip_verify !== null &&
    typeof item.tls_skip_verify !== "boolean"
  ) {
    throw new HttpError(400, "Invalid data.");
  }
  if (
    item.email_headers !== undefined &&
    item.email_headers !== null &&
    (!Array.isArray(item.email_headers) ||
      item.email_headers.some(
        (h) =>
          h !== null &&
          (typeof h !== "object" ||
            Array.isArray(h) ||
            Object.values(h).some((v) => typeof v !== "string")),
      ))
  ) {
    throw new HttpError(400, "Invalid data.");
  }
  const email = typeof item.email === "string" ? item.email : "";
  if (!email) {
    throw new HttpError(400, "Missing field(s): email");
  }
  const server: SMTPServer = {
    name: "",
    enabled: true,
    exclude_from_default: false,
    host: String(item.host ?? ""),
    port: Number(item.port ?? 0),
    hello_hostname: String(item.hello_hostname ?? ""),
    max_conns: 1,
    idle_timeout: "2s",
    wait_timeout: "2s",
    auth_protocol: String(item.auth_protocol ?? ""),
    username: String(item.username ?? ""),
    password: String(item.password ?? ""),
    tls_type: String(item.tls_type ?? ""),
    tls_skip_verify: item.tls_skip_verify === true,
    email_headers:
      (item.email_headers as Array<Record<string, string> | null> | null | undefined) ?? [],
    from_addresses: [],
  };
  const saved = item.uuid ? stored.findLast((entry) => entry.uuid === item.uuid) : undefined;
  server.password = testPassword(server, saved);
  if (item.dkim !== undefined && item.dkim !== null) {
    if (typeof item.dkim !== "object" || Array.isArray(item.dkim)) {
      throw new HttpError(400, "Invalid SMTP configuration.");
    }
    try {
      const dkim = item.dkim as { domain_name: string; key_selector: string; private_key: string };
      // Only text stands for the saved key; validateDKIM refuses any other type.
      const key: unknown = dkim.private_key;
      const kept = typeof key === "string" && (!key || isMask(key)) ? saved?.dkim : undefined;
      server.dkim = validateDKIM(kept ? { ...dkim, private_key: kept.private_key } : dkim);
    } catch {
      throw new HttpError(400, "Invalid SMTP configuration.");
    }
  }
  for (const header of server.email_headers ?? []) {
    for (const [name, value] of Object.entries(header ?? {})) {
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\r\n\0]/.test(value)) {
        throw new HttpError(400, "Invalid SMTP configuration.");
      }
    }
  }
  if (!validServer(server)) {
    throw new HttpError(400, "Invalid SMTP configuration.");
  }
  return { server, email };
}
export function createSMTPTest(
  settings: SettingsStore,
  emailer: Pick<Sender, "test">,
  t: Translation,
  renderer: TemplateRenderer,
) {
  let active = 0;
  /**
   * `stored` holds the saved servers, whose secrets a blank or masked one stands for. Only the instance
   * passes them: they are its own, so a project's test uses what was posted.
   */
  return async (
    body: unknown,
    revalidate: () => void,
    stored: SavedServers = [],
  ): Promise<void> => {
    revalidate();
    const input = parse(body, stored);
    if (active >= 4) {
      throw new HttpError(429, "Too many SMTP tests in progress.");
    }
    active++;
    try {
      const current = settings.read();
      let html: string;
      let text: string;
      try {
        // One budget for the render and the generated text part (D118).
        const budget = createMessageBudget();
        html = renderer.renderSync(
          {
            body: systemTemplates.smtpTest,
            mode: "html",
            data: JSON.stringify({
              ...mailBrand({
                logoUrl: current["app.logo_url"],
                siteName: current["app.site_name"],
                siteUrl: current["app.site_url"],
                accent: current["appearance.brand.accent"],
                font: current["appearance.brand.font"],
                header: current["appearance.brand.header"],
              }),
            }),
          },
          budget,
        ).body;
        text = await plainText(html, budget);
      } catch {
        throw new HttpError(500, "SMTP test failed.");
      }
      revalidate();
      const send = emailer.test(
        input.server,
        {
          from: current["app.from_email"][0],
          to: [input.email],
          subject: t.T("globals.buttons.testConnection"),
          contentType: "html",
          body: Buffer.from(html),
          ...(text ? { altBody: Buffer.from(text) } : {}),
        },
        current["app.root_url"],
      );
      const outcome = await send.result;
      // Not started: no send-rate slot came within its bound, or the server is stopping.
      if (outcome.stage === "not-started") {
        throw new HttpError(
          503,
          "SMTP test was not sent: the send-rate limit (messaging.max_send_rate) is busy or the server is stopping. Try again.",
        );
      }
      if (outcome.status === "ambiguous") {
        throw new HttpError(500, "SMTP test outcome is unknown.");
      }
      if (outcome.status !== "accepted") {
        throw new HttpError(500, "SMTP test failed.");
      }
      if (outcome.rejected.length) {
        throw new HttpError(500, "SMTP test was accepted for some recipients only.");
      }
    } finally {
      active--;
    }
  };
}
