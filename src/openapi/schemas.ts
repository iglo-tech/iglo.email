// The document's schemas. Upstream's docs/swagger/collections.yaml is where the ported ones started;
// each is corrected to what the server answers, which the OpenAPI contract checks.
import { ERROR_CODES } from "@/server/error-codes";
import { connectors } from "@/sources/connectors";

export type Schema = Record<string, unknown>;

const string = { type: "string" };
/** The stable error `code` (B131): every code the server can send. */
export const errorCode = { type: "string", enum: [...ERROR_CODES] };
const integer = { type: "integer" };
const number = { type: "number" };
const boolean = { type: "boolean" };
const time = { type: "string", format: "date-time" };
const uuid = { type: "string", format: "uuid" };
/** A free-form JSON object. */
export const free = { type: "object", additionalProperties: true };

export const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
export const array = (items: Schema) => ({ type: "array", items });
export const nullable = (schema: Schema) =>
  schema.$ref !== undefined || schema.oneOf !== undefined
    ? { anyOf: [schema, { type: "null" }] }
    : { ...schema, type: [schema.type, "null"] };
const choice = (...values: Array<string>) => ({ type: "string", enum: values });
const messageStatus = choice(
  "received",
  "draft",
  "sending",
  "sent",
  "unknown",
  "failed",
  "bounced",
);
/** Every property is required unless it is named in `optional`. */
export const object = (properties: Record<string, Schema>, optional: Array<string> = []) => ({
  type: "object",
  properties,
  required: Object.keys(properties).filter((name) => !optional.includes(name)),
});
const map = (value: Schema) => ({ type: "object", additionalProperties: value });
/** A write body: nothing is required unless it is named. */
const input = (properties: Record<string, Schema>, required: Array<string> = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
});
/**
 * The paged collection of `item`. Upstream's collections also echo `search` and `query`. Where
 * a page past the end is null rather than empty, `pastEnd` says so.
 */
export const page = (item: Schema, echoed = false, pastEnd = false): Schema =>
  object({
    results: pastEnd
      ? { ...nullable(array(item)), description: "Null for a page past the last one." }
      : array(item),
    ...(echoed ? { search: string, query: string } : {}),
    total: integer,
    per_page: { ...integer, description: "0 for `per_page=all`." },
    page: integer,
  });

const subscriberStatus = choice("enabled", "disabled", "blocklisted");
const subscriptionStatus = choice("unconfirmed", "confirmed", "unsubscribed");
const listType = choice("public", "private", "temporary");
const listOptin = choice("single", "double");
const listStatus = choice("active", "archived");
const contentType = choice("richtext", "html", "plain", "markdown", "visual");
const campaignStatus = choice("draft", "running", "scheduled", "paused", "cancelled", "finished");
const sendStatus = choice("queued", "sending", "sent", "failed", "skipped", "unknown");
const sendKind = choice("transactional", "marketing");
const enrollmentStatus = choice("active", "completed", "exited", "canceled");
const stepKind = choice("transactional", "marketing");
const bounceType = choice("soft", "hard", "complaint");
const checkState = {
  ...choice("pass", "fail", "skip", "unknown"),
  description:
    "skip: not run (off, trusted, an earlier failure, or for DNS an address literal such as a@[192.0.2.10]). unknown: DNS failed transiently, which counts as a pass.",
};
const webhookEvent = choice(
  "subscriber.unsubscribed",
  "subscriber.blocklisted",
  "subscriber.deleted",
  "bounce.recorded",
  "send.failed",
  "reputation.warning",
);
const listPermission = choice("list:get", "list:manage");

const listFields = {
  id: integer,
  created_at: time,
  updated_at: time,
  uuid,
  name: string,
  type: listType,
  optin: listOptin,
  status: listStatus,
};
const roleList = object({ id: integer, name: string, permissions: array(listPermission) });
const trigger = input(
  {
    event: string,
    where: free,
    // B150c (D172): an external sequence's history check, read from its source.
    condition: {
      ...ref("Condition"),
      description:
        "External sequences only (D172): a condition of `event` and `recipient` predicates read from the source when the trigger record arrives. A `since` is a duration counted back from the record's occurredAt, every window ends at the record, and counts include it. On an external sequence `where` takes only `data.*` equalities.",
    },
  },
  ["event"],
);
/** B150c (D172): a source record an external sequence's preview, test or enrollment starts from. */
const externalTrigger = {
  ...string,
  pattern: "^[A-Za-z0-9_-]{1,100}$",
  description:
    "External sequences only (D172): a record of the subscriber's in the source, under the trigger's name. Absent: the subscriber's latest such record. Not with `trigger_event_id`.",
};
const step = {
  wait: { ...string, description: "ISO 8601 duration." },
  kind: stepKind,
  subject: nullable(string),
  condition: nullable(ref("Condition")),
  aggregates: {
    ...nullable(ref("Aggregates")),
    description: "Named event aggregates the template reads as `aggregates`. Null for none.",
  },
  on_false: choice("skip", "exit"),
  cap_policy: choice("defer", "skip"),
  max_late: nullable(string),
};
const sequenceFields = () => ({
  name: string,
  status: choice("draft", "active", "paused", "archived"),
  source: {
    ...choice("events", "external"),
    description:
      "Where the trigger, conditions and aggregates read what users did (D172): pushed events (default) or the project's source, which must be configured. An update without it keeps the stored one; it cannot change while the sequence has enrollments.",
  },
  trigger,
  exit_on: array(string),
  reentry: choice("never", "after_exit", "always"),
  list_id: nullable(integer),
});
const counts = {
  sends: integer,
  views: integer,
  unique_views: integer,
  clicks: integer,
  unique_clicks: integer,
};

/** The source keys (B150a, D170, D188): absent while the instance's sources module is off. */
const SOURCE_KEYS = [
  "source.connector",
  "source.url",
  "source.auth_collection",
  "source.identity",
  "source.password",
  "source.events",
  "source.recipients",
  "source.users",
  "source.grant_lists",
];

