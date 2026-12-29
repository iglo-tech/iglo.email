// Native (B191, D207): the SES message log's API, `GET /api/deliverability/...`; listmonk has no
// equivalent. Every route reads; each needs `bounces:get` and a user without a list role, since
// the log names every recipient of every list.
import type { Clock } from "@/clock";
import type { DmarcStats } from "@/deliverability/reports";
import { reputation, reputationRange } from "@/deliverability/reputation";
import type { Reputation } from "@/deliverability/reputation";
import type { Deliverability, DeliverabilitySettings } from "@/deliverability/service";
import { messageKinds, messageStatuses } from "@/deliverability/store";
import type {
  DeliverabilityStore,
  MessageFilter,
  MessageRow,
  Range,
  Totals,
  WindowCounts,
} from "@/deliverability/store";
import type { Middleware, RequestContext } from "@/server/context";
import { HttpError, ok } from "@/server/response";
import type { Router } from "@/server/router";
import { hasID, getID } from "@/server/validation";
import { csvRecord } from "@/subscribers/export";
import { sanitizeEmail } from "@/subscribers/email";
import type { Authentication } from "@/users/auth";

const DAY_MS = 86_400_000;
/** The default range: the 30 days up to now. */
const DEFAULT_DAYS = 30;
/** The longest range one request reads. */
const MAX_DAYS = 400;
/** Hourly buckets for at most this many days. */
const MAX_HOURLY_DAYS = 14;
const MAX_EXPORT_ROWS = 1_000_000;
const date = /^\d{4}-\d{2}-\d{2}$/;
const dateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/** The account's counts over a range: the sum of every project's (the instance's). */
export type AccountCounts = (range: Range) => WindowCounts;

const bad = (message: string) => new HttpError(400, message);

function single(c: RequestContext, key: string): string | undefined {
  const values = c.url.searchParams.getAll(key);
  if (values.length > 1) {
    throw bad(`Invalid ${key}.`);
  }
  return values[0] === "" ? undefined : values[0];
}

function instant(value: string, key: string, end: boolean): number {
  if (date.test(value)) {
    const at = Date.parse(`${value}T00:00:00Z`);
    if (Number.isFinite(at)) {
      // A date `to` includes its whole day.
      return end ? at + DAY_MS : at;
    }
  } else if (dateTime.test(value)) {
    const at = Date.parse(value);
    if (Number.isFinite(at)) {
      return at;
    }
  }
  throw bad(`Invalid ${key}: use a date (2026-12-01) or an RFC 3339 time.`);
}

