// Native (B191, D207): one project's SES event intake, reputation warning and retention, over its
// message log (src/deliverability/store.ts). listmonk has no equivalent.
import type { Clock } from "@/clock";
import type { SesEvent } from "@/deliverability/events";
import { reputation, reputationRange } from "@/deliverability/reputation";
import type { Reputation, Warnings } from "@/deliverability/reputation";
import type { AlertMetric, Classified, DeliverabilityStore } from "@/deliverability/store";
import type { Purge } from "@/loops/purge";

/** The settings the intake reads at each event: instance keys and the project's tracking switch. */
export interface DeliverabilitySettings {
  /** False with `privacy.disable_tracking`: Open and Click events are not kept. */
  engagement: boolean;
  /** `privacy.individual_tracking`: without it a campaign message keeps no Open or Click event. */
  individualTracking: boolean;
  /** `ses.warning_bounce_rate` and `ses.warning_complaint_rate`, as fractions. */
  warnings: Warnings;
  /** `ses.cost_per_1000`, in dollars. */
  costPer1000: number;
  /** `ses.events_stale_hours`. */
  staleHours: number;
  /** `ses.events_retention_days`. */
  retentionDays: number;
}

/** Ingestion health: when the last SES event arrived, and whether that is too long ago. */
export interface Ingestion {
  last_event_at: string | null;
  stale: boolean;
  stale_hours: number;
}

/** A hard bounce or a complaint re-judges the warning at most this often (each is a 7-day scan). */
const EVALUATE_HARMFUL_MS = 60_000;
/** Other events re-judge a raised or unraised warning at most this often. */
const EVALUATE_EVERY_MS = 5 * 60_000;

export function createDeliverability(deps: {
  store: DeliverabilityStore;
  clock: Clock;
  settings: () => DeliverabilitySettings;
  /**
   * What the project's own records say the message was (its send, campaign delivery or test send);
   * null for mail the project did not send, which is not recorded.
   */
  classify: (event: SesEvent) => Classified | null;
  /** Queues `reputation.warning` to the project's webhooks, in the caller's transaction. */
  warn: (warning: Reputation & { metric: AlertMetric }) => void;
}) {
  const { store, clock, settings } = deps;
  let evaluatedAt = Number.NEGATIVE_INFINITY;

  /**
   * Raises a warning when a rate crosses its threshold over the trailing window, once per crossing,
   * and clears it when the rate falls back. In the caller's transaction.
   */
  function evaluate(current: DeliverabilitySettings) {
    const now = clock.now();
    evaluatedAt = now.getTime();
    const range = reputationRange(now);
    const state = reputation(store.window(range), range, current.warnings);
    const raised = store.alerts();
    for (const metric of ["bounce", "complaint"] as const) {
      const over = !state.low_volume && state[metric].rate >= state[metric].warning;
      if (over && !raised.has(metric)) {
        store.raise(metric);
        deps.warn({ ...state, metric });
      } else if (!over && raised.has(metric)) {
        store.clear(metric);
      }
    }
  }

  return {
    /** Records one verified SES event, in the caller's write transaction (the SNS receipt's). */
    receive(event: SesEvent) {
      const classified = deps.classify(event);
      if (!classified) {
        return;
      }
      const current = settings();
      // An anonymous campaign view names nobody, so SES's own engagement must not either (D207).
      const engagement =
        current.engagement &&
        (current.individualTracking || classified.kind === "tx" || classified.kind === "sequence");
      if (!store.record(event, classified, engagement)) {
        return;
      }
      const harmful =
        (event.type === "Bounce" && event.bounceType === "hard") || event.type === "Complaint";
      const since = clock.now().getTime() - evaluatedAt;
      if (since >= (harmful ? EVALUATE_HARMFUL_MS : EVALUATE_EVERY_MS)) {
        evaluate(current);
      }
    },
    ingestion(): Ingestion {
      const last = store.lastEventAt();
      const hours = settings().staleHours;
      return {
        last_event_at: last,
        stale: !!last && clock.now().getTime() - Date.parse(last) > hours * 3_600_000,
        stale_hours: hours,
      };
    },
    /** The retention loop's pass over messages older than `ses.events_retention_days`. */
    purge: ((now, limit) =>
      store.purge(
        new Date(now.getTime() - settings().retentionDays * 86_400_000),
        limit,
      )) satisfies Purge,
  };
}
export type Deliverability = ReturnType<typeof createDeliverability>;