// B139 (D154): a project host's settings API serves its project keys and the read-only root URL;
// the instance keys are on the instance host, which is not in this document.
const settings = (): Schema =>
  object(
    {
      "app.site_name": string,
      "app.site_url": string,
      "app.favicon_url": string,
      "app.from_email": array(string),
      "app.logo_url": string,
      "app.max_send_errors": integer,
      "app.enable_public_archive": boolean,
      "app.enable_public_subscription_page": boolean,
      "app.show_optin_page": boolean,
      "app.enable_public_archive_rss_content": boolean,
      "app.send_optin_confirmation": boolean,
      "app.notify_emails": array(string),
      "app.lang": string,
      "privacy.individual_tracking": boolean,
      "privacy.disable_tracking": boolean,
      "privacy.unsubscribe_header": boolean,
      "privacy.allow_blocklist": boolean,
      "privacy.allow_export": boolean,
      "privacy.allow_wipe": boolean,
      "privacy.allow_preferences": boolean,
      // B147 (D160): the preference center's profile fields.
      "privacy.preference_fields": array(
        object({
          key: string,
          label: string,
          type: choice("text", "number", "boolean", "date", "select"),
          editable: boolean,
          required: boolean,
          min: nullable(integer),
          max: nullable(integer),
          options: array(string),
        }),
      ),
      "privacy.exportable": array(string),
      "privacy.domain_blocklist": array(string),
      "privacy.domain_allowlist": array(string),
      "privacy.record_optin_ip": boolean,
      "marketing.min_interval": string,
      "security.captcha": object({
        altcha: object({ enabled: boolean, complexity: integer }),
        hcaptcha: object({ enabled: boolean, key: string, secret: string }),
      }),
      "security.trusted_urls": array(string),
      "security.public_rate_limit": object({
        subscribe: integer,
        optin: integer,
        unsubscribe: integer,
        privacy: integer,
      }),
      "upload.extensions": array(string),
      "upload.filesystem.upload_path": string,
      "upload.filesystem.upload_uri": string,
      "bounce.actions": object({
        soft: object({ count: integer, action: string }),
        hard: object({ count: integer, action: string }),
        complaint: object({ count: integer, action: string }),
      }),
      "appearance.brand.accent": string,
      "appearance.brand.font": string,
      "appearance.brand.header": string,
      "appearance.public.custom_css": string,
      "appearance.public.custom_js": string,
      // B150a (D170, D188): the project's external source (15-external-sources section 2); the
      // password is masked, and no connector or an empty URL is no source. Absent while the
      // instance's sources module is off.
      "source.connector": choice("", ...Object.keys(connectors)),
      "source.url": string,
      "source.auth_collection": string,
      "source.identity": string,
      "source.password": string,
      "source.events": object({
        collection: string,
        user: string,
        name: string,
        data: string,
        occurred_at: string,
        key: string,
      }),
      "source.recipients": object({
        collection: string,
        email: string,
        name: string,
        opt_out: string,
      }),
      "source.users": object({ collection: string, leaving_filter: string }),
      "source.grant_lists": array(
        object({
          event: string,
          where: map({ type: ["string", "number", "boolean"] }),
          lists: array(integer),
        }),
      ),
      "app.root_url": string,
    },
    SOURCE_KEYS,
  );

const inboxFolder = choice("inbox", "archive", "spam", "trash");
const person = object({
  name: { ...string, description: "Empty when the message gave none." },
  address: string,
});
const people = array(ref("InboxAddress"));
const inboxAlias = object({ address: string, display_name: string });
const threadSummary = {
  uuid,
  mailbox_uuid: uuid,
  subject: string,
  snippet: string,
  participants: people,
  recipients: people,
  folder: inboxFolder,
  unread_count: integer,
  is_starred: boolean,
  message_count: { ...integer, description: "Drafts are not counted." },
  has_attachments: boolean,
  last_message_at: time,
  draft_uuid: nullable(uuid),
  send_problem: {
    type: ["string", "null"],
    enum: ["failed", "unknown", "bounced", "refused", null],
    description:
      "What is wrong with the newest sent message. `refused`: it was sent, but the mail server turned down some of its recipients.",
  },
};
const draftFields = {
  mailbox: uuid,
  from: { ...string, description: "The mailbox's address or one of its aliases." },
  to: people,
  cc: people,
  bcc: people,
  subject: string,
  html: string,
};

