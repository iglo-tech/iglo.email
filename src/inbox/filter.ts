// The inbound antispam rule engine (#401, docs/design/16-inbox.md section 4.4). Pure: rules match
// against the parsed message, the SES verdicts and the delivery facts the caller looked up (the
// sender's trust tier in the mailbox, whether the references name an existing thread), and the
// caller stores the decision. Each rule is switched off, shadow or enforce by the instance setting
// `inbox.filter.rules`; a rule the setting does not name runs in shadow, so a new rule never moves
// mail before anyone has seen its hits. A shadow hit is recorded on the message and changes
// neither its folder nor its push; the first enforced hit in registry order decides. Content
// rules land one by one, each starting in shadow.
import { plain } from "@/inbox/mime";
import type { ParsedMail } from "@/inbox/mime";
import { defaultFilterBrands, impersonatedBrand } from "@/inbox/brands";
import type { FilterBrand } from "@/inbox/brands";
import { subjectDeception } from "@/inbox/homoglyphs";
import { dangerousAttachmentReason } from "@/inbox/dangerous-attachments";
import type { FilterHit, SenderTier, SpamSampleMatch } from "@/inbox/types";

export type FilterMode = "off" | "shadow" | "enforce";
export type FilterAction = "pass" | "spam" | "archive-no-push";
export type FilterRuleAction = Exclude<FilterAction, "pass">;

/** The SES verdicts one delivery carries, as the intake parsed or swept them. */
export interface FilterVerdicts {
  readonly spam?: string;
  readonly virus?: string;
  readonly spf?: string;
  readonly dkim?: string;
  readonly dmarc?: string;
  readonly policy?: string;
}

/**
 * What a rule may look at: the parsed message and its verdicts, plus the facts delivery looked up
 * for this copy — which mailbox it landed in, the sender's trust tier there (#400), and whether
 * its references already name a thread. Rules stay pure; the lookups are the caller's.
 */
export interface FilterContext {
  readonly mail: ParsedMail;
  readonly verdicts: FilterVerdicts;
  /** The uuid of the mailbox this copy is delivered to, when the caller routed it. */
  readonly mailbox?: string;
  /** The parsed sender's tier in `mailbox` (#400): `trusted`, `seen` or `unknown` there. */
  readonly senderTier?: SenderTier;
  /**
   * Whether the message's `In-Reply-To`/`References` name an existing non-spam thread in the
   * mailbox. The subject fallback never sets this: only references prove a reply (#408).
   */
  readonly replyInThread?: boolean;
  /**
   * Whether the copy arrived on the live SES path with verdicts supplied. Imports carry no
   * verdicts and never reach a rule, so an `unchecked` sender check only counts live (#408).
   */
  readonly live?: boolean;
  /**
   * The brands the impersonation rule watches (#406): the instance setting `inbox.filter.brands`
   * read at delivery time. Absent reads as the seed list in `src/inbox/brands.ts`; an empty list
   * watches none.
   */
  readonly brands?: ReadonlyArray<FilterBrand> | undefined;
  /**
   * This copy already counted in its mailbox's sender-address window (#412): the count includes
   * this message, and the threshold is the instance limit it is compared with. Delivery records
   * the count before the rules run (src/inbox/volume.ts); absent means the copy was not counted —
   * guard-exempt, the rule off or limited to zero, or a delivery with no volume limits — and the
   * volume-address rule abstains.
   */
  readonly volumeAddress?: VolumeMeter | undefined;
  /** The same count in the mailbox's sender-domain window; absent abstains the domain rule. */
  readonly volumeDomain?: VolumeMeter | undefined;
  /**
   * The reported-spam sample this copy replays (#403), looked up by the caller through the
   * store and already counted there: the sender address or its domain matched, with the
   * subject or the body hash as the template evidence. Absent — no sample matched, the copy is
   * guard-exempt, or the rule is off — abstains the spam-memory rule.
   */
  readonly spamSample?: SpamSampleMatch | undefined;
}

/** One counted 24-hour window (#412): messages counted so far, this one included, and its limit. */
export interface VolumeMeter {
  readonly count: number;
  readonly threshold: number;
}

