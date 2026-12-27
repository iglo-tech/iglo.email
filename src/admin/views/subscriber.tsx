// Adapted from listmonk static/admin/views/subscriber.html, partials/subscriber-form.html,
// subscriber-info.html, subscriber-lists.html and bounces-table.html at 6fcd95f. The subscriber
// arrives from /api/subscribers/:id, which owns its permission check and list masking. The API has
// no chart endpoint, so the overview tab shows the record and, as upstream's, the activity tables over /api/subscribers/:id/activity (B5); the charts are not built. The events,
// enrollments and sends tabs are native (docs/design/05-sequences.md#admin-ui): their rows come from
// /api/subscribers/:id/*, under the same list scope, and reach the page through x-text.
import { Icon } from "@/admin/layout/icon";
import { must } from "@/invariant";
import type { AdminRequest, AdminView } from "@/admin/page";
import {
  Alert,
  AvatarLink,
  Breadcrumbs,
  EmptyRow,
  ListSelector,
  ManageLists,
  Preconfirm,
} from "@/admin/views/parts";
import { sendKeys } from "@/admin/views/sends";
import { subscriberKeys } from "@/admin/views/subscribers";
import type { Translation } from "@/i18n/i18n";
import { HttpError } from "@/server/response";
import { getID } from "@/server/validation";

export type SubscriberTab =
  | "activity"
  | "edit"
  | "lists"
  | "bounces"
  | "events"
  | "enrollments"
  | "sends";
/** What a tab needs beyond reading the subscriber. */
const tabPermission: Partial<Record<SubscriberTab, string>> = {
  bounces: "bounces:get",
  enrollments: "sequences:get",
  sends: "sends:get",
};

