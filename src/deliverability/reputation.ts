// Native (B191, D207): sending reputation against Amazon SES's enforcement thresholds. AWS reviews an
// account at a 5% bounce rate or a 0.1% complaint rate and may pause its sending at 10% or 0.5%. The
// bounce rate counts hard bounces only, as AWS does; both rates are over messages sent.
import type { WindowCounts } from "@/deliverability/store";

export const THRESHOLDS = {
  bounce: { review: 0.05, pause: 0.1 },
  complaint: { review: 0.001, pause: 0.005 },
} as const;
/** The trailing window the reputation and its warning are judged over. */
export const REPUTATION_WINDOW_DAYS = 7;
/** Fewer messages than this in the window are no basis for a warning (AWS waits for volume too). */
export const MIN_VOLUME = 100;

export type Level = "ok" | "warning" | "review" | "pause";

export interface RateGauge {
  rate: number;
  count: number;
  warning: number;
  review: number;
  pause: number;
  level: Level;
}
export interface Reputation {
  from: string;
  to: string;
  sent: number;
  /** True when `sent` is under MIN_VOLUME: the rates are shown, no warning is raised. */
  low_volume: boolean;
  bounce: RateGauge;
  complaint: RateGauge;
}

/** Warning thresholds as fractions, from the instance's percent settings. */
export interface Warnings {
  bounce: number;
  complaint: number;
}

function gauge(
  count: number,
  sent: number,
  warning: number,
  limits: { review: number; pause: number },
): RateGauge {
  const rate = sent ? count / sent : 0;
  const level: Level =
    sent < MIN_VOLUME
      ? "ok"
      : rate >= limits.pause
        ? "pause"
        : rate >= limits.review
          ? "review"
          : rate >= warning
            ? "warning"
            : "ok";
  return { rate, count, warning, review: limits.review, pause: limits.pause, level };
}

export function reputation(
  counts: WindowCounts,
  range: { from: string; to: string },
  warnings: Warnings,
): Reputation {
  return {
    from: range.from,
    to: range.to,
    sent: counts.sent,
    low_volume: counts.sent < MIN_VOLUME,
    bounce: gauge(counts.hard_bounced, counts.sent, warnings.bounce, THRESHOLDS.bounce),
    complaint: gauge(counts.complained, counts.sent, warnings.complaint, THRESHOLDS.complaint),
  };
}

/** The trailing window ending at `now`. */
export function reputationRange(now: Date) {
  return {
    from: new Date(now.getTime() - REPUTATION_WINDOW_DAYS * 86_400_000).toISOString(),
    to: new Date(now.getTime() + 1).toISOString(),
  };
}

/** Sums of several projects' window counts: the account's, as far as iglo.email sees it. */
export function sumCounts(all: ReadonlyArray<WindowCounts>): WindowCounts {
  return all.reduce(
    (sum, counts) => ({
      sent: sum.sent + counts.sent,
      hard_bounced: sum.hard_bounced + counts.hard_bounced,
      complained: sum.complained + counts.complained,
    }),
    { sent: 0, hard_bounced: 0, complained: 0 },
  );
}