/** One separately switched rule. `match` answers the reason it fires, or null when it does not. */
export interface FilterRule {
  readonly id: string;
  readonly action: FilterRuleAction;
  match(context: FilterContext): string | null;
}

/**
 * What the engine decided for one message. `action` is what delivery does: `pass` (also for shadow
 * hits, which are only recorded), `spam`, or `archive-no-push`. `hits` is the stable stored format
 * retro-sweeps and reports read back.
 */
export interface FilterDecision {
  readonly action: FilterAction;
  readonly rule: string | null;
  readonly reason: string;
  readonly hits: ReadonlyArray<FilterHit>;
}

export const passDecision: FilterDecision = { action: "pass", rule: null, reason: "", hits: [] };

/**
 * The sender check the verdicts give, as the message shows it: any PASS verifies, else any
 * present check leaves the sender unverified, else unchecked. Shared by the rules here and the
 * message descriptions in the store and the scoped reads, which show the same `sender_check`.
 */
export function senderCheck(verdicts: {
  readonly spf?: unknown;
  readonly dkim?: unknown;
  readonly dmarc?: unknown;
}): "verified" | "unverified" | "unchecked" {
  const checks = [verdicts.spf, verdicts.dkim, verdicts.dmarc];
  return checks.includes("PASS") ? "verified" : checks.some(Boolean) ? "unverified" : "unchecked";
}

/**
 * Whether the SES verdicts alone already file the message in spam: spam or virus FAIL, or DMARC
 * FAIL under a `quarantine`/`reject` policy (#410: the store's `spam()` over the same verdicts).
 * The auth-failure rules below abstain on such a message instead of recording a second hit for
 * a refusal the verdicts already made.
 */
export function verdictSpam(verdicts: FilterVerdicts): boolean {
  return (
    verdicts.spam === "FAIL" ||
    verdicts.virus === "FAIL" ||
    (verdicts.dmarc === "FAIL" &&
      ["quarantine", "reject"].includes(verdicts.policy?.toLowerCase() ?? ""))
  );
}

/**
 * Unknown or merely seen senders the verdicts do not verify go to spam (#408): the sender check
 * is `unverified`, or `unchecked` on the live path where SES supplied verdicts but no auth check
 * result, the sender is outside the `trusted` tier in this mailbox (#400 — `seen` is not enough),
 * and the message is no reply in an existing thread by its references. A subject-fallback match
 * does not count as a reply. SES verdict spam keeps the first word in the store whatever this
 * rule says; a hit on such a message is recorded as metadata only.
 */
export const unknownUnverifiedRule: FilterRule = {
  id: "unknown-unverified",
  action: "spam",
  match({ verdicts, senderTier, replyInThread, live }) {
    if (senderTier !== "unknown" && senderTier !== "seen") {
      return null;
    }
    if (replyInThread) {
      return null;
    }
    const check = senderCheck(verdicts);
    if (check === "verified" || (check === "unchecked" && !live)) {
      return null;
    }
    return check === "unverified"
      ? "unverified sender is not trusted in this mailbox"
      : "unchecked sender is not trusted in this mailbox";
  },
};

/**
 * Whether the auth-failure rules (#410), the brand rule (#406), the homoglyph rule (#411), the
 * dangerous-attachment rule (#407), the volume rules (#412), the spam-memory rule (#403) and the bulk rule (#409) judge this
 * copy at all: the sender
 * is outside the `trusted` tier in this mailbox (`seen` is judged
 * like `unknown`), the message is no reply by references in an existing non-spam thread, and the
 * SES verdicts do not already file it in spam (`verdictSpam`). Trust earned in one mailbox never
 * passes mail in another, because the caller reads the tier for the mailbox this copy lands in.
 * Delivery reads the same predicate before counting a copy for the volume windows, so mail this
 * exempts never spends either window's budget.
 */
