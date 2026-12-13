// Native (B186, D206): the instance's address validation. One implementation for every caller:
// `POST /api/validate`, the MCP tool, subscriber creation and import, and every send (transactional,
// campaign, sequence). Checks, in order: syntax, the operator's rules, the project's domain lists,
// known providers, disposable lists, earlier hard bounces and complaints in any project, and (only
// where a caller waits for it) DNS. The send path never waits for DNS (D206).
import type { Database } from "bun:sqlite";
import type { Clock } from "@/clock";
import type { InstanceSettingsReader } from "@/settings/instance";
import { sanitizeEmail } from "@/subscribers/email";
import { createDisposableLists } from "@/validation/disposable";
import type { DisposableSource } from "@/validation/disposable";
import { createMailDomainCheck } from "@/validation/dns";
import { createAddressRules, domainAndParents } from "@/validation/rules";
import type { AddressRule, AddressRules } from "@/validation/rules";
import { asciiAddress, validationSettings } from "@/validation/settings";

/** Why an address is refused. A send skipped for one records `address_rejected:<reason>`. */
export type Reason =
  | "invalid_syntax"
  | "blocked"
  | "project_domain_policy"
  | "disposable"
  | "no_mail_server"
  | "hard_bounced"
  | "complained"
  | "subscriber_blocklisted";

/** `skip`: not run (off, trusted, or an earlier failure). `unknown`: DNS failed transiently, a pass. */
export type CheckState = "pass" | "fail" | "skip" | "unknown";

export interface Verdict {
  /** The input as given. */
  email: string;
  /** The normalized address, or null when it is not one. */
  address: string | null;
  valid: boolean;
  /** Every reason found, in check order; empty when valid. */
  reasons: Array<Reason>;
  /** The operator's rule that matched, if any. */
  rule: AddressRule | null;
  /** The domain is a known provider (`validation.known_providers`): no disposable or DNS check. */
  known_provider: boolean;
  checks: {
    syntax: CheckState;
    rule: CheckState;
    project_domain_policy: CheckState;
    disposable: CheckState;
    history: CheckState;
    dns: CheckState;
  };
}

/** What one project knows of an address: a hard bounce or a complaint recorded for it. */
export interface AddressHistory {
  hardBounced: boolean;
  complained: boolean;
}

/** The project side a verdict reads: its own domain lists and the address's subscriber status. */
export interface ProjectAddressFacts {
  /** False when the project's `privacy.domain_allowlist`/`domain_blocklist` refuse the address. */
  domainAllowed(address: string): boolean;
  /** This project's subscriber with the address is blocklisted. */
  subscriberBlocklisted(address: string): boolean;
}

export const MAX_BATCH = 100;

/** Which stored facts a verdict reads besides the instance's lists and rules. */
export interface VerifyOptions {
  /** The project's own subscriber blocklist (`subscriber_blocklisted`). Default false. */
  status?: boolean;
  /**
   * Hard bounces and complaints in any project. Default true. The public subscription form leaves
   * it out: its answer never depends on what is stored (anti-enumeration); a send is still refused.
   */
  history?: boolean;
}

