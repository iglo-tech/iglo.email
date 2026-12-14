// Native (B191b, D207): project SES deliverability & engagement dashboard.
// Reads /api/deliverability/* through assets/admin/js/views/deliverability.js; stored values reach
// the DOM only via x-text. List-role users get 403, matching the API.
import { Icon } from "@/admin/layout/icon";
import type { AdminView } from "@/admin/page";
import { HttpError } from "@/server/response";

export const deliverabilityView: AdminView = ({ identity }) => {
  if (identity.user.list_role_id !== null) {
    throw new HttpError(403, "Insufficient permissions.");
  }
  return {
    title: "Deliverability",
    pageId: "deliverability",
    script: "deliverability",
    body: (
      <section class="deliverability" x-data="deliverability">
        <header class="hstack justify-between mb-4">
          <h2>Deliverability</h2>
          <div class="hstack">
            <a
              class="button outline"
              data-testid="deliverability-export"
              x-bind:href="exportUrl"
              download=""
            >
              <Icon name="download-cloud" /> Export CSV
            </a>
          </div>
        </header>

        <div
          role="alert"
          data-variant="danger"
          class="mb-4"
          x-show="error"
          x-text="error"
          style="display: none"
        ></div>

        <div
          role="alert"
          data-variant="warning"
          class="mb-4"
          data-testid="ingestion-stale"
          x-show="ingestion.stale"
          style="display: none"
        >
          SES event ingestion is stale: last event received{" "}
          <strong x-text="formatDate(ingestion.last_event_at)"></strong> (threshold{" "}
          <span x-text="ingestion.stale_hours"></span> h). Check the SES configuration set and SNS
          subscription.
        </div>

        <div
          class="card mb-4 text-light"
          data-testid="ingestion-none"
          x-show="ingestionLoaded && !ingestion.last_event_at"
          style="display: none"
        >
          No SES events have been received yet. Configure an SES configuration set with an SNS event
          destination pointing to this instance&apos;s SES webhook to populate deliverability
          analytics.
        </div>

        <div
          class="text-light mb-4 text-8"
          data-testid="ingestion-fresh"
          x-show="ingestion.last_event_at && !ingestion.stale"
          style="display: none"
        >
          Last SES event received <time x-text="formatDate(ingestion.last_event_at)"></time>
        </div>

        {/* 7-day Sending Reputation Gauges */}
        <article class="card mb-4" data-testid="reputation-card">
          <div class="hstack justify-between mb-2">
            <h3>Sending reputation (7 days)</h3>
            <span class="text-light text-8" x-text="reputationVolumeLabel"></span>
          </div>
          <p
            class="text-light text-8 mb-2"
            data-testid="reputation-low-volume"
            x-show="rep.project && rep.project.low_volume"
            style="display: none"
          >
            Low volume (&lt; 100 messages sent in the last 7 days): rates are shown for visibility;
            status stays OK and warnings do not fire until volume reaches 100.
          </p>
          <div class="deliverability-gauges" x-show="rep.project" style="display: none">
            <div class="gauge-box" data-testid="gauge-bounce">
              <div class="hstack justify-between mb-1">
                <strong>Hard bounce rate</strong>
                <span
                  class="badge"
                  x-bind:class="bounceLevelClass"
                  x-text="bounceLevelLabel"
                ></span>
              </div>
              <div class="gauge-value" x-text="bounceRateText"></div>
              <div class="gauge-bar">
                <div
                  class="gauge-fill"
                  x-bind:class="bounceLevelClass"
                  x-bind:style="bounceBarStyle"
                ></div>
                <span class="gauge-mark" style="left: 50%" title="AWS Review: 5%"></span>
              </div>
              <div class="gauge-meta text-light text-8">
                <span x-text="bounceCountText"></span>
                <span x-text="bounceThresholdsText"></span>
              </div>
            </div>

            <div class="gauge-box" data-testid="gauge-complaint">
              <div class="hstack justify-between mb-1">
                <strong>Complaint rate</strong>
                <span
                  class="badge"
                  x-bind:class="complaintLevelClass"
                  x-text="complaintLevelLabel"
                ></span>
              </div>
              <div class="gauge-value" x-text="complaintRateText"></div>
              <div class="gauge-bar">
                <div
                  class="gauge-fill"
                  x-bind:class="complaintLevelClass"
                  x-bind:style="complaintBarStyle"
                ></div>
                <span class="gauge-mark" style="left: 20%" title="AWS Review: 0.1%"></span>
              </div>
              <div class="gauge-meta text-light text-8">
                <span x-text="complaintCountText"></span>
                <span x-text="complaintThresholdsText"></span>
              </div>
            </div>
          </div>
          <div
            class="text-light text-8 mt-2"
            data-testid="reputation-account-summary"
            x-show="rep.account"
            style="display: none"
            x-text="accountSummaryText"
          ></div>
        </article>

        {/* Range & Kind Filters */}
        <form class="card mb-4 deliverability-filters" {...{ "x-on:submit.prevent": "applyRange" }}>
          <div class="hstack flex-wrap gap-2">
            <button type="button" class="outline small" x-on:click="setPreset(1)">
              24h
            </button>
            <button type="button" class="outline small" x-on:click="setPreset(7)">
              7d
            </button>
            <button type="button" class="outline small" x-on:click="setPreset(30)">
              30d
            </button>
            <button type="button" class="outline small" x-on:click="setPreset(90)">
              90d
            </button>
            <label class="inline-field">
              From
              <input type="date" name="from" x-model="from" required />
            </label>
            <label class="inline-field">
              To
              <input type="date" name="to" x-model="to" required />
            </label>
            <label class="inline-field">
              Bucket
              <select name="unit" x-model="unit" x-on:change="reloadAll">
                <option value="day">Daily</option>
                <option value="hour">Hourly (≤14d)</option>
              </select>
            </label>
            <label class="inline-field">
              Type
              <select name="kind" x-model="kind" x-on:change="reloadAll">
                <option value="">All types</option>
                <option value="campaign">Campaign</option>
                <option value="tx">Transactional</option>
                <option value="sequence">Sequence</option>
                <option value="test">Test</option>
              </select>
            </label>
            <button type="submit" class="small">
              Apply
            </button>
          </div>
        </form>

        {/* Overview KPI Cards */}
        <div class="deliverability-kpis mb-4" data-testid="deliverability-kpis">
          <article class="card kpi-card">
            <span class="kpi-label text-light">Sent</span>
            <strong class="kpi-num" data-testid="kpi-sent" x-text="kpiSent"></strong>
            <span class="kpi-sub text-light text-8" x-text="kpiCost"></span>
          </article>
          <article class="card kpi-card">
            <span class="kpi-label text-light">Delivered</span>
            <strong class="kpi-num" data-testid="kpi-delivered" x-text="kpiDelivered"></strong>
            <span class="kpi-sub text-light text-8" x-text="kpiDeliveryRate"></span>
          </article>
          <article class="card kpi-card">
            <span class="kpi-label text-light">Opened</span>
            <strong class="kpi-num" data-testid="kpi-opened" x-text="kpiOpened"></strong>
            <span class="kpi-sub text-light text-8" x-text="kpiOpenRate"></span>
          </article>
          <article class="card kpi-card">
            <span class="kpi-label text-light">Clicked</span>
            <strong class="kpi-num" data-testid="kpi-clicked" x-text="kpiClicked"></strong>
            <span class="kpi-sub text-light text-8" x-text="kpiClickRate"></span>
          </article>
          <article class="card kpi-card">
            <span class="kpi-label text-light">Hard bounced</span>
            <strong class="kpi-num" data-testid="kpi-hard-bounced" x-text="kpiHardBounced"></strong>
            <span class="kpi-sub text-light text-8" x-text="kpiHardBounceRate"></span>
          </article>
          <article class="card kpi-card">
            <span class="kpi-label text-light">Soft / Delayed</span>
            <strong class="kpi-num" x-text="kpiSoftDelayed"></strong>
            <span class="kpi-sub text-light text-8" x-text="kpiSoftBounceRate"></span>
          </article>
          <article class="card kpi-card">
            <span class="kpi-label text-light">Complained</span>
            <strong class="kpi-num" data-testid="kpi-complained" x-text="kpiComplained"></strong>
            <span class="kpi-sub text-light text-8" x-text="kpiComplaintRate"></span>
          </article>
          <article class="card kpi-card">
            <span class="kpi-label text-light">Rejected / Failed</span>
            <strong class="kpi-num" x-text="kpiRejectedFailed"></strong>
            <span class="kpi-sub text-light text-8">Pre-send</span>
          </article>
        </div>

        {/* Volume Chart */}
        <article class="card mb-4" data-testid="deliverability-chart-card">
          <h3>Volume</h3>
          <div class="chart-box" style="height: 260px">
            <canvas id="deliverability-volume-chart"></canvas>
          </div>
        </article>

        {/* Domains Breakdown */}
        <article class="card mb-4" data-testid="deliverability-domains">
          <div class="hstack justify-between mb-2">
            <h3>Domains</h3>
            <div class="hstack">
              <button
                type="button"
                class="small"
                x-bind:class="recipientTabClass"
                x-on:click="setDomainBy('recipient')"
              >
                Recipient domains
              </button>
              <button
                type="button"
                class="small"
                x-bind:class="senderTabClass"
                x-on:click="setDomainBy('sender')"
              >
                Sending domains
              </button>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Domain</th>
                  <th class="align-right">Sent</th>
                  <th class="align-right">Delivered</th>
                  <th class="align-right">Opened</th>
                  <th class="align-right">Hard bounce</th>
                  <th class="align-right">Soft bounce</th>
                  <th class="align-right">Complaints</th>
                  <th class="align-right">Delayed</th>
                </tr>
              </thead>
              <tbody>
                <template x-if="!domains.length">
                  <tr>
                    <td colspan="8" class="text-light align-center">
                      No domain data in this range.
                    </td>
                  </tr>
                </template>
                <template x-for="d in domains" x-bind:key="d.domain">
                  <tr>
                    <td x-text="d.domain"></td>
                    <td class="align-right" x-text="num(d.sent)"></td>
                    <td class="align-right" x-text="num(d.delivered)"></td>
                    <td class="align-right" x-text="num(d.opened)"></td>
                    <td class="align-right" x-text="domainHardBounce(d)"></td>
                    <td class="align-right" x-text="num(d.soft_bounced)"></td>
                    <td class="align-right" x-text="num(d.complained)"></td>
                    <td class="align-right" x-text="num(d.delayed)"></td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
        </article>

        {/* Message Log */}
        <article class="card mb-4" data-testid="deliverability-messages">
          <div class="hstack justify-between flex-wrap gap-2 mb-2">
            <h3>
              Message log <span class="text-light text-8" x-text="messagesCountLabel"></span>
            </h3>
            <form class="hstack gap-2" {...{ "x-on:submit.prevent": "searchMessages" }}>
              <select x-model="msgStatus" x-on:change="searchMessages" aria-label="Status filter">
                <option value="">All statuses</option>
                <option value="sent">Sent</option>
                <option value="delivered">Delivered</option>
                <option value="delayed">Delayed</option>
                <option value="bounced">Bounced</option>
                <option value="complained">Complained</option>
                <option value="rejected">Rejected</option>
                <option value="failed">Failed</option>
              </select>
              <input
                type="search"
                placeholder="Recipient or subject…"
                x-model="msgQuery"
                aria-label="Search recipient or subject"
              />
              <button type="submit" class="outline small">
                Filter
              </button>
            </form>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Sent at</th>
                  <th>Type</th>
                  <th>Recipient</th>
                  <th>Subject</th>
                  <th>Status</th>
                  <th class="align-right">Opens / Clicks</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <template x-if="!messages.length">
                  <tr>
                    <td colspan="7" class="text-light align-center">
                      No messages match these filters.
                    </td>
                  </tr>
                </template>
                <template x-for="m in messages" x-bind:key="m.id">
                  <tr>
                    <td class="text-8" x-text="formatDate(m.sent_at)"></td>
                    <td>
                      <span class="badge enum" x-text="m.kind"></span>
                    </td>
                    <td x-text="m.recipient"></td>
                    <td x-text="m.subject || '-'"></td>
                    <td>
                      <span
                        class="badge"
                        x-bind:class="statusClass(m)"
                        x-text="statusText(m)"
                      ></span>
                    </td>
                    <td class="align-right text-8" x-text="engagementText(m)"></td>
                    <td class="align-right">
                      <button
                        type="button"
                        class="ghost small"
                        data-testid="message-timeline-btn"
                        x-on:click="openTimeline(m.id)"
                      >
                        Timeline
                      </button>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          <div
            class="hstack justify-between mt-2"
            x-show="msgTotal > msgPerPage"
            style="display: none"
          >
            <button
              type="button"
              class="outline small"
              x-bind:disabled="msgPage <= 1"
              x-on:click="prevPage"
            >
              Previous
            </button>
            <span class="text-light text-8" x-text="pageLabel"></span>
            <button
              type="button"
              class="outline small"
              x-bind:disabled="isLastPage"
              x-on:click="nextPage"
            >
              Next
            </button>
          </div>
        </article>

        {/* Recipient Lookup & Problem Recipients */}
        <div class="deliverability-split mb-4">
          <article class="card" data-testid="deliverability-recipient">
            <h3>Recipient lookup</h3>
            <form class="hstack gap-2 mb-3" {...{ "x-on:submit.prevent": "lookupRecipient" }}>
              <input
                type="email"
                placeholder="user@example.com"
                x-model="recipientEmail"
                required
                aria-label="Recipient email"
              />
              <button type="submit" class="outline small">
                Look up
              </button>
            </form>
            <div
              role="alert"
              data-variant="danger"
              class="mb-2"
              x-show="recipientError"
              x-text="recipientError"
              style="display: none"
            ></div>
            <template x-if="recipientData">
              <div>
                <p class="text-8 text-light mb-2" x-text="recipientSummary"></p>
                <div class="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Sent at</th>
                        <th>Subject</th>
                        <th>Status</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      <template x-if="!recipientData.messages.length">
                        <tr>
                          <td colspan="4" class="text-light align-center">
                            No messages recorded for this address.
                          </td>
                        </tr>
                      </template>
                      <template x-for="m in recipientData.messages" x-bind:key="m.id">
                        <tr>
                          <td class="text-8" x-text="formatDate(m.sent_at)"></td>
                          <td x-text="m.subject || '-'"></td>
                          <td>
                            <span
                              class="badge"
                              x-bind:class="statusClass(m)"
                              x-text="statusText(m)"
                            ></span>
                          </td>
                          <td class="align-right">
                            <button
                              type="button"
                              class="ghost small"
                              x-on:click="openTimeline(m.id)"
                            >
                              Timeline
                            </button>
                          </td>
                        </tr>
                      </template>
                    </tbody>
                  </table>
                </div>
              </div>
            </template>
          </article>

          <article class="card" data-testid="deliverability-problems">
            <h3>Problem recipients</h3>
            <p class="text-light text-8 mb-2">
              Addresses with a hard bounce, a complaint, or 2+ soft bounces in this range.
            </p>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Recipient</th>
                    <th class="align-right">Hard</th>
                    <th class="align-right">Soft</th>
                    <th class="align-right">Complaints</th>
                    <th>Last problem</th>
                  </tr>
                </thead>
                <tbody>
                  <template x-if="!problems.length">
                    <tr>
                      <td colspan="5" class="text-light align-center">
                        No problem recipients in this range.
                      </td>
                    </tr>
                  </template>
                  <template x-for="p in problems" x-bind:key="p.recipient">
                    <tr>
                      <td>
                        <button
                          type="button"
                          class="ghost small"
                          x-on:click="inspectRecipient(p.recipient)"
                          x-text="p.recipient"
                        ></button>
                      </td>
                      <td class="align-right" x-text="num(p.hard_bounced)"></td>
                      <td class="align-right" x-text="num(p.soft_bounced)"></td>
                      <td class="align-right" x-text="num(p.complained)"></td>
                      <td class="text-8" x-text="formatDate(p.last_problem_at)"></td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>
          </article>
        </div>

        {/* Message Event Timeline Dialog */}
        <dialog x-ref="timelineDialog" data-testid="timeline-dialog" class="deliverability-dialog">
          <header class="hstack justify-between mb-3">
            <h3 x-text="timelineTitle"></h3>
            <button type="button" class="ghost small" x-on:click="closeTimeline">
              Close
            </button>
          </header>
          <template x-if="timeline">
            <div>
              <p class="text-8 text-light mb-3" x-text="timelineMeta"></p>
              <ol class="deliverability-timeline">
                <template x-for="(ev, idx) in timeline.events" x-bind:key="idx">
                  <li>
                    <div class="hstack justify-between">
                      <strong x-text="ev.type"></strong>
                      <span class="text-light text-8" x-text="formatDate(ev.occurred_at)"></span>
                    </div>
                    <pre
                      class="timeline-detail text-8"
                      x-show="hasDetail(ev)"
                      x-text="formatDetail(ev)"
                    ></pre>
                  </li>
                </template>
              </ol>
            </div>
          </template>
        </dialog>
      </section>
    ),
  };
};