export function judgedMessage({
  verdicts,
  senderTier,
  replyInThread,
}: Pick<FilterContext, "verdicts" | "senderTier" | "replyInThread">): boolean {
  return (
    (senderTier === "unknown" || senderTier === "seen") && !replyInThread && !verdictSpam(verdicts)
  );
}

/**
 * DMARC failed, whatever the published policy (#410): `none` or no policy at all still fires —
 * only `quarantine`/`reject` abstain, and only because those already file spam through the
 * verdicts (see `judgedMessage`). Outside the `trusted` tier and no reply by references,
 * the message asks for spam; a subject-fallback match does not count as a reply.
 */
export const dmarcFailUnknownRule: FilterRule = {
  id: "dmarc-fail-unknown",
  action: "spam",
  match(context) {
    if (!judgedMessage(context) || context.verdicts.dmarc !== "FAIL") {
      return null;
    }
    return "DMARC failed for a sender not trusted in this mailbox";
  },
};

/**
 * SPF and DKIM both failed (#410): either one alone is too common a forwarding casualty to
 * judge on, both together from a sender outside the `trusted` tier, with no reply by
 * references, ask for spam. A verdict-spam message abstains as above.
 */
export const spfDkimBothFailRule: FilterRule = {
  id: "spf-dkim-both-fail",
  action: "spam",
  match(context) {
    if (
      !judgedMessage(context) ||
      context.verdicts.spf !== "FAIL" ||
      context.verdicts.dkim !== "FAIL"
    ) {
      return null;
    }
    return "SPF and DKIM both failed for a sender not trusted in this mailbox";
  },
};

/**
 * A sender borrowing a watched brand's name (#406): the parsed display name or the subject names
 * a brand from `inbox.filter.brands` as a word, the `From` host is neither that brand's domain
 * nor a subdomain of one, and DMARC did not pass — a DMARC PASS verifies the claiming domain,
 * whatever it is called. The guards are the auth-failure rules' (`judgedMessage`): outside
 * the `trusted` tier in this mailbox, no reply by references, and no hit at all when the SES
 * verdicts already file the message in spam. SPF or DKIM passing does not exempt it: neither
 * proves the name in the display name is the sender's own.
 */
export const brandImpersonationRule: FilterRule = {
  id: "brand-impersonation",
  action: "spam",
  match(context) {
    if (!judgedMessage(context) || context.verdicts.dmarc === "PASS") {
      return null;
    }
    const brand = impersonatedBrand(
      context.mail.from,
      context.mail.subject,
      context.brands ?? defaultFilterBrands,
    );
    return brand
      ? `sender claims to be ${brand.name} from outside its domains without a DMARC pass`
      : null;
  },
};

/**
 * Homoglyphs and invisible characters in the subject (#411): one word mixing Latin letters with
 * Cyrillic or Greek lookalikes, invisible format characters in the subject, or fullwidth /
 * mathematical forms imitating ASCII (`src/inbox/homoglyphs.ts`). Only the subject is judged —
 * never the display name or the body — and it is judged as parsed (`rawSubject`), before `plain()`
 * strips bidi controls from the shown subject, so the bidi characters this rule looks for are
 * still there to see. The guards are the auth-failure rules' (`judgedMessage`): outside the
 * `trusted` tier in this mailbox, no reply by references, and no hit at all when the SES verdicts
 * already file the message in spam. Pure Cyrillic, Greek, Latin (Polish and German included),
 * Arabic and Hebrew subjects pass, as do emoji sequences joined by U+200D.
 */
export const homoglyphSubjectRule: FilterRule = {
  id: "homoglyph-subject",
  action: "spam",
  match(context) {
    if (!judgedMessage(context)) {
      return null;
    }
    return subjectDeception(context.mail.rawSubject ?? context.mail.subject);
  },
};

/**
 * A dangerous attachment (#407): an executable or script file by its final extension, or an HTML
 * or SVG attachment carrying an http(s) link (`src/inbox/dangerous-attachments.ts` — archives
 * are never opened, so a zip holding an executable passes). The guards are the auth-failure
 * rules' (`judgedMessage`): outside the `trusted` tier in this mailbox, no reply by references,
 * and no hit at all when the SES verdicts already file the message in spam — a virus FAIL keeps
 * its own path (spam, downloads refused) with no second hit here. In enforce the store also sets
 * the message's download-block flag beside its verdicts; in shadow downloads stay normal.
 */