function Fields({ t }: { t: Translation }) {
  return (
    <>
      <label data-field="">
        {t.T("globals.fields.email")}
        <input name="email" type="email" maxlength="200" autofocus required x-model="form.email" />
      </label>
      <label data-field="">
        {t.T("globals.fields.name")}
        <input name="name" maxlength="200" x-model="form.name" />
      </label>
      <div data-field="">
        <label for="sub-status">{t.T("globals.fields.status")}</label>
        <select name="status" id="sub-status" required x-model="form.status">
          <option value="enabled">{t.T("globals.terms.enabled")}</option>
          <option value="disabled">{t.T("globals.terms.disabled")}</option>
          <option value="blocklisted">{t.T("globals.terms.blocklisted")}</option>
        </select>
        <small data-hint="">{t.T("subscribers.blocklistedHelp")}</small>
      </div>
    </>
  );
}
function SubscriberForm(props: { t: Translation; isNew: boolean; canSave: boolean }) {
  const { t, isNew, canSave } = props;
  const submit = { "x-on:submit.prevent": isNew ? "onSubmitNew" : "onSubmitUpdate" };
  return (
    <form method="post" {...submit}>
      <div class="page-content content">
        <section>
          <fieldset class="card">
            <legend>{t.T("globals.terms.profile")}</legend>
            <Fields t={t} />
          </fieldset>
          {isNew ? (
            <fieldset class="card">
              <legend>{t.T("globals.terms.lists")}</legend>
              <ListSelector model="form.lists" id="form-lists" t={t} />
              <Preconfirm model="form.preconfirm" enabled="hasOptinList" t={t} />
            </fieldset>
          ) : null}
          <fieldset class="card">
            <legend id="subscriber-attribs-label">{t.T("globals.terms.attribs")}</legend>
            <div data-field="">
              <textarea
                name="attribs"
                aria-labelledby="subscriber-attribs-label"
                rows="4"
                x-model="form.strAttribs"
                class="monospace"
              ></textarea>
              <small data-hint="">
                {t.T("subscribers.attribsHelp")}{" "}
                <code>{`{"job": "developer", "location": "Mars", "has_rocket": true}`}</code>
              </small>
            </div>
          </fieldset>
        </section>
        <footer class="hstack justify-end mt-6">
          {canSave ? (
            <button
              type="submit"
              data-variant="primary"
              data-testid="btn-save"
              x-bind:disabled="isLoading('subscribers.save')"
              x-bind:aria-busy="isLoading('subscribers.save')"
            >
              {t.T("globals.buttons.save")}
            </button>
          ) : null}
        </footer>
      </div>
    </form>
  );
}
function Overview({
  t,
  canSave,
  canSends,
}: {
  t: Translation;
  canSave: boolean;
  canSends: boolean;
}) {
  const copy = (name: string, field: string, label: string) => (
    <button
      type="button"
      class="small"
      data-variant="secondary"
      title={t.T("globals.messages.clickToCopy")}
      aria-label={label}
      x-on:click={`copyToClipboard(form.${field})`}
    >
      <strong>{name}</strong> <span x-text={`form.${field}`}></span>
    </button>
  );
  // Campaign counts come from campaign views and clicks only; sends are counted apart (B127).
  const stats = [
    ["subscribers.statCampaignsViewed", "campaignCount", "stat-campaigns"],
    ["subscribers.statCampaignViews", "totalViews", "stat-views"],
    ["subscribers.statCampaignClicks", "totalClicks", "stat-clicks"],
    ...(canSends ? [["subscribers.statSends", "sendCount", "stat-sends"]] : []),
  ];
  const width = stats.length === 4 ? "col-3" : "col-4";
  return (
    <div class="vstack gap-6 activity">
      <div class="card">
        <div class="row">
          <div class="col-6">
            <strong x-text="form.name"></strong>
            <div class="text-small text-light" x-text="niceDate(form.created_at)"></div>
          </div>
          <div class="col-6 hstack gap-2 justify-end">
            {copy(t.T("globals.fields.id"), "id", t.T("globals.fields.id"))}
            {copy(t.T("globals.fields.uuid"), "uuid", t.T("globals.fields.uuid"))}
            <template x-if="form.external_id">
              {copy(t.T("subscribers.externalId"), "external_id", t.T("subscribers.externalId"))}
            </template>
          </div>
        </div>
      </div>
      <div class="row">
        {stats.map(([label, value, test]) => (
          <div class={width}>
            <div class="card float stat-card">
              <h5 class="title">{t.T(must(label, "stat label"))}</h5>
              <div class="stat-value" data-testid={test} x-text={value}></div>
            </div>
          </div>
        ))}
      </div>
      {canSends ? (
        <small class="text-light" data-hint="">
          {t.T("subscribers.statSendsHelp")}
        </small>
      ) : null}
      <div class="card float has-table" x-show="views.length" style="display: none">
        <h5 class="title">{t.T("globals.terms.views")}</h5>
        <div class="table-wrapper">
          {canSave ? <Clear t={t} id="views-actions" type="campaign_views" /> : null}
          <table>
            <thead>
              <tr>
                <th>{t.T("globals.terms.campaign")}</th>
                <th width="10%" class="align-center">
                  {t.T("globals.terms.views")}
                </th>
                <th width="20%">{t.T("globals.fields.createdAt")}</th>
              </tr>
            </thead>
            <tbody>
              <template x-for="row in views" x-bind:key="row.key">
                <tr data-testid="view-row">
                  <td class="name">
                    <template x-if="row.id">
                      <a
                        class="unstyled"
                        x-bind:href="'/_/admin/campaigns/' + row.id"
                        x-text="row.name"
                      ></a>
                    </template>
                    <template x-if="row.id">
                      <div class="subject text-8 text-light" x-text="row.subject"></div>
                    </template>
                  </td>
                  <td
                    class="align-center"
                    data-label={t.T("globals.terms.views")}
                    x-text="row.view_count"
                  ></td>
                  <td
                    data-label={t.T("globals.fields.createdAt")}
                    x-text="niceDate(row.last_viewed_at)"
                  ></td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>
      <div class="card float has-table" x-show="clicks.length" style="display: none">
        <h5 class="title">{t.T("globals.terms.clicks")}</h5>
        <div class="table-wrapper">
          {canSave ? <Clear t={t} id="clicks-actions" type="link_clicks" /> : null}
          <table>
            <thead>
              <tr>
                <th>{t.T("globals.terms.campaign")}</th>
                <th>{t.T("globals.terms.url")}</th>
                <th width="10%" class="align-center">
                  {t.T("globals.terms.clicks")}
                </th>
                <th width="20%">{t.T("globals.fields.createdAt")}</th>
              </tr>
            </thead>
            <tbody>
              <template x-for="row in clicks" x-bind:key="row.key">
                <tr data-testid="click-row">
                  <td class="name">
                    <template x-if="row.campaign_id">
                      <a
                        class="unstyled"
                        x-bind:href="'/_/admin/campaigns/' + row.campaign_id"
                        x-text="row.campaign_name"
                      ></a>
                    </template>
                    <template x-if="row.campaign_id">
                      <div class="subject text-8 text-light" x-text="row.campaign_subject"></div>
                    </template>
                  </td>
                  <td class="link-click-url" data-label={t.T("globals.terms.url")}>
                    <template x-if="row.href">
                      <a
                        x-bind:href="row.href"
                        target="_blank"
                        rel="noopener noreferrer"
                        x-text="row.url"
                      ></a>
                    </template>
                    <template x-if="!row.href">
                      <span x-text="row.url"></span>
                    </template>
                  </td>
                  <td
                    class="align-center"
                    data-label={t.T("globals.terms.clicks")}
                    x-text="row.click_count"
                  ></td>
                  <td
                    data-label={t.T("globals.fields.createdAt")}
                    x-text="niceDate(row.last_clicked_at)"
                  ></td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
function Clear({ t, id, type }: { t: Translation; id: string; type: string }) {
  return (
    <ot-dropdown class="bulk-actions">
      <button
        popovertarget={id}
        type="button"
        class="small"
        aria-label={t.T("globals.buttons.more")}
        data-testid={`btn-${id}`}
      >
        <Icon name="more-vertical" />
      </button>
      <menu popover="" id={id}>
        <button
          type="button"
          role="menuitem"
          class="ghost"
          data-variant="danger"
          data-testid={`btn-clear-${type}`}
          x-bind:disabled="isLoading('subscribers')"
          {...{ "x-on:click.prevent": `onClearActivity('${type}')` }}
        >
          <Icon name="trash-2" /> {t.T("globals.buttons.clear")}
        </button>
      </menu>
    </ot-dropdown>
  );
}
const click = (handler: string) => ({ "x-on:click.prevent": handler });
const item = (test: string, icon: string, label: string, handler: string, danger = false) => (
  <button
    type="button"
    role="menuitem"
    class="ghost"
    data-testid={test}
    {...(danger ? { "data-variant": "danger" } : {})}
    {...click(handler)}
  >
    <Icon name={icon} /> {label}
  </button>
);
function Subscriptions({ t, canSave }: { t: Translation; canSave: boolean }) {
  return (
    <div class="card page-content has-table subscriptions">
      <div class="table-wrapper">
        <table>
          <thead>
            <tr>
              <th>{t.T("globals.terms.list")}</th>
              <th>{t.T("lists.optin")}</th>
              <th>{t.T("globals.fields.status")}</th>
              <th>{t.T("globals.fields.createdAt")}</th>
              <th>{t.T("globals.fields.updatedAt")}</th>
              {canSave ? <th></th> : null}
            </tr>
          </thead>
          <tbody>
            <template x-for="l in subscriptions" x-bind:key="l.id">
              <tr>
                <td>
                  <template x-if="l.restricted">
                    <span class="text-light" x-text="l.name"></span>
                  </template>
                  <template x-if="!l.restricted">
                    <div class="avatar">
                      <AvatarLink
                        kind="list"
                        name="l.name"
                        href="'/_/admin/lists/' + l.id"
                        title="viewTitle(l.name)"
                      />
                      <div class="avatar-label">
                        <a
                          x-bind:href="'/_/admin/lists/' + l.id"
                          class="unstyled"
                          x-text="l.name"
                        ></a>
                      </div>
                    </div>
                  </template>
                </td>
                <td data-label={t.T("lists.optin")}>
                  <span class="badge enum">
                    <svg class="icon">
                      <use x-bind:href="optinIcon(l.optin)"></use>
                    </svg>{" "}
                    <span x-text="optinLabel(l.optin)"></span>
                  </span>
                </td>
                <td data-label={t.T("globals.fields.status")}>
                  <template x-if="l.optin === 'single' && l.subscription_status === 'unconfirmed'">
                    <span class="text-light">–</span>
                  </template>
                  <template x-if="l.optin !== 'single' || l.subscription_status !== 'unconfirmed'">
                    <span class="badge enum" x-bind:class="'status-' + l.subscription_status">
                      <span class="dot">●</span>{" "}
                      <span x-text="statusLabel(l.subscription_status)"></span>
                    </span>
                  </template>
                </td>
                <td
                  data-label={t.T("globals.fields.createdAt")}
                  x-text="niceDate(l.subscription_created_at)"
                ></td>
                <td
                  data-label={t.T("globals.fields.updatedAt")}
                  x-text="niceDate(l.subscription_updated_at)"
                ></td>
                {canSave ? (
                  <td class="actions align-right">
                    <ot-dropdown>
                      <button
                        popovertarget=""
                        x-bind:popovertarget="'sub-list-' + l.id"
                        type="button"
                        class="ghost more icon"
                        aria-label={t.T("globals.buttons.more")}
                      >
                        <Icon name="more-vertical" />
                      </button>
                      <menu popover="" x-bind:id="'sub-list-' + l.id">
                        <template x-if="l.optin === 'double' && l.subscription_status === 'unconfirmed'">
                          {item(
                            "btn-confirm-sub",
                            "check-circle",
                            t.T("globals.buttons.confirmSubscription"),
                            "onConfirmSub(l.id)",
                          )}
                        </template>
                        <template x-if="l.subscription_status === 'unsubscribed'">
                          {item(
                            "btn-resubscribe",
                            "refresh-cw",
                            t.T("subscribers.reSubscribe"),
                            "onResubscribe(l.id)",
                          )}
                        </template>
                        <template x-if="l.subscription_status !== 'unsubscribed'">
                          {item(
                            "btn-unsubscribe",
                            "user-x",
                            t.T("globals.buttons.unsubscribe"),
                            "onUnsubscribe(l.id)",
                          )}
                        </template>
                        {item(
                          "btn-delete-sub",
                          "trash-2",
                          t.T("globals.buttons.delete"),
                          "onDeleteSub(l.id)",
                          true,
                        )}
                      </menu>
                    </ot-dropdown>
                  </td>
                ) : null}
              </tr>
            </template>
            <EmptyRow when="!subscriptions.length" colspan={6} t={t} />
          </tbody>
        </table>
      </div>
      {canSave ? (
        <dialog x-ref="manageDialog">
          <form {...{ "x-on:submit.prevent": "onManageLists" }}>
            <div class="dialog-card content">
              <header class="dialog-head">
                <h4 class="dialog-title">{t.T("subscribers.manageLists")}</h4>
              </header>
              <section class="dialog-body">
                <ManageLists model="manage" id="manage-lists" t={t} />
              </section>
              <footer class="dialog-foot hstack gap-3 justify-end">
                <button type="button" class="outline" x-on:click="$refs.manageDialog.close()">
                  {t.T("globals.buttons.close")}
                </button>
                <button
                  type="submit"
                  data-variant="primary"
                  x-bind:disabled="manage.lists.length === 0 || isLoading('subscribers')"
                  x-bind:aria-busy="isLoading('subscribers')"
                >
                  {t.T("globals.buttons.save")}
                </button>
              </footer>
            </div>
          </form>
        </dialog>
      ) : null}
    </div>
  );
}
function Bounces({ t }: { t: Translation }) {
  return (
    <div class="card page-content has-table bounces">
      <div class="table-wrapper">
        <table>
          <thead>
            <tr>
              <th>{t.T("globals.terms.campaign")}</th>
              <th>{t.T("globals.fields.source")}</th>
              <th>{t.T("globals.fields.type")}</th>
              <th>{t.T("globals.fields.createdAt")}</th>
            </tr>
          </thead>
          <tbody>
            <template x-for="b in bounces" x-bind:key="b.id">
              <tr data-testid="bounce-row">
                <td
                  data-label={t.T("globals.terms.campaign")}
                  x-text="b.campaign && b.campaign.name != null ? b.campaign.name : '-'"
                ></td>
                <td data-label={t.T("globals.fields.source")} x-text="b.source"></td>
                <td data-label={t.T("globals.fields.type")}>
                  <span class="badge enum" x-bind:class="'bounce-' + b.type" x-text="b.type"></span>
                </td>
                <td
                  data-label={t.T("globals.fields.createdAt")}
                  x-text="niceDate(b.created_at)"
                ></td>
              </tr>
            </template>
            <EmptyRow when="!bounces.length" colspan={4} t={t} />
          </tbody>
        </table>
      </div>
    </div>
  );
}
function Pages() {
  return (
    <nav class="pagination" aria-label="Pagination" x-show="activityPages.length > 1">
      <template x-for="p in activityPages" x-bind:key="p.key">
        <a
          x-bind:href="p.href"
          x-bind:class="{ 'pg-selected': p.current }"
          x-bind:aria-current="p.current ? 'page' : null"
          x-text="p.label"
        ></a>
      </template>
    </nav>
  );
}
// A sequence of an event, named (B127). The name links to the sequence only for a viewer who may
// read sequences; any other viewer reads the name as plain text.
function SequenceName({ item }: { item: string }) {
  return (
    <>
      <template x-if="canSequences">
        <a
          x-bind:href={`'/_/admin/sequences/' + ${item}.sequence_id`}
          x-text={`sequenceLabel(${item})`}
        ></a>
      </template>
      <template x-if="!canSequences">
        <span x-text={`sequenceLabel(${item})`}></span>
      </template>
    </>
  );
}
// The sequences an event started or exited, under a label, one per line (B127); nothing when there are
// none. One per line keeps a name with a colon apart from the next one.
function SequenceLinks({ list, label, testId }: { list: string; label: string; testId: string }) {
  return (
    <template x-if={`${list}.length`}>
      <div class="text-light" data-testid={testId}>
        {label}:
        <template x-for={`s in ${list}`} x-bind:key="s.sequence_id">
          <div>
            <SequenceName item="s" />
          </div>
        </template>
      </div>
    </template>
  );
}
function Events({ t }: { t: Translation }) {
  const data = t.T("subscribers.eventData");
  return (
    <div class="card page-content has-table">
      <div class="table-wrapper">
        <table>
          <thead>
            <tr>
              <th>{t.T("globals.fields.name")}</th>
              <th>{data}</th>
              <th>{t.T("subscribers.occurredAt")}</th>
              <th>{t.T("subscribers.sequences")}</th>
            </tr>
          </thead>
          <tbody>
            <template x-for="row in activity" x-bind:key="row.id">
              <tr data-testid="event-row">
                <td data-label={t.T("globals.fields.name")} x-text="row.name"></td>
                <td data-label={data}>
                  <pre x-text="pretty(row.data)"></pre>
                </td>
                <td
                  data-label={t.T("subscribers.occurredAt")}
                  x-text="niceDate(row.occurred_at, true)"
                ></td>
                <td data-label={t.T("subscribers.sequences")}>
                  <SequenceLinks
                    list="row.started"
                    label={t.T("subscribers.started")}
                    testId="event-started"
                  />
                  <SequenceLinks
                    list="row.exited"
                    label={t.T("subscribers.exited")}
                    testId="event-exited"
                  />
                  <template x-for="s in row.skipped" x-bind:key="s.sequence_id + ':' + s.reason">
                    <div class="text-light" data-testid="event-skipped">
                      {t.T("subscribers.notStarted")}: <SequenceName item="s" />
                      {" ("}
                      <span x-text="skipLabel(s.reason)"></span>
                      {")"}
                    </div>
                  </template>
                </td>
              </tr>
            </template>
            <EmptyRow when="!activity.length" colspan={4} t={t} />
          </tbody>
        </table>
        <Pages />
      </div>
    </div>
  );
}
function Enrollments({ t }: { t: Translation }) {
  const sequence = t.T("sequences.sequence");
  return (
    <div class="card page-content has-table">
      <div class="table-wrapper">
        <table>
          <thead>
            <tr>
              <th>{t.T("sequences.enrollment")}</th>
              <th>{sequence}</th>
              <th>{t.T("globals.fields.status")}</th>
              <th>{t.T("sequences.exitReason")}</th>
              <th>{t.T("globals.fields.createdAt")}</th>
            </tr>
          </thead>
          <tbody>
            <template x-for="row in activity" x-bind:key="row.id">
              <tr data-testid="enrollment-row">
                <td>
                  <a
                    x-bind:href="'/_/admin/sequences/enrollments/' + row.id"
                    x-text="'#' + row.id"
                  ></a>{" "}
                  <template x-if="row.test">
                    <span class="badge" data-variant="warning">
                      {t.T("sequences.testBadge")}
                    </span>
                  </template>
                </td>
                <td data-label={sequence} x-text="row.sequence_name"></td>
                <td data-label={t.T("globals.fields.status")}>
                  <span class="badge enum" x-text="row.status"></span>
                  <template x-if="row.held_until">
                    <div class="text-light text-8" data-testid="enrollment-held">
                      <span x-text="heldText(row)"></span>
                    </div>
                  </template>
                </td>
                <td
                  data-label={t.T("sequences.exitReason")}
                  x-text="exitText(row.exit_reason, row.finished_at, row.exit_condition)"
                ></td>
                <td
                  data-label={t.T("globals.fields.createdAt")}
                  x-text="niceDate(row.created_at, true)"
                ></td>
              </tr>
            </template>
            <EmptyRow when="!activity.length" colspan={5} t={t} />
          </tbody>
        </table>
        <Pages />
      </div>
    </div>
  );
}
// The subscriber's journaled sends, transactional and sequence (B127). Campaign mail is not in it.
function Sends({ t, id }: { t: Translation; id: string }) {
  return (
    <>
      <div class="hstack justify-end">
        <a
          role="button"
          class="outline"
          data-testid="link-all-sends"
          href={`/_/admin/sends?subscriber_id=${id}`}
        >
          {t.T("subscribers.allSends")}
        </a>
      </div>
      <div class="card page-content has-table">
        <div class="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>{t.T("globals.fields.id")}</th>
                <th>{t.T("subscribers.sendTo")}</th>
                <th>{t.T("globals.fields.type")}</th>
                <th>{t.T("sends.subject")}</th>
                <th>{t.T("sends.sequenceOrTemplate")}</th>
                <th>{t.T("globals.fields.status")}</th>
                <th>{t.T("subscribers.sentAt")}</th>
              </tr>
            </thead>
            <tbody>
              <template x-for="row in activity" x-bind:key="row.id">
                <tr data-testid="send-row">
                  <td data-label={t.T("globals.fields.id")} x-text="row.id"></td>
                  <td data-label={t.T("subscribers.sendTo")} x-text="row.to_email"></td>
                  <td data-label={t.T("globals.fields.type")} x-text="row.kind"></td>
                  <td data-label={t.T("sends.subject")} x-text="subjectText(row)"></td>
                  <td
                    data-label={t.T("sends.sequenceOrTemplate")}
                    x-text="sequenceOrTemplateText(row)"
                  ></td>
                  <td data-label={t.T("globals.fields.status")}>
                    <span
                      class="badge enum"
                      data-testid="send-status"
                      x-bind:data-variant="statusVariant(row.status)"
                      x-text="statusText(row.status)"
                    ></span>{" "}
                    <span class="text-light" x-text="skipText(row.skip_reason)"></span>
                  </td>
                  <td data-label={t.T("subscribers.sentAt")} x-text="sentText(row)"></td>
                </tr>
              </template>
              <EmptyRow when="!activity.length" colspan={7} t={t} />
            </tbody>
          </table>
          <Pages />
        </div>
      </div>
    </>
  );
}
function Tabs({
  id,
  tab,
  t,
  can,
}: {
  id: string;
  tab: SubscriberTab;
  t: Translation;
  can: AdminRequest["can"];
}) {
  const base = `/_/admin/subscribers/${id}`;
  const selected = (name: SubscriberTab) => (tab === name ? { "aria-selected": "true" } : {});
  return (
    <div role="tablist" data-variant="primary">
      <a role="tab" href={base} {...selected("activity")}>
        <Icon name="user" /> {t.T("globals.buttons.view")}
      </a>
      <a role="tab" href={`${base}/edit`} {...selected("edit")}>
        <Icon name="edit-2" /> {t.T("globals.buttons.edit")}
      </a>
      <a role="tab" href={`${base}/lists`} {...selected("lists")}>
        <Icon name="list" />{" "}
        <span>
          {t.Tc("globals.terms.lists", 2)} <span x-text="'(' + subscriptions.length + ')'"></span>
        </span>
      </a>
      {can("bounces:get") ? (
        <a role="tab" href={`${base}/bounces`} {...selected("bounces")}>
          <Icon name="corner-right-down" /> {t.T("globals.terms.bounces")}
        </a>
      ) : null}
      <a role="tab" href={`${base}/events`} {...selected("events")}>
        <Icon name="activity" /> {t.T("subscribers.events")}
      </a>
      {can("sequences:get") ? (
        <a role="tab" href={`${base}/enrollments`} {...selected("enrollments")}>
          <Icon name="clock" /> {t.T("sequences.enrollments")}
        </a>
      ) : null}
      {can("sends:get") ? (
        <a role="tab" href={`${base}/sends`} {...selected("sends")}>
          <Icon name="mail" /> {t.T("globals.terms.sends")}
        </a>
      ) : null}
    </div>
  );
}
const anySubscribers = ["subscribers:get", "subscribers:get_all"];
const keys = [
  ...subscriberKeys,
  "lists.optins.single",
  "lists.optins.double",
  ...sendKeys,
  // An enrollment's exit names its event or condition, and a cap hold names its time (B127).
  "sequences.exit.condition",
  "sequences.exit.conditionText",
  "sequences.exit.event",
  "sequences.exit.eventAt",
  "sequences.exit.source_error",
  "sequences.exit.trigger_missing",
  "sequences.heldByCap",
];

export const newSubscriberView: AdminView = ({ context, can }) => {
  const t = context.app.i18n;
  const title = t.T("subscribers.newSubscriber");
  return {
    title: `${title} / ${t.T("globals.terms.subscribers")}`,
    pageId: "subscribers.all",
    script: "subscribers",
    translationKeys: keys,
    config: { is_new: true },
    body: (
      <>
        <Breadcrumbs
          parent={t.T("globals.terms.subscribers")}
          href={can(...anySubscribers) ? "/_/admin/subscribers" : null}
          current={title}
        />
        <section class="subscribers" x-data="subscribersView">
          <header class="row page-header">
            <div class="col-6">
              <div class="hstack gap-1">
                <div class="avatar avatar-title">
                  <h1 class="page-title avatar-label">{title}</h1>
                </div>
              </div>
            </div>
          </header>
          <SubscriberForm t={t} isNew canSave={can("subscribers:manage")} />
        </section>
      </>
    ),
  };
};

export function subscriberView(tab: SubscriberTab): AdminView {
  return ({ context, can }) => {
    const t = context.app.i18n;
    const needed = tabPermission[tab];
    if (needed && !can(needed)) {
      throw new HttpError(403, t.Ts("globals.messages.permissionDenied", "name", needed));
    }
    const id = String(getID(context));
    const canSave = can("subscribers:manage");
    return {
      title: t.T("globals.terms.subscribers"),
      pageId: "subscribers.all",
      script: "subscribers",
      translationKeys: keys,
      config: {
        subscriber_id: id,
        tab,
        can_sends: can("sends:get"),
        can_sequences: can("sequences:get"),
      },
      body: (
        <section class="subscribers" x-data="subscribersView">
          <Breadcrumbs
            parent={t.T("globals.terms.subscribers")}
            href="/_/admin/subscribers"
            current={<span x-text="form.email"></span>}
          />
          <Alert name="error" />
          <div x-show="ready" style="display: none">
            <header class="row page-header">
              <div class="col-6">
                <div class="hstack gap-1">
                  <div
                    class="avatar avatar-title"
                    x-bind:class="{ disabled: form.status === 'blocklisted' }"
                  >
                    <AvatarLink
                      kind="subscriber"
                      name="form.name || form.email"
                      href="'/_/admin/subscribers/' + form.id"
                      title="viewTitle(form.name || form.email)"
                    />
                    <h1 class="page-title avatar-label">
                      <span x-text="form.email"></span>{" "}
                      <template x-if="form.status !== 'enabled'">
                        <span class="badge" x-bind:class="'status-' + form.status">
                          <span class="dot">●</span> <span x-text="statusLabel(form.status)"></span>
                        </span>
                      </template>
                    </h1>
                  </div>
                </div>
              </div>
              <div class="col-6 hstack justify-end buttons">
                {tab === "lists" && canSave ? (
                  <>
                    <template x-if="form.status !== 'blocklisted'">
                      <button
                        type="button"
                        class="outline external"
                        data-testid="btn-send-optin"
                        x-bind:disabled="!hasOptinSub"
                        {...{ "x-on:click.prevent": "onSendOptin" }}
                      >
                        <Icon name="mail" /> {t.T("subscribers.sendOptinConfirm")}
                      </button>
                    </template>
                    <button
                      type="button"
                      data-variant="primary"
                      data-testid="btn-manage"
                      {...{ "x-on:click.prevent": "onOpenManage" }}
                    >
                      <Icon name="list" /> {t.T("globals.buttons.manage")}
                    </button>
                  </>
                ) : null}
                {tab === "bounces" && can("bounces:manage") ? (
                  <template x-if="bounces.length">
                    <button
                      type="button"
                      class="outline external"
                      data-variant="danger"
                      data-testid="btn-clear-bounces"
                      {...{ "x-on:click.prevent": "onDeleteBounces" }}
                    >
                      <Icon name="trash-2" /> {t.T("globals.buttons.clear")}
                    </button>
                  </template>
                ) : null}
              </div>
            </header>
            <Tabs id={id} tab={tab} t={t} can={can} />
            {tab === "edit" ? <SubscriberForm t={t} isNew={false} canSave={canSave} /> : null}
            {tab === "lists" ? <Subscriptions t={t} canSave={canSave} /> : null}
            {tab === "bounces" ? <Bounces t={t} /> : null}
            {tab === "activity" ? (
              <Overview t={t} canSave={canSave} canSends={can("sends:get")} />
            ) : null}
            {tab === "events" ? <Events t={t} /> : null}
            {tab === "enrollments" ? <Enrollments t={t} /> : null}
            {tab === "sends" ? <Sends t={t} id={id} /> : null}
          </div>
        </section>
      ),
    };
  };
}