export const schemas = {
  Error: {
    ...object({ message: string, code: errorCode }),
    description:
      "Every failure under `/api/` and `/webhooks/`: `message` as upstream words it, and a stable `code` to branch on. The codes an answer can carry are listed on its response.",
  },
  UserRoleSummary: object({ id: integer, name: string, permissions: array(string) }),
  ListRoleSummary: object({ id: integer, name: string, lists: nullable(array(roleList)) }),
  User: object(
    {
      id: integer,
      created_at: time,
      updated_at: time,
      username: string,
      password: {
        ...nullable(string),
        description: "Null, except the API token in the answer that creates an API user.",
      },
      password_login: boolean,
      email: nullable(string),
      name: string,
      type: choice("user", "api"),
      status: choice("enabled", "disabled"),
      avatar: nullable(string),
      twofa_type: choice("none", "totp"),
      loggedin_at: nullable(time),
      list_role_id: integer,
      user_role: ref("UserRoleSummary"),
      list_role: nullable(ref("ListRoleSummary")),
    },
    ["list_role_id"],
  ),
  UserInput: input(
    {
      username: string,
      email: string,
      name: string,
      password: string,
      password_login: boolean,
      type: choice("user", "api"),
      status: choice("enabled", "disabled"),
      user_role_id: integer,
      list_role_id: nullable(integer),
      current_password: {
        ...string,
        description:
          "The caller's current password. Required when the instance admin's copy changes its own password or email (D201); ignored otherwise.",
      },
    },
    ["username", "type", "status", "user_role_id"],
  ),
  ProfileInput: input({
    name: string,
    email: string,
    password: string,
    current_password: {
      ...string,
      description:
        "The caller's current password. Required when the instance admin's copy changes its own password or email (D201); ignored otherwise.",
    },
  }),
  TotpSecret: object({ secret: string, qr: { ...string, description: "Base64 PNG." } }),
  UserRole: object({
    id: integer,
    created_at: time,
    updated_at: time,
    type: choice("user"),
    name: string,
    permissions: array(string),
    lists: { type: "null" },
  }),
  UserRoleInput: input({ name: string, permissions: array(string) }, ["name", "permissions"]),
  ListRole: object({
    id: integer,
    created_at: time,
    updated_at: time,
    name: string,
    lists: nullable(array(roleList)),
  }),
  ListRoleInput: input(
    {
      name: string,
      lists: array(
        input({ id: integer, permissions: array(listPermission) }, ["id", "permissions"]),
      ),
    },
    ["name"],
  ),
  List: object({
    ...listFields,
    tags: array(string),
    description: string,
    subscriber_count: integer,
    subscriber_statuses: nullable(map(integer)),
    subscription_created_at: nullable(time),
    subscription_updated_at: nullable(time),
  }),
  ListInput: input(
    {
      name: string,
      type: listType,
      optin: listOptin,
      status: listStatus,
      tags: array(string),
      description: nullable(string),
    },
    ["name"],
  ),
  SubscriberList: object(
    {
      subscription_status: subscriptionStatus,
      subscription_created_at: time,
      subscription_updated_at: time,
      subscription_meta: free,
      ...listFields,
      name: { ...string, description: "`*Unknown` on a restricted membership." },
      tags: { ...nullable(array(string)), description: "Null for a list made without tags." },
      description: { ...string, description: "Absent on a restricted membership." },
      restricted: {
        type: "boolean",
        const: true,
        description: "Only on a membership of a list outside the caller's list role.",
      },
    },
    ["description", "restricted"],
  ),
  Subscriber: object({
    id: integer,
    created_at: time,
    updated_at: time,
    uuid,
    email: string,
    name: string,
    attribs: free,
    status: subscriberStatus,
    external_id: nullable(string),
    lists: array(ref("SubscriberList")),
  }),
  SubscriberInput: input(
    {
      email: string,
      name: string,
      status: subscriberStatus,
      attribs: nullable(free),
      external_id: nullable(string),
      lists: array(integer),
      preconfirm_subscriptions: boolean,
    },
    ["email"],
  ),
  SubscriberPatch: input({
    email: string,
    name: string,
    status: subscriberStatus,
    attribs: nullable(free),
    external_id: nullable(string),
    lists: array(integer),
    preconfirm_subscriptions: boolean,
  }),
  SubscriberCampaignView: object({
    id: nullable(integer),
    uuid: nullable(uuid),
    name: nullable(string),
    subject: nullable(string),
    view_count: integer,
    last_viewed_at: time,
  }),
  SubscriberLinkClick: object({
    link_id: integer,
    url: string,
    campaign_id: nullable(integer),
    campaign_uuid: nullable(uuid),
    campaign_name: nullable(string),
    campaign_subject: nullable(string),
    click_count: integer,
    last_clicked_at: time,
  }),
  SubscriberActivity: object({
    campaign_views: {
      ...array(ref("SubscriberCampaignView")),
      description: "The campaign fields are null on the row of views of sends.",
    },
    link_clicks: {
      ...array(ref("SubscriberLinkClick")),
      description: "The campaign fields are null on the rows of clicks of sends.",
    },
  }),
  SubscriberExport: {
    ...input({
      profile: array(
        object({
          id: integer,
          uuid,
          email: string,
          name: string,
          attribs: free,
          status: subscriberStatus,
          created_at: time,
          updated_at: time,
        }),
      ),
      subscriptions: array(
        object({
          subscription_status: subscriptionStatus,
          name: { ...string, description: "`Private list` for a private list." },
          type: listType,
          created_at: time,
        }),
      ),
      campaign_views: array(object({ campaign: string, views: integer })),
      link_clicks: array(object({ url: string, clicks: integer })),
      sends: array(
        object({
          uuid,
          source: choice("tx", "sequence"),
          kind: sendKind,
          status: sendStatus,
          skip_reason: nullable(string),
          to_email: string,
          created_at: time,
          sent_at: nullable(time),
        }),
      ),
      events: array(object({ name: string, data: free, occurred_at: time })),
      bounces: array(
        object({
          type: bounceType,
          source: string,
          meta: free,
          created_at: time,
          campaign: nullable(string),
        }),
      ),
    }),
    description:
      "Only the sections `privacy.exportable` allows: `sends` and `bounces` go with `campaign_views`, `events` with `link_clicks`.",
  },
  SubscriberIds: input({ ids: array(integer) }, ["ids"]),
  MembershipInput: input(
    {
      ids: array(integer),
      action: choice("add", "remove", "unsubscribe"),
      target_list_ids: array(integer),
      status: subscriptionStatus,
    },
    ["action", "target_list_ids"],
  ),
  SingleMembershipInput: input(
    {
      action: choice("add", "remove", "unsubscribe"),
      target_list_ids: array(integer),
      status: subscriptionStatus,
    },
    ["action", "target_list_ids"],
  ),
  SubscriberQueryInput: input({
    search: string,
    query: { ...string, description: "A SQLite expression over `subscribers`." },
    list_ids: array(integer),
    target_list_ids: array(integer),
    action: choice("add", "remove", "unsubscribe"),
    status: subscriptionStatus,
    subscription_status: subscriptionStatus,
    subscriber_status: subscriberStatus,
    all: boolean,
  }),
  Template: object(
    {
      id: integer,
      created_at: time,
      updated_at: time,
      name: string,
      subject: string,
      type: choice("campaign", "campaign_visual", "tx"),
      body: { ...string, description: "Absent with `no_body=true`." },
      body_source: nullable(string),
      is_default: boolean,
    },
    ["body"],
  ),
  TemplateInput: input(
    {
      name: string,
      type: choice("campaign", "tx"),
      subject: string,
      body: {
        ...string,
        description:
          "Liquid. A save renders it once against the preview sample and answers 400 for a failure its own text causes, such as a literal URL `track_link` does not accept (not HTTP(S)); a value from data fails only the send.",
      },
      body_source: nullable(string),
    },
    ["name"],
  ),
  TxInput: input({
    subscriber_mode: choice("default", "fallback", "external"),
    subscriber_email: string,
    subscriber_emails: array(string),
    subscriber_id: integer,
    subscriber_ids: array(integer),
    subscriber_external_id: string,
    template_id: integer,
    data: nullable(free),
    from_email: string,
    headers: array(map(string)),
    content_type: contentType,
    messenger: string,
    subject: string,
    altbody: string,
    kind: sendKind,
    list_id: integer,
    idempotency_key: string,
    async: boolean,
  }),
  SendAccepted: object({
    id: integer,
    uuid,
    status: sendStatus,
    smtp_message_id: string,
  }),
  TxResult: object({ sends: array(ref("SendAccepted")) }),
  Send: object({
    id: integer,
    uuid,
    source: choice("tx", "sequence"),
    kind: sendKind,
    subscriber_id: nullable(integer),
    to_email: string,
    template_id: nullable(integer),
    enrollment_id: nullable(integer),
    step_id: nullable(integer),
    list_id: nullable(integer),
    template_name: {
      ...nullable(string),
      description:
        "The name of the send's template (B127), so a transactional send names what it sent. Null when it has no template, or the template was deleted.",
    },
    subject: {
      ...nullable(string),
      description:
        "The message's subject (B127), read from the prepared message the journal keeps. Null once that payload is dropped: thirty days after the send (D70), or when its address is anonymized (D135).",
    },
    subject_missing: {
      anyOf: [choice("skipped", "wiped", "retention"), { type: "null" }],
      description:
        "Why `subject` is null (B127, D135): `skipped` when the send was refused before any message was prepared, `wiped` when its address was anonymized, `retention` when its message was dropped after thirty days. Null when there is a subject.",
    },
    sequence_id: {
      ...nullable(integer),
      description:
        "The sequence of a sequence send's step (B127). Null for a transactional send, or when the step was deleted.",
    },
    sequence_name: nullable(string),
    step_position: {
      ...nullable(integer),
      description:
        "The step's position now in its sequence, counted from zero as the timeline's position is (B127). Null as sequence_id.",
    },
    status: sendStatus,
    skip_reason: {
      ...nullable(string),
      description:
        "Why a skipped send was not sent, such as subscriber_blocklisted, or address_rejected:<reason> when address validation refused its address (B186, D206; the reasons of AddressVerdict). A sent row may carry copies_blocklisted:<n>, the Cc/Bcc mailboxes removed.",
    },
    smtp_message_id: string,
    error: nullable(string),
    attempts: integer,
    retry_of: nullable(integer),
    next_attempt_at: nullable(time),
    created_at: time,
    sent_at: nullable(time),
  }),
  SendsByTemplate: object({
    template_id: nullable(integer),
    template_name: nullable(string),
    ...counts,
  }),
  SendsByStep: object({
    step_id: integer,
    position: integer,
    sequence_id: integer,
    sequence_name: string,
    ...counts,
  }),
  EventInput: input(
    {
      subscriber: input({
        external_id: string,
        email: string,
        name: string,
        attribs: free,
        grant_lists: {
          ...nullable(array({ type: "integer", minimum: 1 })),
          minItems: 1,
          maxItems: 20,
          uniqueItems: true,
          description:
            "Single opt-in lists the event grants consent on (D99). Each gets a confirmed membership unless it has one; a blocklisted subscriber gets none, and a suppressed one (B124, D125) gets none either. Needs subscribers:manage and manage scope on every list; for an existing subscriber, also on a list it already has a membership on. Absent or null grants nothing.",
        },
      }),
      name: string,
      data: free,
      occurred_at: time,
      idempotency_key: string,
    },
    ["subscriber", "name"],
  ),
  EventResult: object({
    event_id: integer,
    subscriber_id: integer,
    enrollments: ref("EventEnrollments"),
    grants: ref("EventGrants"),
  }),
  EventEnrollments: object({
    started: array(object({ id: integer, sequence_id: integer })),
    ended: array(object({ id: integer, sequence_id: integer, exit_reason: string })),
    skipped: {
      ...array(ref("SequenceSkip")),
      description:
        "One entry per sequence the event would have started or replaced but cannot (B116, D131), in sequence ID order; empty when none. Nothing is enrolled for it.",
    },
  }),
  SequenceSkip: object(
    {
      sequence_id: integer,
      reason: {
        type: "string",
        enum: ["subscriber_blocklisted", "suppressed"],
        description:
          "subscriber_blocklisted: the subscriber is blocklisted, so no sequence starts. suppressed: the person wiped their data and has not confirmed again (D125), so no marketing sequence starts; a transactional one still does.",
      },
      sequence_name: {
        ...nullable(string),
        description:
          "On a subscriber's event list only (B127): the sequence's name, null once the sequence is deleted.",
      },
    },
    ["sequence_name"],
  ),
  EventSequenceLink: object({
    enrollment_id: integer,
    sequence_id: integer,
    sequence_name: nullable(string),
  }),
  EventGrants: {
    ...array(
      object({
        list_id: integer,
        result: {
          type: "string",
          enum: ["added", "member", "unsubscribed", "blocklisted", "suppressed"],
          description:
            "added: a new confirmed membership. member: already unconfirmed or confirmed, unchanged. unsubscribed: unsubscribed, unchanged. blocklisted: the subscriber is blocklisted, nothing changed. suppressed: the subscriber wiped their data and has not confirmed again (B124, D125), nothing changed.",
        },
      }),
    ),
    description:
      "One entry per granted list in request order; empty when no grant was asked. A repeated idempotency_key replays the first request's grants.",
  },
  BatchEventResult: {
    oneOf: [
      object({
        status: { type: "integer", const: 200 },
        event_id: integer,
        subscriber_id: integer,
        enrollments: ref("EventEnrollments"),
        grants: ref("EventGrants"),
      }),
      object(
        {
          status: integer,
          message: string,
          code: errorCode,
          conflict: object({ external_id: nullable(string) }),
        },
        ["conflict"],
      ),
    ],
  },
  SubscriberEvent: object({
    id: integer,
    name: string,
    data: free,
    occurred_at: time,
    created_at: time,
    skipped: {
      ...array(ref("SequenceSkip")),
      description:
        "The sequence starts this event was refused, with the reason for each (B116, D131), in sequence ID order; empty when none. An event recorded before schema 25 shows none, since its refusals were not kept.",
    },
    started: {
      ...array(ref("EventSequenceLink")),
      description:
        "The enrollments this event started, in ID order (B127); empty when none. Read from the enrollments, so an event recorded before this release shows them too.",
    },
    exited: {
      ...array(ref("EventSequenceLink")),
      description:
        "The enrollments this event exited, by the `exit_on` it names, in ID order (B127); empty when none.",
    },
  }),
  CampaignSkippedDelivery: object({
    subscriber_id: integer,
    status: { type: "string", const: "skipped" },
    reason: {
      ...nullable(string),
      description:
        "unsubscribed: an audience membership was unsubscribed between the batch's claim and its push. subscriber_blocklisted: the subscriber was blocklisted then. subscriber_unavailable: the subscriber's UUID or address changed after the claim, or it no longer exists. membership_changed: the subscriber no longer qualifies for another reason, such as a confirmation during an opt-in campaign or a deleted membership (B127). address_rejected:<reason>: address validation refused the address (B186, D206; the reasons of AddressVerdict). Null for a delivery skipped before schema 25, when the reason was not kept.",
    },
    at: time,
  }),
  Condition: {
    ...free,
    description:
      "Exactly one of `all`, `any`, `not`, `event`, `attr`, `list` or `sql`; on an external sequence (D172) `recipient` instead of `sql`. See docs/design/05-sequences.md.",
  },
  Aggregate: object(
    {
      event: string,
      since: { ...string, description: "trigger, enrollment, last_step or an ISO 8601 duration." },
      where: free,
      fn: { ...choice("count", "sum", "distinct"), description: "Defaults to count." },
      field: { ...string, description: "A data.* path, for sum and distinct." },
    },
    ["since", "where", "fn", "field"],
  ),
  Aggregates: {
    type: "object",
    additionalProperties: ref("Aggregate"),
    minProperties: 1,
    maxProperties: 10,
    propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]{0,63}$" },
    description:
      "1 to 10 named aggregates, each named by an identifier of letters, digits and underscores. Each reads at most 10,000 events of its name in its window, whatever `where` keeps; a step whose aggregate has more, or a sum outside the exact integer range, is recorded as skipped with skip_reason `aggregate_limit`. See docs/design/05-sequences.md#aggregates.",
  },
  SequenceStep: object({
    id: integer,
    uuid,
    position: integer,
    ...step,
    template_id: {
      ...nullable(integer),
      description: "Null once the template is deleted.",
    },
    created_at: time,
    updated_at: time,
  }),
  StepInput: input(
    {
      id: {
        ...nullable(integer),
        description:
          "An active step of this sequence, which is then updated. A step without one is new, and an active step left out is deleted.",
      },
      ...step,
      template_id: integer,
    },
    ["wait", "kind", "template_id"],
  ),
  SequenceSummary: object({
    id: integer,
    uuid,
    ...sequenceFields(),
    created_at: time,
    updated_at: time,
    active_enrollments: integer,
  }),
  Sequence: object({
    id: integer,
    uuid,
    ...sequenceFields(),
    created_at: time,
    updated_at: time,
    active_enrollments: integer,
    steps: array(ref("SequenceStep")),
  }),
  SequenceInput: input(
    {
      ...sequenceFields(),
      steps: array(ref("StepInput")),
    },
    ["name", "trigger"],
  ),
  SequenceCounts: object({
    enrollments: array(object({ sequence_id: integer, status: enrollmentStatus, count: integer })),
    steps: array(
      object({
        sequence_id: integer,
        step_id: integer,
        position: integer,
        sent: integer,
        skipped: integer,
        opened: integer,
        clicked: integer,
      }),
    ),
  }),
  Enrollment: object(
    {
      id: integer,
      sequence_id: integer,
      subscriber_id: integer,
      trigger_event_id: nullable(integer),
      step_id: nullable(integer),
      due_at: nullable(time),
      status: enrollmentStatus,
      exit_reason: nullable(string),
      exit_condition: {
        ...nullable(string),
        description:
          "The step condition's JSON text that a condition exit ended the enrollment with.",
      },
      created_at: time,
      updated_at: time,
      finished_at: nullable(time),
      test: boolean,
      trigger_external_id: {
        ...nullable(string),
        description:
          "Only for an external sequence (D172): the source record the enrollment started from.",
      },
      trigger_occurred_at: {
        ...nullable(time),
        description:
          "Only for an external sequence (D172): that record's occurredAt, which `since: trigger`, waits from the trigger and reschedules read.",
      },
      error_since: {
        ...nullable(time),
        description:
          "Only for an external sequence (D172): when the current step's source reads began failing transiently; after 72 hours the enrollment exits with `source_error`.",
      },
      sequence_name: string,
      subscriber_email: {
        ...string,
        description: "Only when the caller may read that subscriber.",
      },
      held_until: {
        ...nullable(time),
        description:
          "Only in a subscriber's enrollment list (B127): when the frequency cap holds this enrollment's wait, the time it frees the step; null when nothing holds it.",
      },
    },
    ["subscriber_email", "held_until", "trigger_external_id", "trigger_occurred_at", "error_since"],
  ),
  StepSample: object(
    {
      subscriber: object(
        {
          name: string,
          email: string,
          external_id: string,
          attribs: { ...free, description: "Replaces the subscriber's attribs as a whole." },
        },
        ["name", "email", "external_id", "attribs"],
      ),
      trigger: object(
        {
          name: string,
          data: { ...free, description: "Replaces the trigger's data as a whole." },
          occurred_at: string,
        },
        ["name", "data", "occurred_at"],
      ),
      aggregates: {
        ...map(number),
        description: "Values for named aggregates of the step; a name the step lacks is refused.",
      },
    },
    ["subscriber", "trigger", "aggregates"],
  ),
  StepPreviewInput: input({
    subscriber_id: {
      ...integer,
      description: "A subscriber the caller can read; absent means the dummy subscriber.",
    },
    trigger_event_id: {
      ...integer,
      description: "One of that subscriber's events under the sequence's trigger name.",
    },
    trigger_external_id: externalTrigger,
    sample: ref("StepSample"),
  }),
  StepTestInput: input(
    {
      subscriber_id: integer,
      trigger_event_id: integer,
      trigger_external_id: externalTrigger,
      sample: ref("StepSample"),
      emails: { ...array(string), minItems: 1, maxItems: 5 },
    },
    ["emails"],
  ),
  StepPreview: object({ subject: string, body: string, context: free }),
  EnrollmentInput: input(
    {
      sequence_id: integer,
      subscriber_id: integer,
      test: boolean,
      force: {
        ...boolean,
        description:
          "Enroll whatever `reentry` says, replacing a running enrollment. Not with `test`.",
      },
      trigger_event_id: {
        ...integer,
        description:
          "An event of this subscriber named as the sequence's `trigger.event`, to start from (D101): its time is the trigger for conditions and aggregates, and its data the template's `trigger`. The first wait still counts from the enrollment, not from the event. Else 400.",
      },
      trigger_external_id: externalTrigger,
    },
    ["sequence_id", "subscriber_id"],
  ),
  TimelineEntry: {
    oneOf: [
      // Closed objects (the validator reads every object closed): the external entry has external_id.
      object({ type: { const: "trigger" }, at: time, name: string, data: free }),
      // B150c (D172): an external enrollment's trigger is a source record, read with the timeline.
      object({
        type: { const: "trigger" },
        at: nullable(time),
        name: nullable(string),
        data: { ...free, description: "The record's data; null when it was not read." },
        external_id: string,
        unavailable: {
          anyOf: [choice("missing", "source_error"), { type: "null" }],
          description:
            "missing: the source no longer has the record; source_error: the read failed. Null when the record was read.",
        },
      }),
      object({ type: { const: "enrolled" }, at: time }),
      object({
        type: { const: "step" },
        at: time,
        step_id: integer,
        removed: boolean,
        kind: sendKind,
        decision: sendStatus,
        reason: nullable(string),
        send_id: integer,
      }),
      object({
        type: { const: "waiting" },
        at: nullable(time),
        step_id: nullable(integer),
        position: nullable(integer),
        kind: nullable(stepKind),
        held: { anyOf: [choice("frequency_cap"), { type: "null" }] },
        held_until: nullable(time),
      }),
      object({
        type: { const: "ended" },
        at: nullable(time),
        status: enrollmentStatus,
        reason: nullable(string),
        condition: nullable(string),
      }),
    ],
  },
  Timeline: object({ enrollment: ref("Enrollment"), entries: array(ref("TimelineEntry")) }),
  Campaign: object({
    id: integer,
    created_at: time,
    updated_at: time,
    views: integer,
    clicks: integer,
    bounces: integer,
    lists: array(object({ id: integer, name: string })),
    media: array(object({ id: integer, filename: string })),
    started_at: nullable(time),
    to_send: integer,
    sent: integer,
    uuid,
    type: nullable(choice("regular", "optin")),
    name: string,
    subject: string,
    from_email: string,
    body: { ...string, description: "Empty with `no_body=true`." },
    body_source: nullable(string),
    altbody: nullable(string),
    send_at: nullable(time),
    status: campaignStatus,
    content_type: contentType,
    tags: array(string),
    headers: array(map(string)),
    attribs: free,
    template_id: nullable(integer),
    messenger: string,
    archive: boolean,
    archive_slug: nullable(string),
    archive_template_id: nullable(integer),
    archive_meta: free,
  }),
  CampaignInput: input({
    type: choice("regular", "optin"),
    name: string,
    subject: string,
    from_email: string,
    body: string,
    body_source: nullable(string),
    altbody: nullable(string),
    content_type: contentType,
    send_at: nullable(time),
    headers: array(map(string)),
    attribs: nullable(free),
    tags: array(string),
    messenger: string,
    template_id: nullable(integer),
    archive: boolean,
    archive_slug: nullable(string),
    archive_template_id: nullable(integer),
    archive_meta: nullable(free),
    lists: array(integer),
    media: array(integer),
  }),
  CampaignTestInput: input(
    {
      name: string,
      subject: string,
      from_email: string,
      body: string,
      altbody: nullable(string),
      content_type: contentType,
      headers: array(map(string)),
      messenger: string,
      template_id: nullable(integer),
      lists: array(integer),
      media: array(integer),
      subscribers: array(string),
    },
    ["subscribers"],
  ),
  CampaignContentInput: input(
    { body: string, from: contentType, to: contentType, content_type: contentType },
    ["from", "to"],
  ),
  CampaignStatusInput: input({ status: campaignStatus }, ["status"]),
  CampaignArchiveInput: input({
    archive: boolean,
    archive_template_id: nullable(integer),
    archive_slug: nullable(string),
    archive_meta: nullable(free),
  }),
  CampaignArchive: object({
    archive: boolean,
    archive_template_id: nullable(integer),
    archive_meta: free,
    archive_slug: nullable(string),
  }),
  CampaignStats: object({
    id: integer,
    status: campaignStatus,
    to_send: integer,
    sent: integer,
    started_at: nullable(time),
    updated_at: time,
    rate: number,
    net_rate: number,
  }),
  SendingCapacity: object({
    available: { ...boolean, description: "False without SES API credentials or a read." },
    reason: { type: ["string", "null"], enum: ["not_configured", "not_read", null] },
    error: {
      ...nullable(string),
      description: "Set while SES reads fail; the instance admin's check shows AWS's text.",
    },
    rate: object({ setting: number, ses: nullable(number), effective: number }),
    account: nullable(
      object({
        max_send_rate: number,
        max_24_hour_send: { ...number, description: "-1: no limit." },
        sent_last_24_hours: number,
        production_access_enabled: boolean,
        sending_enabled: boolean,
        read_at: time,
        age_seconds: integer,
      }),
    ),
    forecast: nullable(
      object({
        start: time,
        window_start: time,
        window_end: { ...time, description: "F: the start plus the candidate at the rate." },
        still_counted: integer,
        outside: integer,
        baseline: integer,
        planned: { ...integer, description: "Scheduled, running and the candidate." },
        candidate: integer,
        demand: integer,
        quota: nullable(number),
        headroom: nullable(number),
        fits: boolean,
      }),
    ),
  }),
  ...deliverabilitySchemas(),
  CampaignCount: object({ campaign_id: integer, count: integer, timestamp: time }),
  ListCount: object({ list_id: integer, campaign_id: integer, count: integer, timestamp: time }),
  LinkCount: object({ url: string, count: integer }),
  DashboardCounts: object({
    subscribers: object({
      total: { ...nullable(integer), description: "Null with no subscribers." },
      blocklisted: nullable(integer),
      orphans: integer,
    }),
    lists: object({
      total: integer,
      private: integer,
      public: integer,
      optin_single: integer,
      optin_double: integer,
    }),
    campaigns: object({
      total: integer,
      by_status: { ...nullable(map(integer)), description: "Null with no campaigns." },
    }),
    messages: { ...nullable(integer), description: "Null with no campaigns." },
  }),
  DashboardCharts: object({
    link_clicks: array(object({ count: integer, date: { type: "string", format: "date" } })),
    campaign_views: array(object({ count: integer, date: { type: "string", format: "date" } })),
  }),
  Media: object({
    id: integer,
    uuid,
    filename: string,
    content_type: string,
    created_at: time,
    thumb_url: nullable(string),
    provider: string,
    meta: free,
    url: string,
  }),
  ImportStatus: object({
    name: string,
    total: integer,
    imported: integer,
    status: choice("none", "importing", "stopping", "finished", "failed"),
  }),
  Bounce: object({
    id: integer,
    type: bounceType,
    source: string,
    meta: free,
    created_at: time,
    email: string,
    subscriber_uuid: nullable(string),
    subscriber_id: nullable(integer),
    subscriber_status: nullable(subscriberStatus),
    campaign: nullable(ref("BounceCampaign")),
  }),
  BounceCampaign: object({ id: integer, name: string }),
  InboxAddress: person,
  InboxMailbox: object({
    uuid,
    address: string,
    display_name: string,
    signature_html: string,
    is_default: boolean,
    catch_all_domain: {
      ...nullable(string),
      description: "The mailbox takes mail to every other address at this domain.",
    },
    aliases: array(inboxAlias),
    unread_count: integer,
    thread_count: integer,
  }),
  InboxMailboxInput: input({
    address: string,
    display_name: string,
    signature_html: string,
    is_default: boolean,
    catch_all_domain: nullable(string),
    aliases: array(inboxAlias),
  }),
  InboxThreadPage: object({
    threads: array(object(threadSummary)),
    next: { ...nullable(string), description: "The cursor for `before`; null on the last page." },
  }),
  InboxThread: object({ ...threadSummary, messages: array(ref("InboxMessage")) }),
  InboxReportSpamFromSender: input(
    {
      kind: choice("address", "domain"),
      value: string,
      mailbox: uuid,
      preview: boolean,
    },
    ["kind", "value"],
  ),
  InboxRetroSweepInput: input({
    rules: {
      ...array(string),
      maxItems: 20,
      description:
        "Antispam rule ids to judge stored mail against. Absent selects every rule evaluable on stored mail; volume-* and bulk-archive are answered as skipped, never evaluated.",
    },
  }),
  InboxRetroSweepApplyInput: input(
    {
      threads: {
        ...array(uuid),
        maxItems: 10_000,
        description:
          "Conversations to re-judge and move if they still match. Moved in batches of 200.",
      },
      rules: {
        ...array(string),
        maxItems: 20,
        description:
          "Antispam rule ids to judge stored mail against. Absent selects every rule evaluable on stored mail; volume-* and bulk-archive are ignored, never evaluated.",
      },
    },
    ["threads"],
  ),
  InboxRetroSweepHit: object({
    thread_uuid: uuid,
    message_uuids: array(uuid),
    sender: ref("InboxAddress"),
    subject: string,
    message_at: time,
    rule_ids: array(string),
  }),
  InboxRetroSweepSkippedRule: object({
    rule: string,
    reason: string,
  }),
  InboxRetroSweepPreview: object({
    hits: array(ref("InboxRetroSweepHit")),
    skipped_rules: array(ref("InboxRetroSweepSkippedRule")),
  }),
  InboxRetroSweepResult: object({
    moved: integer,
    skipped: integer,
    skipped_mixed: integer,
  }),
  InboxSenderTrust: object({
    address: string,
    tier: choice("trusted", "seen", "unknown"),
    manual: boolean,
    derived: boolean,
  }),
  InboxSpamSample: object({
    id: integer,
    address: string,
    domain: string,
    subject: string,
    body_hash: string,
    hits: integer,
    last_hit_at: { ...nullable(string) },
    created_at: string,
  }),
  InboxSenderTrustInput: input(
    {
      mailbox: uuid,
      address: string,
      trusted: boolean,
      name: string,
    },
    ["mailbox", "address", "trusted"],
  ),
  InboxThreadsPatch: input(
    {
      uuids: { ...array(string), minItems: 1, maxItems: 200 },
      read: { ...boolean, description: "false marks the newest received message unread." },
      seen: {
        ...array(
          input({ uuid: string, status: messageStatus, refused: integer }, [
            "uuid",
            "status",
            "refused",
          ]),
        ),
        description:
          "Only with `read: true`: the messages a page showed, each with its status and the number of refused recipients. Only these are marked read, and only those that are still so.",
      },
      starred: boolean,
      folder: inboxFolder,
    },
    ["uuids"],
  ),
  InboxMessage: object({
    uuid,
    thread_uuid: uuid,
    mailbox_uuid: uuid,
    direction: choice("inbound", "outbound"),
    status: {
      ...messageStatus,
      description: "unknown: the server may have accepted it. It is never sent again by itself.",
    },
    status_detail: string,
    refused: {
      ...array(object({ address: string, reason: string })),
      description:
        "Recipients the mail server refused one by one, each with its reply, whatever the message's status: also when it refused all of them or its final reply never came.",
    },
    is_read: boolean,
    from: ref("InboxAddress"),
    to: people,
    cc: people,
    bcc: people,
    reply_to: people,
    delivered_to: string,
    subject: string,
    snippet: string,
    message_at: time,
    has_remote_images: boolean,
    sender: ref("InboxSenderReport"),
    has_virus: boolean,
    has_dangerous_attachment: boolean,
    filter_hits: array(ref("InboxFilterHit")),
    attachments: array(ref("InboxAttachment")),
    resend_draft_uuid: nullable(uuid),
    sent_revision: {
      ...nullable(integer),
      description:
        "The revision of the draft that was submitted, whatever became of the message. Null for a draft and for received mail.",
    },
  }),
  InboxSenderReport: object({
    level: {
      ...choice("forged", "suspicious", "unverified", "unconfirmed", "verified", "unchecked"),
      description:
        "forged: DMARC failed, and the domain asks to refuse such mail or the server may not send for it. suspicious: the name shows a brand or an address the sender does not belong to. unverified: a check failed or none counts. unconfirmed: nothing failed, but without a DMARC result the address is not proven. verified: DMARC passed and the From field is exactly one address. unchecked: no checks, as for imported mail.",
    },
    domain: string,
    spf: choice("pass", "fail", "none"),
    dkim: choice("pass", "fail", "none"),
    dmarc: choice("pass", "fail", "none"),
    claims: nullable(string),
    unclear_sender: boolean,
    reply_to: nullable(string),
  }),
  InboxMessageLinks: object({
    hosts: array(object({ host: string, count: integer })),
    disguised: array(object({ shown: string, host: string })),
  }),
  InboxAttachment: object({ uuid, filename: string, content_type: string, size: integer }),
  InboxFilterHit: object({
    rule: string,
    mode: choice("shadow", "enforce"),
    action: choice("spam", "archive-no-push"),
    reason: string,
    at: time,
  }),
  InboxDraftInput: input(
    {
      ...draftFields,
      uuid: nullable(uuid),
      reply_to_message: nullable(uuid),
      forward_message: nullable(uuid),
    },
    Object.keys(draftFields),
  ),
  InboxDraftUpdate: {
    ...input({ ...draftFields, revision: integer }, [...Object.keys(draftFields), "revision"]),
    additionalProperties: true,
  },
  InboxDraftSend: object({
    revision: integer,
    attachments: { ...array(uuid), description: "The uuids of its attachments, in any order." },
  }),
  InboxDraft: object({
    ...draftFields,
    uuid,
    thread_uuid: uuid,
    revision: integer,
    reply_to_message: nullable(uuid),
    forward_message: nullable(uuid),
    attachments: array(ref("InboxAttachment")),
    updated_at: time,
  }),
  AddressVerdict: {
    ...object({
      email: { ...string, description: "The input as given." },
      address: {
        ...nullable(string),
        description: "The normalized address; null when it is not one.",
      },
      valid: boolean,
      reasons: array({
        ...choice(
          "invalid_syntax",
          "blocked",
          "project_domain_policy",
          "disposable",
          "no_mail_server",
          "hard_bounced",
          "complained",
          "subscriber_blocklisted",
        ),
        description:
          "invalid_syntax: not an e-mail address. blocked: an address rule blocks it. project_domain_policy: this project's privacy.domain_blocklist or domain_allowlist refuses its domain. disposable: its domain is on a disposable-domain list. no_mail_server: its domain does not exist or has no MX, A or AAAA record. hard_bounced, complained: a hard bounce or a complaint is recorded for it in any project of the instance. subscriber_blocklisted: this project's subscriber with the address is blocklisted.",
      }),
      rule: {
        ...nullable(ref("AddressRule")),
        description: "The address rule that matched, if any.",
      },
      known_provider: {
        ...boolean,
        description:
          "Its domain, or a domain it is a subdomain of, is in validation.known_providers: no disposable or DNS check.",
      },
      checks: object({
        syntax: checkState,
        rule: checkState,
        project_domain_policy: checkState,
        disposable: checkState,
        history: checkState,
        dns: checkState,
      }),
    }),
    description:
      "One address's verdict (B186, D206). Checks run in order: syntax, address rules, the project's domain lists, known providers, disposable lists, hard bounces and complaints in any project, and DNS (MX, else A or AAAA). With validation.enabled off only syntax, the rules and the project's lists apply. An allowed address skips every later check; an allowed domain or a known provider skips the disposable and DNS checks. DNS runs only when nothing else failed.",
  },
  AddressRule: object({
    id: integer,
    kind: { ...choice("address", "domain"), description: "A domain rule covers its subdomains." },
    value: string,
    action: choice("block", "allow"),
    note: string,
    created_at: time,
  }),
  AddressRuleInput: input(
    {
      value: {
        ...string,
        description:
          "An e-mail address, or a domain (a leading @ or *. is dropped). A rule for the same address or domain is replaced.",
      },
      action: { ...choice("block", "allow"), description: "Default block." },
      note: { ...string, maxLength: 1000 },
    },
    ["value"],
  ),
  BounceInput: input(
    {
      subscriber_uuid: string,
      email: string,
      campaign_uuid: string,
      send_uuid: string,
      type: bounceType,
      source: string,
      meta: free,
      created_at: time,
    },
    ["type", "source"],
  ),
  Webhook: object(
    {
      id: integer,
      url: string,
      events: array(webhookEvent),
      enabled: boolean,
      created_at: time,
      updated_at: time,
      previous_secret_until: {
        ...nullable(time),
        description:
          "When a rotated-out secret stops signing; null when none is in its overlap window (D130).",
      },
      secret: {
        ...string,
        description: "Only in the answer that creates the webhook or rotates its secret.",
      },
    },
    ["secret"],
  ),
  WebhookRotation: input({
    overlap_hours: {
      ...integer,
      minimum: 0,
      maximum: 168,
      description: "Hours the old secret keeps signing; 0 drops it at once. Default 24.",
    },
  }),
  WebhookInput: input(
    {
      url: string,
      events: array(webhookEvent),
      enabled: boolean,
      secret: string,
    },
    ["url", "events"],
  ),
  WebhookUpdate: input({ url: string, events: array(webhookEvent), enabled: boolean }),
  WebhookDelivery: object({
    id: integer,
    uuid,
    webhook_id: integer,
    event: webhookEvent,
    status: choice("queued", "delivered", "failed"),
    attempts: integer,
    next_attempt_at: nullable(time),
    last_error: nullable(string),
    claimed_until: nullable(time),
    created_at: time,
    updated_at: time,
  }),
  PublicList: object({ uuid, name: string }),
  PublicCampaign: object({
    uuid,
    subject: string,
    content: string,
    created_at: time,
    send_at: nullable(time),
    url: string,
  }),
  PublicSubscriptionInput: input({ name: string, email: string, list_uuids: array(uuid) }, [
    "email",
    "list_uuids",
  ]),
  SmtpTestInput: {
    type: "object",
    additionalProperties: true,
    properties: { email: string },
    required: ["email"],
  },
  Settings: settings(),
  SettingsInput: settings(),
  SourceTestInput: {
    type: "object",
    additionalProperties: true,
    description:
      "Optional unsaved `source.*` keys tested over the saved ones. A password is used only when given, or kept for the saved URL and identity.",
  },
  SourceTestReport: object({
    ok: boolean,
    steps: array(
      object({
        step: choice("auth", "recipients", "events", "users"),
        ok: boolean,
        message: string,
        missing: array(string),
      }),
    ),
  }),
  SourceRetryQueue: object({
    stream: {
      type: ["string", "null"],
      enum: ["stopped", "idle", "connecting", "catching-up", "live", "waiting", null],
    },
    more: boolean,
    results: array(
      object({
        id: integer,
        kind: choice("event", "user"),
        record_id: string,
        stamp: { ...string, description: "The record's PocketBase date text." },
        status: choice("queued", "waiting", "terminal"),
        attempts: integer,
        first_failed_at: time,
        next_attempt_at: nullable(time),
        last_error: string,
      }),
    ),
  }),
} satisfies Record<string, Schema>;