export const dangerousAttachmentRule: FilterRule = {
  id: "dangerous-attachment",
  action: "spam",
  match(context) {
    if (!judgedMessage(context)) {
      return null;
    }
    return dangerousAttachmentReason(context.mail.attachments);
  },
};

/**
 * Sender volume per address in this mailbox (#412): the counted messages from this address in
 * the open 24-hour window, this one included (`volumeAddress`, recorded by delivery before the
 * rules run), against the instance limit `inbox.filter.volume_address_24h`. The first messages
 * up to the limit pass; the next counted one and each after ask for spam. The guards are the
 * auth-failure rules' (`judgedMessage`): outside the `trusted` tier in this mailbox, no reply by
 * references, and no hit when the SES verdicts already file the message in spam — guarded-out
 * mail is never counted either, so a trusted sender's volume spends nothing here. Counters are
 * per mailbox: volume in one mailbox never fires in another. A zero limit disables the rule,
 * whatever its mode, because delivery then counts nothing and no meter reaches this rule.
 */
export const volumeAddressRule: FilterRule = {
  id: "volume-address",
  action: "spam",
  match(context) {
    const meter = context.volumeAddress;
    if (!judgedMessage(context) || !meter || meter.count <= meter.threshold) {
      return null;
    }
    // The mailbox can serve several projects, so the count itself is not told.
    return `sender address sent more than ${meter.threshold} messages in 24 hours in this mailbox`;
  },
};

/**
 * Sender volume per domain in this mailbox (#412): the same count summed over every address at
 * the sender's domain (`volumeDomain`), against `inbox.filter.volume_domain_24h` — the wave a
 * rotating-address sender sends past a per-address limit. Counted and judged exactly as the
 * address rule above, independently of it: one judged message spends both windows at once.
 */
export const volumeDomainRule: FilterRule = {
  id: "volume-domain",
  action: "spam",
  match(context) {
    const meter = context.volumeDomain;
    if (!judgedMessage(context) || !meter || meter.count <= meter.threshold) {
      return null;
    }
    return `sender domain sent more than ${meter.threshold} messages in 24 hours in this mailbox`;
  },
};

/**
 * A replay of a reported template (#403): the copy's fingerprint matched a spam sample the
 * store holds — the same sender address, or the same domain from another address, with the
 * normalized subject or the body-text hash agreeing (`src/inbox/spam-memory.ts` owns the
 * thresholds that keep a short generic subject from another address firing alone). The guards
 * are the other content rules' (`judgedMessage`): outside the `trusted` tier in this mailbox
 * (`seen` is judged like `unknown`), no reply by references, and no hit when the SES verdicts
 * already file the message in spam. Imports, repairs and outbound copies are never judged (the
 * delivery hook above), and a sample is written only by a manual move to spam — never by this
 * rule's own filing, so an enforced hit teaches nothing new.
 */
export const spamMemoryRule: FilterRule = {
  id: "spam-memory",
  action: "spam",
  match(context) {
    if (!judgedMessage(context) || !context.spamSample) {
      return null;
    }
    return context.spamSample.reason;
  },
};

/** The `Precedence` values that signal bulk mail (#409), compared lowercased. */
const bulkPrecedence: ReadonlySet<string> = new Set(["bulk", "junk", "list"]);

/**
 * Bulk mail (#409): a `List-Unsubscribe` header in any form, or a `Precedence` of `bulk`,
 * `junk` or `list` (case-insensitive), from a sender outside the `trusted` tier in this mailbox
 * (`seen` is judged like `unknown`), no reply by references, and no hit when the SES verdicts
 * already file the message in spam (`judgedMessage`). It asks for `archive-no-push` — filed in
 * the archive, searchable, never spam — not for spam, so newsletters can be reviewed without
 * push. `X-Mailer` alone never fires it: the parser captures that header for identity only, and
 * a familiar bulk `X-Mailer` without a bulk signal passes like any 1:1 mail. The rule is last
 * in registry order, so an enforced spam rule still decides ahead of it. A trusted sender's
 * bulk mail passes normally: marking the sender trusted in the mailbox is the allowlist.
 */
