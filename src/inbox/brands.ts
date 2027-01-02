// The brands the impersonation rule watches (#406): a display name or a subject word naming a
// brand a sender has no right to, from a domain that is not that brand's. The list is the instance
// setting `inbox.filter.brands`, each entry a name and the domains the brand legitimately sends
// from; a fresh instance seeds the defaults below. Matching is by host suffix, so a listed domain
// covers its subdomains (`accounts.google.com` is `google.com`) — and only that domain, never a
// lookalike (`notgoogle.com` is not `google.com`). Open consumer mailbox domains a brand merely
// hosts accounts on (gmail.com, outlook.com, icloud.com) are deliberately absent: anyone can send
// from them, so listing one would exempt every impostor holding an account there.
import { normalizeDomain } from "@/validation/settings";

/** One watched brand: the name impostors borrow, and the domains it legitimately sends from. */
export interface FilterBrand {
  readonly name: string;
  readonly domains: ReadonlyArray<string>;
}

/** The binding shape of one brand, for the settings binder. */
export const brandShape = {
  name: "",
  domains: [""],
};

export const maxFilterBrands = 100;
const maxBrandDomains = 20;
const maxBrandName = 100;

/** The seed list of a fresh instance (#406): the brands seen impersonated in production. */
export const defaultFilterBrands: ReadonlyArray<FilterBrand> = [
  {
    name: "Microsoft",
    domains: ["microsoft.com", "microsoftonline.com", "mail.microsoft", "cloud.microsoft"],
  },
  { name: "Google", domains: ["google.com"] },
  { name: "Zoho", domains: ["zoho.com", "zoho.eu"] },
  { name: "cPanel", domains: ["cpanel.net"] },
  {
    name: "Interactive Brokers",
    domains: ["interactivebrokers.com", "interactivebrokers.co.uk", "ibkr.com"],
  },
  {
    name: "Amazon",
    domains: [
      "amazon.com",
      "amazon.co.uk",
      "amazon.de",
      "amazon.fr",
      "amazon.es",
      "amazon.it",
      "amazon.nl",
      "amazon.se",
      "amazon.pl",
      "amazon.co.jp",
      "amazon.in",
      "amazon.com.au",
      "amazon.ca",
      "amazon.com.br",
      "amazon.com.mx",
      "amazon.ae",
      "amazon.sg",
      "amazon.co.nz",
    ],
  },
  {
    name: "PayPal",
    domains: ["paypal.com", "paypal.co.uk", "paypal.de", "paypal.es", "paypal.fr", "paypal.it"],
  },
  { name: "Apple", domains: ["apple.com"] },
];

const brandName = (value: unknown): string | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  const name = value.trim().replaceAll(/\s+/gu, " ");
  if (
    !name ||
    Array.from(name).length > maxBrandName ||
    /[\p{Cc}]/u.test(name) ||
    !/[\p{L}\p{N}]/u.test(name)
  ) {
    return undefined;
  }
  return name;
};

/** One submitted brand as the binder hands it over: each field still unchecked. */
interface BoundBrand {
  name?: unknown;
  domains?: unknown;
}

/** One submitted brand's two fields, or undefined when it is not an object. */
function brandFields(value: unknown): BoundBrand | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const fields: BoundBrand = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "name") {
      fields.name = entry;
    } else if (key === "domains") {
      fields.domains = entry;
    }
  }
  return fields;
}

const brandDomains = (value: unknown): Array<string> | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const domains: Array<string> = [];
  for (const raw of value) {
    const domain = typeof raw === "string" ? normalizeDomain(raw) : undefined;
    if (!domain) {
      return undefined;
    }
    if (!domains.includes(domain)) {
      domains.push(domain);
    }
  }
  return domains.length && domains.length <= maxBrandDomains ? domains : undefined;
};

/**
 * A stored `inbox.filter.brands` value cleaned for storage, or null when its shape is wrong: each
 * brand named once (case-insensitively) with 1 to 20 domains, every domain a host name. Null and a
 * missing value are the empty list: the operator watches no brand, so the rule never fires.
 */
export function validateFilterBrands(value: unknown): Array<FilterBrand> | null {
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > maxFilterBrands) {
    return null;
  }
  const brands: Array<FilterBrand> = [];
  const names = new Set<string>();
  for (const item of value) {
    const fields = brandFields(item);
    if (!fields) {
      return null;
    }
    const name = brandName(fields.name);
    const domains = brandDomains(fields.domains);
    if (!name || !domains) {
      return null;
    }
    const folded = name.toLowerCase();
    if (names.has(folded)) {
      return null;
    }
    names.add(folded);
    brands.push({ name, domains });
  }
  return brands;
}

/**
 * A stored brands value read at delivery time: malformed entries are skipped rather than failing
 * the delivery, and a value that is no list at all reads as the seed list. An empty list reads as
 * empty — the operator switched the watch off by listing no brand.
 */
export function filterBrandsOf(value: unknown): Array<FilterBrand> {
  if (!Array.isArray(value)) {
    return defaultFilterBrands.map((brand) => ({ name: brand.name, domains: [...brand.domains] }));
  }
  const brands: Array<FilterBrand> = [];
  const names = new Set<string>();
  for (const item of value) {
    const fields = brandFields(item);
    if (!fields) {
      continue;
    }
    const name = brandName(fields.name);
    const raw = fields.domains;
    const domains = Array.isArray(raw)
      ? [
          ...new Set(
            raw
              .map((domain) => (typeof domain === "string" ? normalizeDomain(domain) : undefined))
              .filter((domain): domain is string => domain !== undefined),
          ),
        ].slice(0, maxBrandDomains)
      : [];
    const folded = name?.toLowerCase();
    if (!name || !domains.length || !folded || names.has(folded)) {
      continue;
    }
    names.add(folded);
    brands.push({ name, domains });
  }
  return brands;
}

const escaped = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/**
 * Whether `text` contains the brand name as a word or a phrase: case-insensitive, and the name
 * must not be part of a larger word — `pineapple` and `apples` do not name Apple, but
 * `cPanel/Webmail` does name cPanel, and whitespace inside a phrase may run together or apart.
 */
function namesBrand(text: string, name: string): boolean {
  const words = name.trim().toLowerCase().split(/\s+/gu).filter(Boolean).map(escaped);
  if (!words.length) {
    return false;
  }
  return new RegExp(
    String.raw`(?<![\p{L}\p{N}])${words.join(String.raw`\s+`)}(?![\p{L}\p{N}])`,
    "u",
  ).test(text.toLowerCase());
}

/** The `From` host of a parsed sender, normalized as the brand domains are; "" when it has none. */
function senderHost(address: string): string {
  const at = address.lastIndexOf("@");
  const host = at >= 0 ? address.slice(at + 1) : address;
  return normalizeDomain(host) ?? host.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * The first brand this message impersonates, or null: its display name or subject names the brand
 * as a word while the `From` host is neither the brand's domain nor a subdomain of it. A brand
 * whose domains the host does belong to is passed over, so mail from one brand's domain claiming
 * another brand still answers for the other.
 */
export function impersonatedBrand(
  from: { readonly name: string; readonly address: string },
  subject: string,
  brands: ReadonlyArray<FilterBrand>,
): FilterBrand | null {
  const host = senderHost(from.address);
  for (const brand of brands) {
    const domains = brand.domains
      .map((domain) => normalizeDomain(domain))
      .filter((domain): domain is string => domain !== undefined);
    if (host && domains.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
      continue;
    }
    if (namesBrand(from.name, brand.name) || namesBrand(subject, brand.name)) {
      return brand;
    }
  }
  return null;
}
