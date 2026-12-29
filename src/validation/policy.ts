// Native (B186, D206): one project's view of address validation. Every place in a project that
// admits an address (subscriber create and import, events, sources, sends, campaign pushes) asks
// this one policy, which adds the project's own domain lists and subscriber status to the
// instance's validation. Test sends of campaigns and steps are not checked (D206).
import { sanitizeEmail } from "@/subscribers/email";
import type {
  AddressValidation,
  ProjectAddressFacts,
  Verdict,
  VerifyOptions,
} from "@/validation/validator";
import { rejectedReason } from "@/validation/validator";

/** Syntax and the project's domain lists only: a project wired without the instance (a fixture). */
function localVerdict(email: string, facts: ProjectAddressFacts, withStatus: boolean): Verdict {
  const address = Buffer.byteLength(email) > 1000 ? undefined : sanitizeEmail(email);
  const valid = address !== undefined && !/[\r\n\0]/.test(address);
  const domainAllowed = valid && facts.domainAllowed(address);
  const blocklisted = valid && withStatus && facts.subscriberBlocklisted(address);
  const reasons: Verdict["reasons"] = !valid
    ? ["invalid_syntax"]
    : [
        ...(domainAllowed ? [] : (["project_domain_policy"] as const)),
        ...(blocklisted ? (["subscriber_blocklisted"] as const) : []),
      ];
  return {
    email,
    address: valid ? address : null,
    valid: reasons.length === 0,
    reasons,
    rule: null,
    known_provider: false,
    checks: {
      syntax: valid ? "pass" : "fail",
      rule: "skip",
      project_domain_policy: valid ? (domainAllowed ? "pass" : "fail") : "skip",
      disposable: "skip",
      history: "skip",
      dns: "skip",
    },
  };
}

export function sendPolicy(validation: Pick<AddressValidation, "check">) {
  return { skipReason: (email: string) => rejectedReason(validation.check(email, null)) };
}

export function createAddressPolicy(options: {
  validation: AddressValidation | undefined;
  facts: ProjectAddressFacts;
}) {
  const { validation, facts } = options;
  const check = (email: string): Verdict =>
    validation ? validation.check(email, facts) : localVerdict(email, facts, false);
  return {
    /** The checks without DNS, synchronously. */
    check,
    /** Every check, DNS included when validation is on. */
    verify: (email: string, verifyOptions: VerifyOptions = {}): Promise<Verdict> =>
      validation
        ? validation.verify(email, facts, verifyOptions)
        : Promise.resolve(localVerdict(email, facts, verifyOptions.status === true)),
    /**
     * The public subscription form's answer (D206): every check but history. An address rule is
     * stored data about a person, so an address it blocks is answered as an accepted one
     * (`silent`: nothing is written), and only when the other checks accept it too: at a domain
     * that is refused, it gets the refusal every address there gets (B188).
     */
    publicAnswer: async (email: string): Promise<"accept" | "silent" | "refuse"> => {
      const verdict = validation
        ? await validation.verify(email, facts, { history: false })
        : localVerdict(email, facts, false);
      const silent = verdict.rule?.kind === "address" && verdict.rule.action === "block";
      const reasons = silent
        ? verdict.reasons.filter((reason) => reason !== "blocked")
        : verdict.reasons;
      return reasons.length ? "refuse" : silent ? "silent" : "accept";
    },
    /** Whether a new or changed address may be stored, without DNS (import, events, sources). */
    allowed: (email: string): boolean => check(email).valid,
    /** Why the cheap checks refuse an address, as an API answers it; null when they accept it. */
    refusal: (email: string): string | null => {
      const verdict = check(email);
      return verdict.valid ? null : rejectionMessage(verdict);
    },
    /**
     * A send's skip reason for its destination, or null to send (`address_rejected:<reason>`). The
     * instance's checks only: the project's domain lists apply when an address is admitted, as in
     * listmonk, and never stopped a send to a stored subscriber.
     */
    skipReason: validation ? sendPolicy(validation).skipReason : () => null,
  };
}
export type AddressPolicy = ReturnType<typeof createAddressPolicy>;

/** The message a refused address answers with on an API or a form. */
export function rejectionMessage(verdict: Verdict): string {
  switch (verdict.reasons[0]) {
    case "invalid_syntax":
      return "Invalid email.";
    case "project_domain_policy":
      return "The e-mail domain is blocklisted.";
    case undefined:
      return "";
    default:
      return `The e-mail address is not accepted (${verdict.reasons[0]}).`;
  }
}