/** B191 (D207): the SES message log's answers. Rates are fractions of messages sent (0.05 is 5%). */
function deliverabilitySchemas() {
  const count = { ...integer, minimum: 0 };
  const kind = choice("campaign", "tx", "sequence", "test");
  const status = choice(
    "sent",
    "delayed",
    "delivered",
    "failed",
    "rejected",
    "bounced",
    "complained",
  );
  const level = {
    ...choice("ok", "warning", "review", "pause"),
    description: "AWS reviews an account at `review` and may pause its sending at `pause`.",
  };
  const gauge = object({
    rate: number,
    count,
    warning: { ...number, description: "This instance's warning threshold." },
    review: number,
    pause: number,
    level,
  });
  const totals = {
    sent: count,
    delivered: count,
    opened: count,
    clicked: count,
    hard_bounced: count,
    soft_bounced: count,
    complained: count,
    rejected: count,
    delayed: count,
    failed: count,
  };
  const ingestion = object({
    last_event_at: nullable(time),
    stale: { ...boolean, description: "No SES event for `ses.events_stale_hours`." },
    stale_hours: integer,
  });
  return {
    SesTotals: object(totals),
    SesReputation: object({
      from: time,
      to: time,
      sent: count,
      low_volume: {
        ...boolean,
        description: "Under 100 messages: shown, but no warning is raised.",
      },
      bounce: { ...gauge, description: "Hard bounces only, as AWS counts them." },
      complaint: gauge,
    }),
    SesIngestion: ingestion,
    SesOverview: object({
      from: time,
      to: time,
      kind: { ...nullable(kind), enum: [...kind.enum, null] },
      unit: choice("day", "hour"),
      totals: ref("SesTotals"),
      rates: object({
        delivery: number,
        open: { ...number, description: "Of delivered messages." },
        click: { ...number, description: "Of delivered messages." },
        hard_bounce: number,
        soft_bounce: number,
        complaint: number,
      }),
      cost: object({ per_1000: number, estimated: { ...number, description: "Dollars." } }),
      reputation: ref("SesReputation"),
      series: array(
        object({
          bucket: { ...string, description: "UTC day (2026-12-01) or hour (2026-12-01T13)." },
          sent: count,
          delivered: count,
          opened: count,
          clicked: count,
          bounced: count,
          complained: count,
        }),
      ),
      ingestion: ref("SesIngestion"),
    }),
    SesReputationAnswer: object({
      project: ref("SesReputation"),
      account: { ...ref("SesReputation"), description: "Every project of the instance together." },
      ingestion: ref("SesIngestion"),
    }),
    SesDomains: object({
      from: time,
      to: time,
      by: choice("recipient", "sender"),
      results: array(
        object({
          domain: string,
          sent: count,
          delivered: count,
          opened: count,
          hard_bounced: count,
          soft_bounced: count,
          complained: count,
          delayed: count,
        }),
      ),
    }),
    SesMessage: object({
      id: integer,
      ses_id: { ...string, description: "SES's message ID." },
      message_id: { ...string, description: "The Message-ID header iglo.email set." },
      kind,
      send_uuid: nullable(string),
      campaign_uuid: nullable(string),
      recipient: string,
      sender_domain: string,
      subject: string,
      sent_at: time,
      status,
      bounce_type: { type: ["string", "null"], enum: ["hard", "soft", null] },
      delivered_at: nullable(time),
      opened_at: nullable(time),
      clicked_at: nullable(time),
      bounced_at: nullable(time),
      complained_at: nullable(time),
      rejected_at: nullable(time),
      delayed_at: nullable(time),
      failed_at: nullable(time),
      opens: count,
      clicks: count,
    }),
    SesMessageDetail: object({
      message: ref("SesMessage"),
      events: array(
        object({
          type: choice(
            "Send",
            "Delivery",
            "Bounce",
            "Complaint",
            "Reject",
            "DeliveryDelay",
            "RenderingFailure",
            "Open",
            "Click",
            "Subscription",
          ),
          occurred_at: time,
          received_at: time,
          detail: { ...free, description: "Codes and diagnostics, addresses replaced." },
        }),
      ),
    }),
    SesRecipient: object({
      email: string,
      totals: ref("SesTotals"),
      messages: array(ref("SesMessage")),
    }),
    SesProblems: object({
      from: time,
      to: time,
      results: array(
        object({
          recipient: string,
          sent: count,
          hard_bounced: count,
          soft_bounced: count,
          complained: count,
          last_problem_at: time,
        }),
      ),
    }),
  };
}

