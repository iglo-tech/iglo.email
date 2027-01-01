// What the app tells a reader about who sent a message (docs/design/16-inbox.md, section 9). Apart
// from `senderCheck` in filter.ts, which decides where mail goes: here SPF or DKIM alone confirms
// nothing, because both also pass for a domain of the sender's own, whatever address the mail shows.
import { defaultFilterBrands, impersonatedBrand } from "@/inbox/brands";
import type { FilterBrand } from "@/inbox/brands";
import type { Address, MessageLinks, SenderReport } from "@/inbox/types";
import { asciiDomain } from "@/validation/settings";

const hostOf = (address: string) =>
  asciiDomain(address.slice(address.lastIndexOf("@") + 1)).toLowerCase();

/** The part of a host its owner registered, near enough to compare two hosts without a list. */
function site(host: string): string {
  const labels = host.split(".");
  const isCountry = (labels.at(-1)?.length ?? 0) === 2;
  const isShared = isCountry && /^(?:co|com|net|org|gov|edu|ac)$/.test(labels.at(-2) ?? "");
  return labels.slice(isShared ? -3 : -2).join(".");
}
export const sameSite = (a: string, b: string) => site(a) === site(b);

function outcome(value: unknown): SenderReport["dmarc"] {
  return value === "PASS" ? "pass" : value === "FAIL" || value === "SOFTFAIL" ? "fail" : "none";
}

/** An address of another site in the name, which many apps show instead of the real address. */
function addressInName(name: string, domain: string): string | null {
  for (const [found] of name.matchAll(
    /[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,8}/gu,
  )) {
    if (!sameSite(hostOf(found), domain)) {
      return found;
    }
  }
  return null;
}

export function senderReport(
  message: { readonly from: Address; readonly reply_to: ReadonlyArray<Address> },
  verdicts: {
    readonly spf?: unknown;
    readonly dkim?: unknown;
    readonly dmarc?: unknown;
    readonly policy?: unknown;
  },
  brands: ReadonlyArray<FilterBrand> = defaultFilterBrands,
): SenderReport {
  const { from } = message;
  const domain = from.address.includes("@") ? hostOf(from.address) : "";
  const spf = outcome(verdicts.spf);
  const dkim = outcome(verdicts.dkim);
  const dmarc = outcome(verdicts.dmarc);
  const claims = addressInName(from.name, domain) ?? impersonatedBrand(from, "", brands)?.name;
  const isRefused =
    typeof verdicts.policy === "string" && /^(?:quarantine|reject)$/i.test(verdicts.policy);
  let level: SenderReport["level"];
  if (dmarc === "fail" && (isRefused || (spf === "fail" && dkim !== "pass"))) {
    level = "forged";
  } else if (claims) {
    level = "suspicious";
  } else if (dmarc === "pass") {
    level = "verified";
  } else if (![verdicts.spf, verdicts.dkim, verdicts.dmarc].some(Boolean)) {
    level = "unchecked";
  } else {
    level = dmarc === "none" && (spf === "pass" || dkim === "pass") ? "unconfirmed" : "unverified";
  }
  const answer = message.reply_to.find(
    ({ address }) => address.includes("@") && !sameSite(hostOf(address), domain),
  );
  return {
    level,
    domain,
    spf,
    dkim,
    dmarc,
    claims: claims ?? null,
    reply_to: answer?.address ?? null,
  };
}

/** The host a link's words name, when they read as a web address and not as a file or a product. */
function shownHost(words: string): string | null {
  const match =
    /^\s*(https?:\/\/|www\.)?((?:[\p{L}\p{N}-]{1,63}\.){1,8}[\p{L}][\p{L}\p{N}-]{1,62})(?:[:/?#]\S*)?\s*$/iu.exec(
      words,
    );
  const host = match?.[2]?.toLowerCase();
  const isAddress =
    !!match?.[1] || /\.(?:com|net|org|info|io|ai|app|dev|gov|edu|eu|pl|de|uk)$/.test(host ?? "");
  return host && isAddress ? asciiDomain(host) : null;
}

/** Where cleaned markup links to: each host with its count, and the links whose words name another site. */
export function linksOf(clean: string): MessageLinks {
  const found: Array<{ host: string; words: string }> = [];
  let open: (typeof found)[number] | undefined;
  new HTMLRewriter()
    .on("a", {
      element(element) {
        const href = element.getAttribute("href") ?? "";
        const url = /^https?:/i.test(href) ? URL.parse(href) : null;
        open = url ? { host: url.hostname, words: "" } : undefined;
        if (open) {
          found.push(open);
        }
      },
      text(chunk) {
        if (open && open.words.length < 2048) {
          open.words += chunk.text;
        }
      },
    })
    .transform(clean);
  const hosts = new Map<string, number>();
  const disguised = new Map<string, MessageLinks["disguised"][number]>();
  for (const { host, words } of found) {
    hosts.set(host, (hosts.get(host) ?? 0) + 1);
    const shown = shownHost(words);
    if (shown && !sameSite(shown, host)) {
      disguised.set(`${shown} ${host}`, { shown, host });
    }
  }
  return {
    hosts: [...hosts]
      .map(([host, count]) => ({ host, count }))
      .toSorted((a, b) => b.count - a.count),
    disguised: [...disguised.values()],
  };
}
