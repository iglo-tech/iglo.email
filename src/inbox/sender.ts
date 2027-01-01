// What the app tells a reader about who sent a message (docs/design/16-inbox.md, section 9). Apart
// from `senderCheck` in filter.ts, which decides where mail goes: here SPF or DKIM alone confirms
// nothing, because both also pass for a domain of the sender's own, whatever address the mail shows.
import { defaultFilterBrands, impersonatedBrand } from "@/inbox/brands";
import type { FilterBrand } from "@/inbox/brands";
import type { Address, MessageLinks, SenderReport } from "@/inbox/types";
import { sameSite } from "@/inbox/site";
import { decodeReferences } from "@/messaging/plain";
import { asciiDomain } from "@/validation/settings";

const hostOf = (address: string) =>
  asciiDomain(address.slice(address.lastIndexOf("@") + 1)).toLowerCase();

const INVISIBLE_CHARACTERS = /\p{Default_Ignorable_Code_Point}/gu;
/** Text as it reads: styled letters as plain ones, and nothing that takes no room on the screen. */
const readable = (text: string) =>
  text
    .replaceAll(/[™℠®©]/g, "")
    .normalize("NFKC")
    .replaceAll(INVISIBLE_CHARACTERS, "")
    .replaceAll("。", ".");
/** Greek letters that read as Greek inside a Latin word, as in "Δx" or "µTorrent". */
const PLAINLY_GREEK = /[δλμξπφψΓΔΞΠΣΦΨΩ]/gu;
const LATIN = /\p{Script=Latin}/u;
/** Letters of other alphabets, without the scripts whose words honestly touch a Latin one. */
const OTHER_ALPHABET =
  /(?![\p{Script=Latin}\p{Script=Common}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}])\p{L}/u;
/** Letters and digits that pass for a Latin letter, so that a brand written with them is found. */
const LOOKALIKES = {
  a: "аα",
  b: "Ьβ",
  c: "сϲⲥ",
  d: "ԁ",
  e: "еεҽ",
  g: "ɡց",
  h: "һհ",
  i: "іι",
  j: "јϳ",
  k: "кκ",
  l: "ӏӀ1",
  m: "м",
  n: "пηո",
  o: "оοσօⲟ0",
  p: "рρⲣ",
  q: "ԛզ",
  r: "гⲅ",
  s: "ѕտ",
  t: "тτ",
  u: "υսц",
  v: "ѵν",
  w: "ԝωա",
  x: "хχ",
  y: "уγү",
  z: "ᴢ",
  A: "АΑᎪꓮ",
  B: "ВΒᏴꓐ",
  C: "СϹᏟꓚ",
  D: "Ꭰꓓ",
  E: "ЕΕᎬꓰ",
  F: "Ϝꓝ",
  G: "ԌᏀꓖ",
  H: "НΗᎻꓧ",
  I: "ІΙꓲ",
  J: "ЈᎫꓙ",
  K: "КΚᏦꓗ",
  L: "Ꮮꓡ",
  M: "МΜᎷꓟ",
  N: "Νꓠ",
  O: "ОΟՕꓳ",
  P: "РΡᏢꓑ",
  Q: "Ԛ",
  R: "ᎡᏒꓣ",
  S: "ЅՏᏚꓢ",
  T: "ТΤᎢꓔ",
  U: "Սꓴ",
  V: "ѴᏙꓦ",
  W: "ԜᎳꓪ",
  X: "ХΧꓫ",
  Y: "УΥҮꓬ",
  Z: "ΖᏃꓜ",
};
const LATIN_FOR = new Map(
  Object.entries(LOOKALIKES).flatMap(([plain, others]) =>
    Array.from(others, (other) => [other, plain] as const),
  ),
);
/** Named references for characters that take no room, which `decodeReferences` leaves. */
const INVISIBLE =
  /&(?:ZeroWidthSpace|NegativeVeryThinSpace|NegativeThinSpace|NegativeMediumSpace|NegativeThickSpace|NoBreak|ApplyFunction|af|InvisibleTimes|it|InvisibleComma|ic);/g;
/** Endings people read as a web address, without those that are as likely a file or a word. */
const WEB_ENDING =
  /\.(?:com|net|org|info|biz|io|ai|app|dev|gov|edu|mil|eu|co|me|tv|shop|store|online|site|xyz|cloud|bank|ae|ar|at|au|be|bg|br|by|ca|ch|cl|cn|cz|de|dk|ee|es|fi|fr|gr|hk|hr|hu|ie|il|in|is|it|jp|kr|lt|lu|lv|mx|nl|no|nz|pl|pt|ro|ru|se|sg|si|sk|tr|tw|ua|uk|us|za)$/i;

function outcome(value: unknown): SenderReport["dmarc"] {
  return value === "PASS" ? "pass" : value === "FAIL" || value === "SOFTFAIL" ? "fail" : "none";
}

