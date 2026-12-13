// Native (B186, D206): the instance keys of address validation, checked on save and read by the
// validator. No upstream source: listmonk has no address validation beyond its domain lists.
import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import type { Settings } from "@/settings/validate";

export const MAX_DISPOSABLE_LISTS = 20;
export const MAX_KNOWN_PROVIDERS = 500;
export const MAX_DNS_SERVERS = 4;

/** What the validator reads of the instance keys. */
export interface ValidationSettings {
  readonly enabled: boolean;
  readonly disposableLists: ReadonlyArray<string>;
  readonly knownProviders: ReadonlySet<string>;
  readonly dnsServers: ReadonlyArray<string>;
}

const hostLabel = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;

/**
 * A domain's ASCII (punycode) form, lowercase, so `bücher.de` and `xn--bcher-kva.de` are one
 * domain to every rule, list and provider; "" when it has none (D206).
 */
export function asciiDomain(domain: string): string {
  return /[^ -~]/.test(domain) ? domainToASCII(domain) : domain.toLowerCase();
}

/** A normalized address with its domain in ASCII form: what rules and lists are matched against. */
export function asciiAddress(address: string): string {
  const at = address.lastIndexOf("@");
  const domain = asciiDomain(address.slice(at + 1));
  return domain ? `${address.slice(0, at + 1)}${domain}` : address;
}

/**
 * A domain as a rule, a list entry or a provider names it: lowercase, without a leading `@` or
 * `*.`, without a trailing dot; undefined unless it is a host name with at least two labels.
 */
export function normalizeDomain(value: string): string | undefined {
  let domain = value.trim().toLowerCase();
  if (domain.startsWith("@")) {
    domain = domain.slice(1);
  } else if (domain.startsWith("*.")) {
    domain = domain.slice(2);
  }
  if (domain.endsWith(".")) {
    domain = domain.slice(0, -1);
  }
  domain = asciiDomain(domain);
  if (!domain || domain.length > 253 || isIP(domain) !== 0) {
    return;
  }
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every((label) => hostLabel.test(label))) {
    return;
  }
  return domain;
}

/** `ip` or `ip:port`, `[ipv6]:port`; undefined when it is neither. */
function dnsServer(value: string): string | undefined {
  const text = value.trim();
  if (isIP(text) !== 0) {
    return text;
  }
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|(\d{1,3}(?:\.\d{1,3}){3})):(\d{1,5})$/.exec(text);
  const host = match?.[1] ?? match?.[2];
  const port = Number(match?.[3]);
  if (!host || isIP(host) === 0 || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return;
  }
  return text;
}

const strings = (value: unknown): Array<string> =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim())
    : [];

/** The save's check of the `validation.*` keys: their normalized values, or `fail` with a reason. */
export function normalizeValidationSettings(
  next: Settings,
  fail: (message: string) => never,
): Settings {
  const lists: Array<string> = [];
  for (const raw of strings(next["validation.disposable_lists"]).filter(Boolean)) {
    let url: URL | undefined;
    try {
      url = new URL(raw);
    } catch {
      url = undefined;
    }
    if (
      !url ||
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username ||
      url.password ||
      raw.length > 2048
    ) {
      fail(`Invalid validation.disposable_lists: ${raw} is not an http or https URL.`);
    }
    if (!lists.includes(raw)) {
      lists.push(raw);
    }
  }
  if (lists.length > MAX_DISPOSABLE_LISTS) {
    fail(`Invalid validation.disposable_lists: at most ${MAX_DISPOSABLE_LISTS} lists.`);
  }
  const providers: Array<string> = [];
  for (const raw of strings(next["validation.known_providers"]).filter(Boolean)) {
    const domain = normalizeDomain(raw);
    if (!domain) {
      fail(`Invalid validation.known_providers: ${raw} is not a domain.`);
    }
    if (!providers.includes(domain)) {
      providers.push(domain);
    }
  }
  if (providers.length > MAX_KNOWN_PROVIDERS) {
    fail(`Invalid validation.known_providers: at most ${MAX_KNOWN_PROVIDERS} domains.`);
  }
  const servers: Array<string> = [];
  for (const raw of strings(next["validation.dns_servers"]).filter(Boolean)) {
    const server = dnsServer(raw);
    if (!server) {
      fail(`Invalid validation.dns_servers: ${raw} is not an IP address with an optional port.`);
    }
    if (!servers.includes(server)) {
      servers.push(server);
    }
  }
  if (servers.length > MAX_DNS_SERVERS) {
    fail(`Invalid validation.dns_servers: at most ${MAX_DNS_SERVERS} servers.`);
  }
  return {
    "validation.enabled": next["validation.enabled"] === true,
    "validation.disposable_lists": lists,
    "validation.known_providers": providers,
    "validation.dns_servers": servers,
  };
}

/** The validator's view of the instance keys, already normalized by the save. */
export function validationSettings(settings: Settings): ValidationSettings {
  return {
    enabled: settings["validation.enabled"] === true,
    disposableLists: strings(settings["validation.disposable_lists"]),
    knownProviders: new Set(strings(settings["validation.known_providers"])),
    dnsServers: strings(settings["validation.dns_servers"]),
  };
}