export const bulkArchiveRule: FilterRule = {
  id: "bulk-archive",
  action: "archive-no-push",
  match(context) {
    if (!judgedMessage(context)) {
      return null;
    }
    if (context.mail.listUnsubscribe) {
      return "bulk mail (List-Unsubscribe) from a sender not trusted in this mailbox";
    }
    const precedence = context.mail.precedence?.toLowerCase();
    return precedence && bulkPrecedence.has(precedence)
      ? `bulk mail (Precedence: ${precedence}) from a sender not trusted in this mailbox`
      : null;
  },
};

/** The rules production runs, in firing order. Each starts in shadow until an operator enforces it. */
export const filterRules: ReadonlyArray<FilterRule> = [
  unknownUnverifiedRule,
  dmarcFailUnknownRule,
  spfDkimBothFailRule,
  brandImpersonationRule,
  homoglyphSubjectRule,
  dangerousAttachmentRule,
  volumeAddressRule,
  volumeDomainRule,
  spamMemoryRule,
  bulkArchiveRule,
];

const filterModes: ReadonlySet<string> = new Set(["off", "shadow", "enforce"]);

function isFilterMode(value: string): value is FilterMode {
  return filterModes.has(value);
}

/** A rule id as settings and the stored hits spell it. */
export const filterRuleId = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * A stored `inbox.filter.rules` value read at delivery time: only well-formed entries survive, so
 * a rule the setting does not (or no longer) names runs in shadow, its mode missing from the map.
 */
export function filterModesOf(value: unknown): Record<string, FilterMode> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const kept: Array<[string, FilterMode]> = [];
  for (const [rule, raw] of Object.entries(value)) {
    const mode: unknown = raw;
    if (filterRuleId.test(rule) && typeof mode === "string" && isFilterMode(mode)) {
      kept.push([rule, mode]);
    }
  }
  return Object.fromEntries(kept);
}

/** Runs every switched-on rule over one message; the first enforced hit decides. */
export function evaluateFilter(
  rules: ReadonlyArray<FilterRule>,
  readModes: () => Readonly<Record<string, FilterMode>>,
  context: FilterContext,
  at: string,
  attention?: (message: string) => void,
): FilterDecision {
  if (!rules.length) {
    return passDecision;
  }
  const modes = readModes();
  const hits: Array<FilterHit> = [];
  for (const rule of rules) {
    const mode: FilterMode = modes[rule.id] ?? "shadow";
    if (mode === "off") {
      continue;
    }
    let reason: string | null = null;
    try {
      reason = rule.match(context);
    } catch (error) {
      // A broken rule must not hold up the mail it can't judge.
      attention?.(`Antispam rule ${rule.id} failed and was skipped: ${String(error)}`);
    }
    if (reason === null) {
      continue;
    }
    hits.push({
      rule: rule.id,
      mode,
      action: rule.action,
      reason: plain(reason).slice(0, 200),
      at,
    });
  }
  const enforced = hits.find((hit) => hit.mode === "enforce");
  return enforced
    ? { action: enforced.action, rule: enforced.rule, reason: enforced.reason, hits }
    : { ...passDecision, hits };
}

/**
 * The `inbox.filter.rules` value cleaned for storage, or null when it names a bad rule id or mode.
 * Null and a missing value are the empty map: every rule shadow, which is also the default.
 */
export function validateFilterRules(value: unknown): Record<string, FilterMode> | null {
  if (value === null || value === undefined) {
    return {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const entries = Object.entries(value);
  if (entries.length > 100) {
    return null;
  }
  for (const [rule, mode] of entries) {
    if (!filterRuleId.test(rule) || typeof mode !== "string" || !filterModes.has(mode)) {
      return null;
    }
  }
  return Object.fromEntries(entries) as Record<string, FilterMode>;
}