/** A name in Latin letters as its lookalikes read, also the capital I of "PayPaI". */
const inLatin = (name: string) =>
  Array.from(name, (character) => LATIN_FOR.get(character) ?? character)
    .join("")
    .replaceAll(/(?<=\p{Ll})I/gu, "l");

/** Whether one word mixes the Latin alphabet with letters of another one. */
const mixesAlphabets = (name: string) =>
  (name.replaceAll(PLAINLY_GREEK, "").match(/\p{L}[\p{L}\p{M}]*/gu) ?? []).some(
    (word) => LATIN.test(word) && OTHER_ALPHABET.test(word),
  );

/** An address or a domain of another site in the name, which many apps show instead of the real one. */
function addressInName(name: string, domain: string): string | null {
  for (const [found] of name.matchAll(
    /(?:[\p{L}\p{N}._%+-]{1,64}@)?[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,8}/gu,
  )) {
    // "J.de Vries" is a person and "S.A.de C.V." a company.
    const isSite = WEB_ENDING.test(found) && !/^(?:[^.]\.)+de$/i.test(found);
    if ((found.includes("@") || isSite) && !sameSite(hostOf(found), domain)) {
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
    readonly unclear_sender?: unknown;
  },
  brands: ReadonlyArray<FilterBrand> = defaultFilterBrands,
): SenderReport {
  const from = { ...message.from, name: readable(message.from.name) };
  const domain = from.address.includes("@") ? hostOf(from.address) : "";
  const spf = outcome(verdicts.spf);
  const dkim = outcome(verdicts.dkim);
  const dmarc = outcome(verdicts.dmarc);
  // Each form shows what the other hides: NFKC turns a "\u03F9" that looks like a C into a plain
  // sigma, and only NFKC tells that a styled letter is Greek.
  const sent = message.from.name.replaceAll(INVISIBLE_CHARACTERS, "");
  const isDisguised = mixesAlphabets(sent) || mixesAlphabets(from.name);
  const claims =
    addressInName(from.name, domain) ??
    [from.name, inLatin(sent), inLatin(from.name)]
      .map((name) => impersonatedBrand({ ...from, name }, "", brands)?.name)
      .find(Boolean) ??
    (isDisguised ? from.name : undefined);
  const isRefused =
    typeof verdicts.policy === "string" && /^(?:quarantine|reject)$/i.test(verdicts.policy);
  const isUnclear = verdicts.unclear_sender === true;
  // DMARC judges one domain. Without exactly one shown, nobody can tell that it was this one.
  const isClear = !!domain && !isUnclear;
  const hasFailed = [spf, dkim, dmarc].includes("fail");
  let level: SenderReport["level"];
  if (dmarc === "fail" && (isRefused || (spf === "fail" && dkim !== "pass"))) {
    level = "forged";
  } else if (claims) {
    level = "suspicious";
  } else if (dmarc === "pass" && isClear) {
    level = "verified";
  } else if (![verdicts.spf, verdicts.dkim, verdicts.dmarc].some(Boolean)) {
    level = "unchecked";
  } else {
    const hasPassed = spf === "pass" || dkim === "pass";
    level = dmarc === "none" && hasPassed && !hasFailed && isClear ? "unconfirmed" : "unverified";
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
    unclear_sender: isUnclear,
    reply_to: answer?.address ?? null,
  };
}

/** The host a link's words name, when they read as a web address and not as a file or a product. */
function shownHost(words: string): string | null {
  const match =
    /^\s*(https?:\/\/|www\.)?((?:[\p{L}\p{N}-]{1,63}\.){1,8}[\p{L}][\p{L}\p{N}-]{1,62})\.?(?:[:/?#]\S*)?\s*$/iu.exec(
      readable(
        // Browsers read these names, which `decodeReferences` leaves.
        decodeReferences(
          words
            .replaceAll(INVISIBLE, "")
            .replaceAll("&period;", ".")
            .replaceAll("&sol;", "/")
            .replaceAll("&colon;", ":"),
        ),
      ),
    );
  const host = match?.[2]?.toLowerCase();
  return host && (match?.[1] || WEB_ENDING.test(host)) ? asciiDomain(host) : null;
}

/** Where a shown document links to: each host with its count, and the links whose words name another site. */
export function linksOf(markup: string): MessageLinks {
  const found: Array<{ host: string; words: string }> = [];
  let open: (typeof found)[number] | undefined;
  let isStyle = false;
  new HTMLRewriter()
    .on("style", {
      element(element) {
        isStyle = true;
        element.onEndTag(() => {
          isStyle = false;
        });
      },
    })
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
        if (open && !isStyle && open.words.length < 2048) {
          open.words += chunk.text;
        }
      },
    })
    .transform(markup);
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
