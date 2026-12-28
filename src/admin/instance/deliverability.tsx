// Native (B191b, D207): instance Deliverability page (/_/admin/instance/deliverability).
// Server-rendered account-wide 7-day sending reputation, ingestion health, and per-project breakdown.
import type { Level, Reputation } from "@/deliverability/reputation";
import type { Ingestion } from "@/deliverability/service";

export const DELIVERABILITY_PATH = "/_/admin/instance/deliverability";

export interface ProjectDeliverabilitySummary {
  readonly slug: string;
  readonly name: string;
  readonly reputation: Reputation;
  readonly ingestion: Ingestion;
}

export interface InstanceDeliverabilityState {
  readonly account: Reputation;
  readonly ingestion: Ingestion;
  readonly projects: ReadonlyArray<ProjectDeliverabilitySummary>;
}

const count = (n: number) => n.toLocaleString("en-US");
const pct = (rate: number, digits = 2) => `${(rate * 100).toFixed(digits)}%`;

const levelClasses: Record<Level, string> = {
  ok: "deliverability-ok",
  warning: "deliverability-warning",
  review: "deliverability-review",
  pause: "deliverability-pause",
};

const levelLabels: Record<Level, string> = {
  ok: "OK",
  warning: "Warning",
  review: "Under review",
  pause: "Pause risk",
};

const levelClass = (level: Level) => levelClasses[level];
const levelLabel = (level: Level) => levelLabels[level];

export function DeliverabilityBody({
  state,
  settingsHref,
}: {
  state: InstanceDeliverabilityState;
  settingsHref: string;
}) {
  const { account, ingestion, projects } = state;
  const bounceWidth = Math.min(100, (account.bounce.rate / 0.1) * 100).toFixed(1);
  const complaintWidth = Math.min(100, (account.complaint.rate / 0.005) * 100).toFixed(1);

  return (
    <section class="deliverability" data-testid="instance-deliverability">
      <header class="hstack justify-between mb-4">
        <h2>Deliverability</h2>
        <a class="button outline" href={settingsHref}>
          SES settings
        </a>
      </header>

      {ingestion.stale ? (
        <div
          role="alert"
          data-variant="warning"
          class="mb-4"
          data-testid="instance-ingestion-stale"
        >
          SES event ingestion is stale across all projects: last event received{" "}
          <strong>{ingestion.last_event_at}</strong> (threshold {ingestion.stale_hours} h).
        </div>
      ) : ingestion.last_event_at ? (
        <p class="text-light text-8 mb-4" data-testid="instance-ingestion-fresh">
          Latest SES event across all projects: <time>{ingestion.last_event_at}</time>
        </p>
      ) : (
        <div class="card mb-4 text-light" data-testid="instance-ingestion-none">
          No SES events have been received by any project yet.
        </div>
      )}

      <article class="card mb-4" data-testid="instance-account-reputation">
        <div class="hstack justify-between mb-2">
          <h3>Account sending reputation (7 days)</h3>
          <span class="text-light text-8">{count(account.sent)} sent across all projects</span>
        </div>
        {account.low_volume ? (
          <p class="text-light text-8 mb-2" data-testid="instance-low-volume">
            Low volume (&lt; 100 messages sent across all projects in the last 7 days): status stays
            OK.
          </p>
        ) : null}
        <div class="deliverability-gauges">
          <div class="gauge-box" data-testid="instance-gauge-bounce">
            <div class="hstack justify-between mb-1">
              <strong>Hard bounce rate</strong>
              <span class={`badge ${levelClass(account.bounce.level)}`}>
                {levelLabel(account.bounce.level)}
              </span>
            </div>
            <div class="gauge-value">{pct(account.bounce.rate, 2)}</div>
            <div class="gauge-bar">
              <div
                class={`gauge-fill ${levelClass(account.bounce.level)}`}
                style={`width: ${bounceWidth}%`}
              ></div>
              <span class="gauge-mark" style="left: 50%" title="AWS Review: 5%"></span>
            </div>
            <div class="gauge-meta text-light text-8">
              <span>{count(account.bounce.count)} hard bounces</span>
              <span>Warn {pct(account.bounce.warning, 1)} · Review 5% · Pause 10%</span>
            </div>
          </div>

          <div class="gauge-box" data-testid="instance-gauge-complaint">
            <div class="hstack justify-between mb-1">
              <strong>Complaint rate</strong>
              <span class={`badge ${levelClass(account.complaint.level)}`}>
                {levelLabel(account.complaint.level)}
              </span>
            </div>
            <div class="gauge-value">{pct(account.complaint.rate, 3)}</div>
            <div class="gauge-bar">
              <div
                class={`gauge-fill ${levelClass(account.complaint.level)}`}
                style={`width: ${complaintWidth}%`}
              ></div>
              <span class="gauge-mark" style="left: 20%" title="AWS Review: 0.1%"></span>
            </div>
            <div class="gauge-meta text-light text-8">
              <span>{count(account.complaint.count)} complaints</span>
              <span>Warn {pct(account.complaint.warning, 2)} · Review 0.1% · Pause 0.5%</span>
            </div>
          </div>
        </div>
      </article>

      <article class="card" data-testid="instance-projects-deliverability">
        <h3>Per-project breakdown (7 days)</h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Project</th>
                <th class="align-right">Sent</th>
                <th class="align-right">Hard bounce</th>
                <th class="align-right">Complaint</th>
                <th>Last event</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {projects.length === 0 ? (
                <tr>
                  <td colspan="6" class="text-light align-center">
                    No projects.
                  </td>
                </tr>
              ) : (
                projects.map((p) => (
                  <tr>
                    <td>
                      <strong>{p.name}</strong> <span class="text-light text-8">({p.slug})</span>
                    </td>
                    <td class="align-right">{count(p.reputation.sent)}</td>
                    <td class="align-right">
                      {count(p.reputation.bounce.count)} ({pct(p.reputation.bounce.rate, 2)}){" "}
                      <span class={`badge ${levelClass(p.reputation.bounce.level)}`}>
                        {levelLabel(p.reputation.bounce.level)}
                      </span>
                    </td>
                    <td class="align-right">
                      {count(p.reputation.complaint.count)} ({pct(p.reputation.complaint.rate, 3)}){" "}
                      <span class={`badge ${levelClass(p.reputation.complaint.level)}`}>
                        {levelLabel(p.reputation.complaint.level)}
                      </span>
                    </td>
                    <td class="text-8">
                      {p.ingestion.last_event_at ? (
                        p.ingestion.stale ? (
                          <span class="badge deliverability-warning">
                            Stale · {p.ingestion.last_event_at}
                          </span>
                        ) : (
                          p.ingestion.last_event_at
                        )
                      ) : (
                        <span class="text-light">None</span>
                      )}
                    </td>
                    <td class="align-right">
                      <a
                        class="button ghost small"
                        href={`/_/admin/instance/open/${encodeURIComponent(p.slug)}?next=%2F_%2Fadmin%2Fdeliverability`}
                      >
                        Open
                      </a>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </article>
    </section>
  );
}