export function sharedSchemas() {
  const { InboxMailboxInput: _input, InboxSpamSample: _spamSample, ...common } = schemas;
  const badge = object({ id: string, slug: string });
  const summary = {
    ...threadSummary,
    draft_count: integer,
    projects: array(badge),
    has_owner_only: boolean,
  };
  const tokens = { revision: string, version: string };
  const message = {
    ...schemas.InboxMessage.properties,
    project: nullable(badge),
    is_starred: boolean,
    folder: inboxFolder,
    reply_to_message: nullable(uuid),
    forward_message: nullable(uuid),
  };
  return {
    ...common,
    InboxScope: object({
      scope: object({ kind: choice("project"), id: string }),
      revision: string,
      unread: integer,
      mailboxes: array(
        object({
          mailbox_uuid: uuid,
          thread_count: integer,
          unread_count: integer,
          draft_count: integer,
        }),
      ),
    }),
    InboxMailbox: object({ ...schemas.InboxMailbox.properties, draft_count: integer }),
    InboxUnread: object({ ...tokens, unread: integer, threads: array(object(summary)) }),
    InboxThreadPage: object({ ...tokens, threads: array(object(summary)), next: nullable(string) }),
    InboxThread: object({ ...tokens, ...summary, messages: array(ref("InboxMessage")) }),
    InboxMessage: object({ ...message, served_addresses: array(string) }),
    InboxSendResult: object(message),
    InboxThreadsPatch: input(
      { ...schemas.InboxThreadsPatch.properties, messages: { ...array(uuid), minItems: 1 } },
      ["uuids"],
    ),
  };
}