export function createAddressValidation(options: {
  db: Database;
  clock: Clock;
  settings: InstanceSettingsReader;
  attention: (line: string) => void;
  /** Hard bounces and complaints recorded for the address in any project (D206). */
  history: (address: string) => AddressHistory;
  fetch?: typeof fetch;
}) {
  const { db, clock } = options;
  const readHistory = options.history;
  // The send path checks every address, so the settings view is kept until a change notification
  // (instance settings change only through their store's `update`, which notifies): a fresh
  // `read()` costs more than every check together (docs/perf/B186-validation.md).
  let view: ReturnType<typeof validationSettings> | undefined;
  const current = () => (view ??= validationSettings(options.settings.read()));
  options.settings.subscribe(() => {
    view = undefined;
  });
  const rules: AddressRules = createAddressRules(db, clock);
  const lists = createDisposableLists({
    db,
    clock,
    settings: () => {
      const settings = current();
      return { enabled: settings.enabled, lists: settings.disposableLists };
    },
    attention: options.attention,
    fetch: options.fetch ?? fetch,
  });
  const dns = createMailDomainCheck({
    clock,
    servers: () => current().dnsServers,
  });

  /** The checks that need no network: every caller runs these, the send path only these. */
  function evaluate(email: string, project: ProjectAddressFacts | null, options: VerifyOptions) {
    const withStatus = options.status === true;
    const verdict: Verdict = {
      email,
      address: null,
      valid: false,
      reasons: [],
      rule: null,
      known_provider: false,
      checks: {
        syntax: "fail",
        rule: "skip",
        project_domain_policy: "skip",
        disposable: "skip",
        history: "skip",
        dns: "skip",
      },
    };
    const address = Buffer.byteLength(email) > 1000 ? undefined : sanitizeEmail(email);
    if (address === undefined || /[\r\n\0]/.test(address)) {
      verdict.reasons.push("invalid_syntax");
      return { verdict, trusted: true, domainRefused: true, address: "" };
    }
    verdict.address = address;
    verdict.checks.syntax = "pass";
    const settings = current();
    // Rules, lists, providers and DNS see the domain's ASCII form; history, the stored address.
    const key = asciiAddress(address);
    const domain = key.slice(key.lastIndexOf("@") + 1);
    let rule = rules.match(key);
    // An address block is about the person; its domain is still judged by the domain's own rule, as
    // for every other address there (B188). Under a blocked domain the domain rule is the one
    // reported, so the form refuses it instead of answering it silently; under an allowed domain it
    // is trusted like the others. An address allowed under a blocked domain stays the operator's word.
    const domainRule =
      rule?.kind === "address" && rule.action === "block" ? rules.matchDomain(domain) : rule;
    if (domainRule?.action === "block") {
      rule = domainRule;
    }
    verdict.rule = rule;
    verdict.checks.rule = rule?.action === "block" ? "fail" : "pass";
    if (rule?.action === "block") {
      verdict.reasons.push("blocked");
    }
    if (project) {
      const allowed = project.domainAllowed(address);
      verdict.checks.project_domain_policy = allowed ? "pass" : "fail";
      if (!allowed) {
        verdict.reasons.push("project_domain_policy");
      }
    }
    verdict.known_provider = domainAndParents(domain).some((name) =>
      settings.knownProviders.has(name),
    );
    // An allowed address is the operator's word for it: nothing but its syntax, its project's own
    // lists and consent are checked. An allowed domain or a known provider skips only the domain checks.
    const addressAllowed = rule?.action === "allow" && rule.kind === "address";
    const domainTrusted =
      addressAllowed || domainRule?.action === "allow" || verdict.known_provider;
    if (settings.enabled && !domainTrusted) {
      const disposable = lists.has(domain);
      verdict.checks.disposable = disposable ? "fail" : "pass";
      if (disposable) {
        verdict.reasons.push("disposable");
      }
    }
    if (settings.enabled && !addressAllowed && options.history !== false) {
      const history = readHistory(address);
      verdict.checks.history = history.hardBounced || history.complained ? "fail" : "pass";
      if (history.hardBounced) {
        verdict.reasons.push("hard_bounced");
      }
      if (history.complained) {
        verdict.reasons.push("complained");
      }
    }
    if (withStatus && project?.subscriberBlocklisted(address)) {
      verdict.reasons.push("subscriber_blocklisted");
    }
    verdict.valid = verdict.reasons.length === 0;
    // A refusal about the domain makes DNS pointless; one about the person (an address rule, its
    // history, its subscriber) does not, so the verdict still describes the domain (B188).
    const domainRefused =
      (rule?.action === "block" && rule.kind === "domain") ||
      verdict.checks.project_domain_policy === "fail" ||
      verdict.checks.disposable === "fail";
    return { verdict, trusted: domainTrusted || !settings.enabled, domainRefused, address: key };
  }

  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;
  let sleeping: AbortController | undefined;
  let unsubscribe: (() => void) | undefined;

  async function loop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let next: number | null = null;
      try {
        next = await lists.refresh(signal);
      } catch (error) {
        options.attention(
          `Disposable lists refresh failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (signal.aborted) {
        return;
      }
      sleeping = new AbortController();
      const wait =
        next === null ? 24 * 60 * 60 * 1000 : Math.max(1000, next - clock.now().getTime());
      try {
        await clock.sleep(wait, AbortSignal.any([signal, sleeping.signal]));
      } catch {
        // Woken: a settings change, or the stop.
      }
      sleeping = undefined;
    }
  }

  return {
    rules,
    /** The cheap checks alone, synchronously: what a send or an import applies. */
    check(email: string, project: ProjectAddressFacts | null): Verdict {
      return evaluate(email, project, {}).verdict;
    },
    /**
     * Every check, with DNS for an untrusted domain name when validation is on: what `POST
     * /api/validate` answers and a new subscriber passes. DNS runs unless the domain is already
     * refused, so a refusal about the person still reports the domain's own answer.
     */
    async verify(
      email: string,
      project: ProjectAddressFacts | null,
      verifyOptions: VerifyOptions = {},
    ): Promise<Verdict> {
      const { verdict, trusted, domainRefused, address } = evaluate(email, project, verifyOptions);
      const domain = address.slice(address.lastIndexOf("@") + 1);
      // An address literal (`a@[192.0.2.10]`) names its host: there is nothing to look up (B188).
      if (trusted || domainRefused || domain.startsWith("[")) {
        return verdict;
      }
      const answer = await dns.check(domain);
      verdict.checks.dns = answer === "transient" ? "unknown" : answer;
      if (answer === "fail") {
        verdict.reasons.push("no_mail_server");
        verdict.valid = false;
      }
      return verdict;
    },
    /** The disposable lists' states. */
    lists: (): Array<DisposableSource> => lists.status(),
    /** Starts the hourly refresh; a settings change wakes it. */
    start(): void {
      if (running) {
        return;
      }
      controller = new AbortController();
      unsubscribe = options.settings.subscribe((next, before) => {
        const a = validationSettings(next);
        const b = validationSettings(before);
        if (
          a.enabled !== b.enabled ||
          a.disposableLists.join("\n") !== b.disposableLists.join("\n")
        ) {
          sleeping?.abort();
        }
      });
      running = loop(controller.signal);
    },
    /** Stops the refresh loop; the validation stays usable. */
    async stop(): Promise<void> {
      unsubscribe?.();
      controller?.abort();
      await running;
    },
  };
}
export type AddressValidation = ReturnType<typeof createAddressValidation>;

/** A send's skip reason for a refused address. */
export const rejectedReason = (verdict: Verdict): string | null =>
  verdict.valid ? null : `address_rejected:${verdict.reasons[0] ?? "invalid_syntax"}`;
