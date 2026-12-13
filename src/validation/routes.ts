// Native (B186, D206): `POST /api/validate`, `POST /api/validate/batch` and the operator's address
// rules, `/api/address-rules`. The rules are the instance's: a rule written through any project's
// API applies in every project (the owner's "block once"), so the rule routes answer the same set
// on every project host and never name a project.
import type { Handler, RequestContext } from "@/server/context";
import { HttpError, ok } from "@/server/response";
import type { Router } from "@/server/router";
import { getID, hasID } from "@/server/validation";
import type { Authentication } from "@/users/auth";
import { readBody } from "@/users/input";
import type { AddressPolicy } from "@/validation/policy";
import { RuleInputError } from "@/validation/rules";
import type { AddressRules, RuleFilter } from "@/validation/rules";
import { MAX_BATCH } from "@/validation/validator";
import type { Verdict } from "@/validation/validator";

/** Checks of one batch running at once: half the DNS slots, so other callers keep room. */
const BATCH_CONCURRENCY = 8;

const invalidField = (c: RequestContext, name: string) =>
  new HttpError(400, c.app.i18n.Ts("globals.messages.invalidFields", "name", name));

/** The request's JSON body, an object (else a 400), read by `parse`. */
async function jsonBody<T>(c: RequestContext, parse: (body: unknown) => T): Promise<T> {
  const text = await readBody(c.request);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, c.app.i18n.T("globals.messages.invalidData"));
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, c.app.i18n.T("globals.messages.invalidData"));
  }
  return parse(value);
}

interface RuleInput {
  value: unknown;
  action: unknown;
  note: unknown;
}

/** `{"email"}`'s address text, or undefined. */
function emailField(body: unknown): string | undefined {
  return typeof body === "object" &&
    body !== null &&
    "email" in body &&
    typeof body.email === "string"
    ? body.email
    : undefined;
}

/** `{"emails"}`'s addresses, or undefined unless every one is text. */
function emailsField(body: unknown): Array<string> | undefined {
  if (typeof body !== "object" || body === null || !("emails" in body)) {
    return;
  }
  const list: unknown = body.emails;
  if (!Array.isArray(list)) {
    return;
  }
  const out: Array<string> = [];
  for (const item of list) {
    if (typeof item !== "string") {
      return;
    }
    out.push(item);
  }
  return out;
}

/** A rule body's fields, unchecked: an absent one is undefined. */
function ruleFields(body: unknown): RuleInput {
  const input: RuleInput = {
    value: undefined,
    action: undefined,
    note: undefined,
  };
  if (typeof body === "object" && body !== null) {
    if ("value" in body) {
      input.value = body.value;
    }
    if ("action" in body) {
      input.action = body.action;
    }
    if ("note" in body) {
      input.note = body.note;
    }
  }
  return input;
}

const notFound = (c: RequestContext) =>
  new HttpError(
    404,
    c.app.i18n.Ts("globals.messages.notFound", "name", "address rule"),
    {},
    "not_found",
  );

const positive = (value: string | null, fallback: number, max: number) => {
  if (value === null || value === "") {
    return fallback;
  }
  const parsed = /^\d{1,9}$/.test(value) ? Number(value) : 0;
  if (parsed < 1 || parsed > max) {
    return null;
  }
  return parsed;
};

export function registerValidationRoutes(
  router: Router,
  deps: {
    auth: Authentication;
    policy: AddressPolicy;
    /** The instance's rules; without them (a fixture) the rule routes are not served. */
    rules: AddressRules | undefined;
  },
) {
  const { auth, policy, rules } = deps;

  const one: Handler = async (c) => {
    const email = await jsonBody(c, emailField);
    if (typeof email !== "string") {
      throw invalidField(c, "email");
    }
    return ok(await policy.verify(email, { status: true }));
  };
  const batch: Handler = async (c) => {
    const emails = await jsonBody(c, emailsField);
    if (!emails || emails.length < 1 || emails.length > MAX_BATCH) {
      throw invalidField(c, "emails");
    }
    // A few at a time, in input order: one batch must not fill the instance's DNS queue, where a
    // check past its bounds answers `transient` without asking (D206).
    const verdicts: Array<Verdict> = Array.from({ length: emails.length });
    let next = 0;
    const worker = async () => {
      while (next < emails.length) {
        const index = next++;
        verdicts[index] = await policy.verify(emails[index] ?? "", { status: true });
      }
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, emails.length) }, worker));
    return ok(verdicts);
  };
  router.route("POST", "/api/validate", one, auth.middleware("addresses:validate"));
  router.route("POST", "/api/validate/batch", batch, auth.middleware("addresses:validate"));

  if (!rules) {
    return;
  }
  const list: Handler = (c) => {
    const params = c.url.searchParams;
    const page = positive(params.get("page"), 1, 1_000_000);
    const perPage = positive(params.get("per_page"), 50, 1000);
    if (page === null) {
      throw invalidField(c, "page");
    }
    if (perPage === null) {
      throw invalidField(c, "per_page");
    }
    const raw = params.get("action") ?? "";
    const action = raw === "block" || raw === "allow" ? raw : undefined;
    if (raw && !action) {
      throw invalidField(c, "action");
    }
    const search = (params.get("query") ?? "").trim();
    if (search.length > 320) {
      throw invalidField(c, "query");
    }
    const filter: RuleFilter = { offset: (page - 1) * perPage, limit: perPage };
    if (action) {
      filter.action = action;
    }
    if (search) {
      filter.search = search;
    }
    const { results, total } = rules.query(filter);
    return ok({ results, total, page, per_page: perPage });
  };
  const get: Handler = (c) => {
    const rule = rules.get(Number(getID(c)));
    if (!rule) {
      throw notFound(c);
    }
    return ok(rule);
  };
  const put: Handler = async (c) => {
    const body = await jsonBody(c, ruleFields);
    const value = body.value;
    if (typeof value !== "string") {
      throw invalidField(c, "value");
    }
    const action = body.action ?? "block";
    if (action !== "block" && action !== "allow") {
      throw invalidField(c, "action");
    }
    const note = body.note ?? "";
    if (typeof note !== "string" || note.length > 1000 || note.includes("\0")) {
      throw invalidField(c, "note");
    }
    try {
      return ok(rules.put({ value, action, note }).rule);
    } catch (error) {
      if (error instanceof RuleInputError) {
        throw new HttpError(400, `Invalid value: ${error.message}.`);
      }
      throw error;
    }
  };
  const remove: Handler = (c) => {
    if (!rules.remove(Number(getID(c)))) {
      throw notFound(c);
    }
    return ok(true);
  };
  router.route("GET", "/api/address-rules", list, auth.middleware("address_rules:get"));
  router.route("POST", "/api/address-rules", put, auth.middleware("address_rules:manage"));
  router.route("GET", "/api/address-rules/:id", get, auth.middleware("address_rules:get"), hasID);
  router.route(
    "DELETE",
    "/api/address-rules/:id",
    remove,
    auth.middleware("address_rules:manage"),
    hasID,
  );
}