/** `from` and `to` (dates, whole days, or RFC 3339 times); `to` is exclusive. */
export function rangeOf(c: RequestContext, now: Date): Range {
  const rawTo = single(c, "to");
  const rawFrom = single(c, "from");
  const to = rawTo === undefined ? now.getTime() + 1 : instant(rawTo, "to", true);
  const from = rawFrom === undefined ? to - DEFAULT_DAYS * DAY_MS : instant(rawFrom, "from", false);
  if (from >= to) {
    throw bad("Invalid range: from must be before to.");
  }
  if (to - from > MAX_DAYS * DAY_MS) {
    throw bad(`Invalid range: at most ${MAX_DAYS} days.`);
  }
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

function choice(c: RequestContext, key: string, allowed: ReadonlyArray<string>): string {
  const value = single(c, key);
  if (value === undefined) {
    return "";
  }
  if (!allowed.includes(value)) {
    throw bad(`Invalid ${key}: use one of ${allowed.join(", ")}.`);
  }
  return value;
}

function whole(c: RequestContext, key: string, fallback: number, max: number): number {
  const value = single(c, key);
  if (value === undefined) {
    return fallback;
  }
  if (!/^[1-9]\d{0,9}$/.test(value) || Number(value) > max) {
    throw bad(`Invalid ${key}: use a whole number from 1 to ${max}.`);
  }
  return Number(value);
}

export function dmarcPage(c: RequestContext) {
  const page = whole(c, "page", 1, 1_000_000);
  const per_page = whole(c, "per_page", 20, 100);
  return { page, per_page, offset: (page - 1) * per_page };
}

function filterOf(c: RequestContext, now: Date): MessageFilter {
  const query = (single(c, "query") ?? "").trim().toLowerCase();
  if (query.length > 200) {
    throw bad("Invalid query: at most 200 characters.");
  }
  return {
    ...rangeOf(c, now),
    kind: choice(c, "kind", messageKinds),
    status: choice(c, "status", messageStatuses),
    query,
  };
}

const ratio = (part: number, whole: number) => (whole ? part / whole : 0);

/** The totals with their rates over messages sent, and the estimated SES cost. */
function overviewOf(totals: Totals, settings: DeliverabilitySettings) {
  return {
    totals,
    rates: {
      delivery: ratio(totals.delivered, totals.sent),
      open: ratio(totals.opened, totals.delivered),
      click: ratio(totals.clicked, totals.delivered),
      hard_bounce: ratio(totals.hard_bounced, totals.sent),
      soft_bounce: ratio(totals.soft_bounced, totals.sent),
      complaint: ratio(totals.complained, totals.sent),
    },
    cost: {
      per_1000: settings.costPer1000,
      // Dollars, to a hundredth of a cent.
      estimated: Math.round(totals.sent * settings.costPer1000 * 10) / 10_000,
    },
  };
}

/** A cell a spreadsheet would not run as a formula. */
const cell = (value: string | number | null) => {
  const text = value === null ? "" : String(value);
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
};
const exportColumns: Array<keyof MessageRow> = [
  "sent_at",
  "kind",
  "status",
  "bounce_type",
  "recipient",
  "sender_domain",
  "subject",
  "delivered_at",
  "opened_at",
  "clicked_at",
  "bounced_at",
  "complained_at",
  "rejected_at",
  "delayed_at",
  "failed_at",
  "opens",
  "clicks",
  "ses_id",
  "message_id",
  "send_uuid",
  "campaign_uuid",
];

/** The log names every recipient: a reader limited to some lists may not read it. */
const global: Middleware = (c, next) => {
  if (c.identity && c.identity.user.list_role_id !== null) {
    throw new HttpError(
      403,
      c.app.i18n.Ts("globals.messages.permissionDenied", "name", "deliverability"),
    );
  }
  return next();
};

export function registerDeliverabilityRoutes(
  router: Router,
  deps: {
    clock: Clock;
    auth: Authentication;
    store: DeliverabilityStore;
    service: Deliverability;
    settings: () => DeliverabilitySettings;
    /** The account's counts, every project's together; without it (a fixture), this project's. */
    account: AccountCounts | undefined;
    /** Shared-inbox DMARC statistics reader when the instance Inbox is active. */
    dmarc?: ((limit: number, offset: number) => DmarcStats) | undefined;
  },
) {
  const { clock, auth, store, service, settings } = deps;
  const read = [auth.middleware("bounces:get"), global] as const;
  const route = (
    path: string,
    handler: (c: RequestContext) => Response,
    ...extra: Array<Middleware>
  ) => router.route("GET", `/api/deliverability${path}`, handler, ...read, ...extra);

  route("/overview", (c) => {
    const now = clock.now();
    const range = rangeOf(c, now);
    const kind = choice(c, "kind", messageKinds);
    const unit = choice(c, "unit", ["day", "hour"]) || "day";
    if (
      unit === "hour" &&
      Date.parse(range.to) - Date.parse(range.from) > MAX_HOURLY_DAYS * DAY_MS
    ) {
      throw bad(`Invalid unit: hourly buckets cover at most ${MAX_HOURLY_DAYS} days.`);
    }
    const current = settings();
    const totals = store.totals(range, kind);
    return ok({
      ...range,
      kind: kind || null,
      unit,
      ...overviewOf(totals, current),
      reputation: reputation(
        { sent: totals.sent, hard_bounced: totals.hard_bounced, complained: totals.complained },
        range,
        current.warnings,
      ),
      series: store.series(range, unit === "hour" ? "hour" : "day", kind),
      ingestion: service.ingestion(),
    });
  });

  route("/reputation", () => {
    const now = clock.now();
    const range = reputationRange(now);
    const { warnings } = settings();
    const project: Reputation = reputation(store.window(range), range, warnings);
    const account: Reputation = deps.account
      ? reputation(deps.account(range), range, warnings)
      : project;
    return ok({ project, account, ingestion: service.ingestion() });
  });

  route("/domains", (c) => {
    const range = rangeOf(c, clock.now());
    const by = choice(c, "by", ["recipient", "sender"]) || "recipient";
    const kind = choice(c, "kind", messageKinds);
    const limit = whole(c, "limit", 50, 500);
    return ok({
      ...range,
      by,
      results: store.domains(range, by === "sender" ? "sender" : "recipient", limit, kind),
    });
  });

  route("/dmarc", (c) => {
    const { page, per_page, offset } = dmarcPage(c);
    const read = deps.dmarc ?? ((limit: number, skip: number) => store.dmarc(limit, skip));
    return ok({ ...read(per_page, offset), page, per_page });
  });

  route("/messages", (c) => {
    const filter = filterOf(c, clock.now());
    const page = whole(c, "page", 1, 1_000_000);
    const perPage = whole(c, "per_page", 20, 100);
    const { total, results } = store.messages(filter, perPage, (page - 1) * perPage);
    return ok({ results, total, page, per_page: perPage });
  });

  route(
    "/messages/:id",
    (c) => {
      const id = getID(c);
      const found = typeof id === "number" ? store.message(id) : null;
      if (!found) {
        throw new HttpError(404, c.app.i18n.Ts("globals.messages.notFound", "name", "message"));
      }
      return ok(found);
    },
    hasID,
  );

  route("/export", (c) => {
    const filter = filterOf(c, clock.now());
    const rows = store.exportMessages(filter, MAX_EXPORT_ROWS);
    const text = new TextEncoder();
    let started = false;
    const body = new ReadableStream<Uint8Array>({
      // About one page per read of the client's: a slow client holds a page, not the table.
      pull(controller) {
        try {
          let lines = started ? "" : csvRecord(exportColumns.map(String));
          started = true;
          for (let n = 0; n < 1000; n++) {
            const next = rows.next();
            if (next.done) {
              if (lines) {
                controller.enqueue(text.encode(lines));
              }
              controller.close();
              return;
            }
            lines += csvRecord(exportColumns.map((column) => cell(next.value[column])));
          }
          controller.enqueue(text.encode(lines));
        } catch (error) {
          c.app.logger.error(error);
          controller.error(error);
        }
      },
      cancel: () => void rows.return(undefined),
    });
    return new Response(body, {
      headers: {
        "Content-Type": "text/csv",
        "Content-Disposition": "attachment; filename=ses_messages.csv",
        "Cache-Control": "no-cache",
      },
    });
  });

  route("/recipient", (c) => {
    const raw = single(c, "email") ?? "";
    const email = sanitizeEmail(raw);
    if (!email) {
      throw bad("Invalid email.");
    }
    const limit = whole(c, "limit", 100, 1000);
    return ok({ email, ...store.recipient(email, limit) });
  });

  route("/problems", (c) => {
    const range = rangeOf(c, clock.now());
    const limit = whole(c, "limit", 100, 1000);
    return ok({ ...range, results: store.problems(range, limit) });
  });

  route("/ingestion", () => ok(service.ingestion()));
}
