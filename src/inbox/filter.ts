// The inbound antispam rule engine (#401, docs/design/16-inbox.md section 4.4). Pure: rules match
// against the parsed message and the SES verdicts, the caller stores the decision. Each rule is
// switched off, shadow or enforce by the instance setting `inbox.filter.rules`; a rule the setting
// does not name runs in shadow, so a new rule never moves mail before anyone has seen its hits. A
// shadow hit is recorded on the message and changes neither its folder nor its push; the first
// enforced hit in registry order decides. The registry is empty today: content rules land one by
// one in later changes, each starting in shadow.
import { plain } from "@/inbox/mime";
import type { ParsedMail } from "@/inbox/mime";
import type { FilterHit } from "@/inbox/types";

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

/** What a rule may look at: the parsed message and its verdicts, nothing stored. */
export interface FilterContext {
  readonly mail: ParsedMail;
  readonly verdicts: FilterVerdicts;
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

/** The rules production runs, in firing order. Empty until the first content rule lands (#406+). */
export const filterRules: ReadonlyArray<FilterRule> = [];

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
    const reason = rule.match(context);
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
