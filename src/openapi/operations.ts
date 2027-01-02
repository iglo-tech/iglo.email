// Every documented route. Upstream's docs/swagger/collections.yaml is the starting point for the
// ported ones; `native` marks those listmonk does not have.
import { imapIncludes } from "@/inbox/imap-options";
import { array, free, nullable, object, page, ref } from "@/openapi/schemas";
import type { Schema } from "@/openapi/schemas";

export interface Parameter {
  name: string;
  schema?: Schema;
  required?: boolean;
  description?: string;
}
export interface Operation {
  route: string;
  id: string;
  tag: string;
  summary: string;
  description?: string;
  /** Upstream has no such endpoint. */
  native?: boolean;
  /** No credential is needed. */
  anonymous?: boolean;
  /** A browser session only: API credentials are refused. */
  session?: boolean;
  /**
   * Any one of these; the first is the one a refusal names. `list:get` and `list:manage` are
   * grants on the list in question, from the caller's list role.
   */
  permissions?: Array<string>;
  /** Needed on top of `permissions`: any one of each group. */
  alsoPermissions?: Array<Array<string>>;
  query?: Array<Parameter>;
  /** A JSON schema, or a named media type with its schema. */
  body?: Schema;
  bodyType?: string;
  /** The body may be left out altogether; the route then uses its defaults. */
  bodyOptional?: boolean;
  /** The `data` of a 200 envelope, unless `answer` replaces it. */
  data?: Schema;
  /** A whole 200 answer that has no envelope, by media type. */
  answer?: Record<string, Schema>;
  /** Success is a 204 without a body. */
  empty?: boolean;
  /** Path parameters that are not a plain string or numeric ID. */
  path?: Record<string, Schema>;
  /** Refusals worth naming, on top of 400 for a bad ID and 403 for a missing credential. */
  errors?: Array<number>;
}

const string = { type: "string" };
const integer = { type: "integer" };
const boolean = { type: "boolean" };
const yes = { type: "boolean", const: true };
const paging: Array<Parameter> = [
  { name: "page", schema: integer },
  { name: "per_page", schema: { oneOf: [integer, { const: "all" }] } },
];
const sorted: Array<Parameter> = [
  { name: "order_by", schema: string },
  { name: "order", schema: { enum: ["ASC", "DESC", "asc", "desc"] } },
];
const nativePaging: Array<Parameter> = [
  { name: "page", schema: { ...integer, minimum: 1, maximum: 1_000_000 } },
  { name: "per_page", schema: { ...integer, minimum: 1, maximum: 100 } },
];
const q = (...names: Array<string>): Array<Parameter> =>
  names.map((name) => ({ name, schema: string }));
const ids: Parameter = { name: "id", schema: array(integer) };
const tags: Parameter = { name: "tag", schema: array(string) };
const noBody: Parameter = { name: "no_body", schema: boolean };
const range: Array<Parameter> = [
  { name: "from", required: true, schema: string, description: "ISO date or date-time, as UTC." },
  { name: "to", required: true, schema: string, description: "ISO date or date-time, as UTC." },
];
const before: Array<Parameter> = [
  { name: "before_date", required: true, schema: { type: "string", format: "date-time" } },
];
const analytics: Array<Parameter> = [
  { name: "id", required: true, schema: array(integer) },
  ...range,
  { name: "interval", schema: { enum: ["hour", "day", "week", "month"] } },
  { name: "unique", schema: boolean },
];
/**
 * What the analytics reader refuses a read with: too large (422), busy (429), the client gone (499,
 * which nobody reads) and the server shutting down or still sending (503).
 */
const readRefusals = [422, 429, 499, 503];
const subscriberSelection: Array<Parameter> = [
  {
    name: "query",
    schema: string,
    description: "A SQLite expression; needs `subscribers:sql_query`.",
  },
  { name: "search", schema: string },
  { name: "list_id", schema: array(integer) },
  { name: "subscription_status", schema: string },
  { name: "status", schema: string },
];
const externalSelector: Parameter = {
  name: "external_id",
  required: true,
  schema: string,
  description: "Exactly one, for an ID a path cannot carry.",
};
const inboxUuids = { ...array({ type: "string" }), minItems: 1, maxItems: 200 };
const html = { "text/html": { type: "string" } };
const csv = { "text/csv": { type: "string" } };
/** A campaign renders as text when its content type is `plain`. */
const rendered = { ...html, "text/plain": { type: "string" } };
const form: Schema = { type: "object", additionalProperties: true };
const countResult = object({ count: integer });
const readSubscribers = ["subscribers:get", "subscribers:get_all"];
const readList = ["list:get", "lists:get_all"];
const manageList = ["list:manage", "lists:manage_all"];

const health: Array<Operation> = [
  {
    route: "GET /health",
    id: "getHealthCheck",
    tag: "Miscellaneous",
    summary: "Liveness.",
    anonymous: true,
    data: yes,
    description:
      "`X-Iglo-Email-Hold` names when a restore hold began. `X-Iglo-Email-Ses-Events` is `none`, or `fresh` or `stale` and the last SES event's time (B191).",
  },
  {
    route: "GET /api/health",
    id: "getAuthenticatedHealth",
    tag: "Miscellaneous",
    summary: "Liveness for a valid credential.",
    data: yes,
  },
  {
    route: "GET /api/openapi.json",
    id: "getOpenApiDocument",
    tag: "Miscellaneous",
    summary: "This document.",
    native: true,
    answer: { "application/json": free },
  },
  {
    route: "POST /api/logout",
    id: "logout",
    tag: "Users",
    summary: "End the session of the cookie, if any.",
    answer: {
      "application/json": object({ data: yes, redirect_url: nullable(string) }),
    },
  },
];

const users: Array<Operation> = [
  {
    route: "GET /api/profile",
    id: "getProfile",
    tag: "Users",
    summary: "The caller.",
    data: ref("User"),
  },
  {
    route: "PUT /api/profile",
    id: "updateProfile",
    tag: "Users",
    summary: "Update the caller.",
    body: ref("ProfileInput"),
    data: ref("User"),
  },
  {
    route: "GET /api/users",
    id: "getUsers",
    tag: "Users",
    summary: "All users.",
    permissions: ["users:get"],
    query: sorted,
    data: array(ref("User")),
  },
  {
    route: "POST /api/users",
    id: "createUser",
    tag: "Users",
    summary: "Create a user. An API user's token is in this answer only.",
    permissions: ["users:manage"],
    body: ref("UserInput"),
    data: ref("User"),
  },
  {
    route: "DELETE /api/users",
    id: "deleteUsers",
    tag: "Users",
    summary: "Delete users.",
    permissions: ["users:manage"],
    query: [{ ...ids, required: true }],
    data: yes,
  },
  {
    route: "GET /api/users/{id}",
    id: "getUserById",
    tag: "Users",
    summary: "One user.",
    permissions: ["users:get"],
    data: ref("User"),
    // listmonk's GetUser answers 404 for an absent user (core.GetUser, 6fcd95f), not 400.
    errors: [404],
  },
  {
    route: "PUT /api/users/{id}",
    id: "updateUserById",
    tag: "Users",
    summary: "Update a user.",
    permissions: ["users:manage"],
    body: ref("UserInput"),
    data: ref("User"),
  },
  {
    route: "DELETE /api/users/{id}",
    id: "deleteUserById",
    tag: "Users",
    summary: "Delete a user.",
    permissions: ["users:manage"],
    data: yes,
  },
  {
    route: "GET /api/users/{id}/twofa/totp",
    id: "generateTotp",
    tag: "Users",
    summary: "A new TOTP secret and QR code for the session's own user.",
    session: true,
    data: ref("TotpSecret"),
  },
  {
    route: "PUT /api/users/{id}/twofa",
    id: "enableTotp",
    tag: "Users",
    summary: "Enable TOTP for the session's own user.",
    session: true,
    body: object(
      {
        secret: string,
        code: string,
        password: {
          ...string,
          description:
            "The session user's current password. Required for the instance admin's copy (D201), as for disabling TOTP; ignored for other users.",
        },
      },
      ["password"],
    ),
    data: yes,
  },
  {
    route: "DELETE /api/users/{id}/twofa",
    id: "disableTotp",
    tag: "Users",
    summary: "Disable TOTP for the session's own user.",
    session: true,
    body: object({ password: string }),
    data: yes,
  },
  {
    route: "GET /api/roles/users",
    id: "getUserRoles",
    tag: "Roles",
    summary: "User roles.",
    permissions: ["roles:get"],
    query: [...q("query"), ...sorted],
    data: array(ref("UserRole")),
  },
  {
    route: "POST /api/roles/users",
    id: "createUserRole",
    tag: "Roles",
    summary: "Create a user role.",
    permissions: ["roles:manage"],
    body: ref("UserRoleInput"),
    data: ref("UserRole"),
  },
  {
    route: "PUT /api/roles/users/{id}",
    id: "updateUserRole",
    tag: "Roles",
    summary: "Update a user role.",
    permissions: ["roles:manage"],
    body: ref("UserRoleInput"),
    data: ref("UserRole"),
  },
  {
    route: "GET /api/roles/lists",
    id: "getListRoles",
    tag: "Roles",
    summary: "List roles.",
    permissions: ["roles:get"],
    query: [...q("query"), ...sorted],
    data: array(ref("ListRole")),
  },
  {
    route: "POST /api/roles/lists",
    id: "createListRole",
    tag: "Roles",
    summary: "Create a list role.",
    permissions: ["roles:manage"],
    body: ref("ListRoleInput"),
    data: ref("ListRole"),
  },
  {
    route: "PUT /api/roles/lists/{id}",
    id: "updateListRole",
    tag: "Roles",
    summary: "Update a list role.",
    permissions: ["roles:manage"],
    body: ref("ListRoleInput"),
    data: ref("ListRole"),
  },
  {
    route: "DELETE /api/roles/{id}",
    id: "deleteRole",
    tag: "Roles",
    summary: "Delete a role of either kind.",
    permissions: ["roles:manage"],
    data: yes,
  },
];

const lists: Array<Operation> = [
  {
    route: "GET /api/lists",
    id: "getLists",
    tag: "Lists",
    summary: "Lists the caller may read.",
    query: [
      ...q("query", "type", "optin", "status"),
      tags,
      { name: "minimal", schema: boolean },
      ...sorted,
      ...paging,
    ],
    data: {
      oneOf: [
        page(ref("List"), true),
        { type: "array", maxItems: 0, description: "`minimal=true` with no list to show." },
      ],
    },
  },
  {
    route: "POST /api/lists",
    id: "createList",
    tag: "Lists",
    summary: "Create a list.",
    permissions: ["lists:manage_all"],
    body: ref("ListInput"),
    data: ref("List"),
  },
  {
    route: "DELETE /api/lists",
    id: "deleteLists",
    tag: "Lists",
    summary: "Delete lists by ID or query.",
    permissions: manageList,
    query: [ids, ...q("query", "type", "optin", "status"), tags, { name: "all", schema: boolean }],
    data: yes,
    errors: [400],
  },
  {
    route: "GET /api/lists/{id}",
    id: "getListById",
    tag: "Lists",
    summary: "One list, under the list scope.",
    permissions: readList,
    data: ref("List"),
  },
  {
    route: "PUT /api/lists/{id}",
    id: "updateListById",
    tag: "Lists",
    summary: "Update a list, under the list scope.",
    permissions: manageList,
    body: ref("ListInput"),
    data: ref("List"),
  },
  {
    route: "DELETE /api/lists/{id}",
    id: "deleteListById",
    tag: "Lists",
    summary: "Delete a list, under the list scope.",
    permissions: manageList,
    data: yes,
  },
  {
    route: "GET /api/lists/analytics/{type}",
    id: "getListAnalytics",
    tag: "Analytics",
    summary: "Counts per list.",
    description:
      "`subscriptions` and `unsubscriptions` need only the list. The campaign permissions are for the other types.",
    permissions: readList,
    alsoPermissions: [["campaigns:get", "campaigns:get_all"], ["campaigns:get_analytics"]],
    errors: readRefusals,
    query: analytics,
    data: array({ anyOf: [ref("ListCount"), ref("LinkCount")] }),
  },
];

const subscribers: Array<Operation> = [
  {
    route: "GET /api/subscribers",
    id: "getSubscribers",
    tag: "Subscribers",
    summary: "Query subscribers, under the list scope.",
    permissions: readSubscribers,
    query: [...subscriberSelection, ...sorted, ...paging],
    data: page(ref("Subscriber"), true, true),
  },
  {
    route: "POST /api/subscribers",
    id: "createSubscriber",
    tag: "Subscribers",
    summary: "Create a subscriber.",
    permissions: ["subscribers:manage"],
    errors: [400, 409],
    body: ref("SubscriberInput"),
    data: ref("Subscriber"),
  },
  {
    route: "DELETE /api/subscribers",
    id: "deleteSubscribers",
    tag: "Subscribers",
    summary: "Delete subscribers by ID.",
    permissions: ["subscribers:manage"],
    query: [{ ...ids, required: true }],
    data: yes,
  },
  {
    route: "DELETE /api/suppressions",
    id: "deleteSuppressions",
    tag: "Subscribers",
    summary: "Remove the suppression of an e-mail address, after a self-wipe.",
    description:
      "A self-wipe (the public wipe) leaves a suppression, so a later event, subscriber create or import does not re-opt the person into marketing (D125). An operator calls this on the person's explicit request. It needs suppressions:manage, which no role holds unless it is granted; the built-in Super Admin holds it. It matches the address only and answers how many suppressions it removed. Nothing lists or reveals a suppression.",
    native: true,
    permissions: ["suppressions:manage"],
    body: object({ email: string }),
    errors: [400],
    data: object({ removed: integer }),
  },
  {
    route: "GET /api/subscribers/export",
    id: "exportSubscribers",
    tag: "Subscribers",
    summary: "Export a selection as CSV.",
    permissions: readSubscribers,
    query: [
      { ...ids, description: "Only these subscribers, as `id=1&id=2`." },
      ...subscriberSelection,
    ],
    answer: csv,
  },
  {
    route: "PUT /api/subscribers/blocklist",
    id: "blocklistSubscribers",
    tag: "Subscribers",
    summary: "Blocklist subscribers by ID.",
    permissions: ["subscribers:manage"],
    body: ref("SubscriberIds"),
    data: yes,
  },
  {
    route: "PUT /api/subscribers/lists",
    id: "manageSubscriberLists",
    tag: "Subscribers",
    summary: "Change list memberships of subscribers by ID.",
    permissions: ["subscribers:manage"],
    body: ref("MembershipInput"),
    data: yes,
  },
  {
    route: "PUT /api/subscribers/lists/{id}",
    id: "manageSubscriberListsById",
    tag: "Subscribers",
    summary: "Change the list memberships of one subscriber.",
    permissions: ["subscribers:manage"],
    body: ref("SingleMembershipInput"),
    data: yes,
  },
  {
    route: "PUT /api/subscribers/query/blocklist",
    id: "blocklistSubscribersByQuery",
    tag: "Subscribers",
    summary: "Blocklist the subscribers of a query.",
    permissions: ["subscribers:manage"],
    body: ref("SubscriberQueryInput"),
    data: yes,
  },
  {
    route: "POST /api/subscribers/query/delete",
    id: "deleteSubscribersByQuery",
    tag: "Subscribers",
    summary: "Delete the subscribers of a query.",
    permissions: ["subscribers:manage"],
    body: ref("SubscriberQueryInput"),
    data: yes,
  },
  {
    route: "PUT /api/subscribers/query/lists",
    id: "manageSubscriberListsByQuery",
    tag: "Subscribers",
    summary: "Change list memberships of the subscribers of a query.",
    permissions: ["subscribers:manage"],
    body: ref("SubscriberQueryInput"),
    data: yes,
  },
  {
    route: "GET /api/subscribers/{id}",
    id: "getSubscriberById",
    tag: "Subscribers",
    summary: "One subscriber, under the list scope.",
    permissions: readSubscribers,
    data: ref("Subscriber"),
  },
  {
    route: "PUT /api/subscribers/{id}",
    id: "updateSubscriberById",
    tag: "Subscribers",
    summary: "Replace a subscriber.",
    permissions: ["subscribers:manage"],
    body: ref("SubscriberInput"),
    data: ref("Subscriber"),
  },
  {
    route: "PATCH /api/subscribers/{id}",
    id: "patchSubscriberById",
    tag: "Subscribers",
    summary: "Update the given fields of a subscriber.",
    permissions: ["subscribers:manage"],
    body: ref("SubscriberPatch"),
    data: ref("Subscriber"),
  },
  {
    route: "DELETE /api/subscribers/{id}",
    id: "deleteSubscriberById",
    tag: "Subscribers",
    summary: "Delete a subscriber.",
    permissions: ["subscribers:manage"],
    data: yes,
  },
  {
    route: "PUT /api/subscribers/{id}/blocklist",
    id: "blocklistSubscriberById",
    tag: "Subscribers",
    summary: "Blocklist one subscriber.",
    permissions: ["subscribers:manage"],
    data: yes,
  },
  {
    route: "POST /api/subscribers/{id}/optin",
    id: "subscriberSendOptin",
    tag: "Subscribers",
    summary: "Send the opt-in confirmation.",
    permissions: ["subscribers:manage"],
    data: yes,
  },
  {
    route: "GET /api/subscribers/{id}/bounces",
    id: "getSubscriberBouncesById",
    tag: "Subscribers",
    summary: "A subscriber's bounces.",
    permissions: ["bounces:get"],
    data: array(ref("Bounce")),
  },
  {
    route: "DELETE /api/subscribers/{id}/bounces",
    id: "deleteSubscriberBouncesById",
    tag: "Subscribers",
    summary: "Delete a subscriber's bounces.",
    permissions: ["bounces:manage"],
    data: yes,
  },
  {
    route: "GET /api/subscribers/{id}/activity",
    id: "getSubscriberActivity",
    tag: "Subscribers",
    summary: "A subscriber's views by campaign and clicks by link, under the list scope.",
    permissions: readSubscribers,
    data: ref("SubscriberActivity"),
  },
  {
    route: "DELETE /api/subscribers/{id}/activity/{type}",
    id: "deleteSubscriberActivity",
    tag: "Subscribers",
    summary: "Clear a subscriber's views or clicks; the subscriber and its consent stay.",
    permissions: ["subscribers:manage"],
    path: { type: { type: "string", enum: ["campaign_views", "link_clicks"] } },
    data: yes,
  },
  {
    route: "GET /api/subscribers/{id}/export",
    id: "exportSubscriberData",
    tag: "Subscribers",
    summary: "A subscriber's data as a `data.json` download, under the list scope.",
    permissions: readSubscribers,
    answer: { "application/json": ref("SubscriberExport") },
  },
  {
    route: "GET /api/subscribers/{id}/subscriber-events",
    id: "getSubscriberEvents",
    tag: "Subscribers",
    summary: "A subscriber's events, newest first.",
    native: true,
    permissions: readSubscribers,
    alsoPermissions: [["subscriber_events:get"]],
    query: nativePaging,
    data: page(ref("SubscriberEvent")),
  },
  {
    route: "GET /api/subscribers/{id}/enrollments",
    id: "getSubscriberEnrollments",
    tag: "Subscribers",
    summary: "A subscriber's enrollments.",
    native: true,
    permissions: readSubscribers,
    alsoPermissions: [["sequences:get"]],
    query: nativePaging,
    data: page(ref("Enrollment")),
  },
  {
    route: "GET /api/subscribers/{id}/sends",
    id: "getSubscriberSends",
    tag: "Subscribers",
    summary: "A subscriber's sends.",
    native: true,
    permissions: readSubscribers,
    alsoPermissions: [["sends:get"]],
    query: nativePaging,
    data: page(ref("Send")),
  },
  ...(["", "/{external_id}"] as const).flatMap((suffix): Array<Operation> => {
    const query = suffix ? [] : [externalSelector];
    const name = suffix ? "ByExternalId" : "ByExternalQuery";
    return [
      {
        route: `GET /api/subscribers/external${suffix}`,
        id: `getSubscriber${name}`,
        tag: "Subscribers",
        summary: "One subscriber by app ID.",
        native: true,
        permissions: readSubscribers,
        query,
        errors: [400, 404],
        data: ref("Subscriber"),
      },
      {
        route: `PUT /api/subscribers/external${suffix}`,
        id: `updateSubscriber${name}`,
        tag: "Subscribers",
        summary: "Replace a subscriber by app ID.",
        native: true,
        permissions: ["subscribers:manage"],
        query,
        errors: [400, 404, 409],
        body: ref("SubscriberInput"),
        data: ref("Subscriber"),
      },
      {
        route: `DELETE /api/subscribers/external${suffix}`,
        id: `deleteSubscriber${name}`,
        tag: "Subscribers",
        summary: "Delete a subscriber by app ID.",
        native: true,
        permissions: ["subscribers:manage"],
        query,
        errors: [400, 404],
        data: yes,
      },
    ];
  }),
  {
    route: "GET /api/import/subscribers",
    id: "getImportSubscribers",
    tag: "Import",
    summary: "The import status.",
    permissions: ["subscribers:import"],
    data: ref("ImportStatus"),
  },
  {
    route: "POST /api/import/subscribers",
    id: "importSubscribers",
    tag: "Import",
    summary: "Start an import from a CSV upload.",
    permissions: ["subscribers:import"],
    bodyType: "multipart/form-data",
    body: object({
      params: {
        ...string,
        description: "JSON: mode, subscription_status, delim, lists, overwrite.",
      },
      file: { type: "string", contentMediaType: "text/csv" },
    }),
    data: ref("ImportStatus"),
  },
  {
    route: "DELETE /api/import/subscribers",
    id: "stopImportSubscribers",
    tag: "Import",
    summary: "Stop an import and clear its status.",
    permissions: ["subscribers:import"],
    data: ref("ImportStatus"),
  },
  {
    route: "GET /api/import/subscribers/logs",
    id: "getImportSubscriberLogs",
    tag: "Import",
    summary: "The import log.",
    permissions: ["subscribers:import"],
    data: string,
  },
];

const templates: Array<Operation> = [
  {
    route: "GET /api/templates",
    id: "getTemplates",
    tag: "Templates",
    summary: "All templates.",
    permissions: ["templates:get"],
    query: [noBody, ...q("query"), ...sorted],
    data: array(ref("Template")),
  },
  {
    route: "POST /api/templates",
    id: "createTemplate",
    tag: "Templates",
    summary: "Create a template.",
    permissions: ["templates:manage"],
    body: ref("TemplateInput"),
    data: ref("Template"),
  },
  {
    route: "POST /api/templates/preview",
    id: "previewTemplateBody",
    tag: "Templates",
    summary: "Render a posted template body.",
    permissions: ["templates:get"],
    bodyType: "application/x-www-form-urlencoded",
    body: object(
      {
        template_type: string,
        body: string,
        sample: {
          ...string,
          description:
            "JSON of sample data (`subscriber`, `trigger`, `aggregates`, `data`) that replaces the dummy context's named parts (D105).",
        },
      },
      ["template_type", "sample"],
    ),
    answer: html,
  },
  {
    route: "GET /api/templates/{id}",
    id: "getTemplateById",
    tag: "Templates",
    summary: "One template.",
    permissions: ["templates:get"],
    query: [noBody],
    data: ref("Template"),
  },
  {
    route: "PUT /api/templates/{id}",
    id: "updateTemplateById",
    tag: "Templates",
    summary: "Update a template.",
    permissions: ["templates:manage"],
    body: ref("TemplateInput"),
    data: ref("Template"),
  },
  {
    route: "DELETE /api/templates/{id}",
    id: "deleteTemplateById",
    tag: "Templates",
    summary: "Delete a template.",
    permissions: ["templates:manage"],
    data: yes,
  },
  {
    route: "GET /api/templates/{id}/preview",
    id: "previewTemplateById",
    tag: "Templates",
    summary: "Render a stored template.",
    permissions: ["templates:get"],
    answer: html,
  },
  {
    route: "PUT /api/templates/{id}/default",
    id: "updateDefaultTemplateById",
    tag: "Templates",
    summary: "Make a template the default.",
    permissions: ["templates:manage"],
    data: array(ref("Template")),
  },
];

const sending: Array<Operation> = [
  {
    route: "POST /api/tx",
    id: "transactWithSubscriber",
    tag: "Transactional",
    summary: "Send transactional or marketing mail to one or more recipients.",
    description:
      "Also takes `multipart/form-data`: a `data` part with this JSON, and `file` parts. Before writing Liquid, read the Liquid reference: the MCP tool `template_reference`, or docs/design/06-templates.md.",
    permissions: ["tx:send"],
    body: ref("TxInput"),
    data: ref("TxResult"),
    errors: [400, 409, 413],
  },
  {
    route: "GET /api/sends",
    id: "getSends",
    tag: "Sends",
    summary: "The send log.",
    description:
      "A reader whose user has a list role sees only the sends to subscribers on its lists; a reader with no list role sees every send (D139).",
    native: true,
    permissions: ["sends:get"],
    query: [
      ...nativePaging,
      {
        name: "status",
        schema: { enum: ["queued", "sending", "sent", "failed", "skipped", "unknown"] },
      },
      { name: "kind", schema: { enum: ["transactional", "marketing"] } },
      { name: "source", schema: { enum: ["tx", "sequence"] } },
      { name: "subscriber_id", schema: integer },
      { name: "list_id", schema: integer },
    ],
    data: page(ref("Send")),
  },
  {
    route: "GET /api/sends/analytics",
    id: "getSendAnalytics",
    tag: "Sends",
    summary: "Sends with views and clicks, by template or sequence step.",
    native: true,
    permissions: ["sends:get"],
    errors: readRefusals,
    query: [...range, { name: "group_by", schema: { enum: ["template", "step"] } }],
    data: array({ anyOf: [ref("SendsByTemplate"), ref("SendsByStep")] }),
  },
  {
    route: "GET /api/sends/{id}",
    id: "getSendById",
    tag: "Sends",
    summary: "One send.",
    description:
      "A send to a subscriber outside the reader's list scope answers 403, as a subscriber read does (D139). The same reader sees a missing send as 404.",
    native: true,
    permissions: ["sends:get"],
    data: ref("Send"),
    errors: [404],
  },
  {
    route: "POST /api/sends/{id}/resend",
    id: "resendById",
    tag: "Sends",
    summary: "Send a failed or unknown send again, once.",
    description:
      "A send to a subscriber outside the caller's list scope answers 403, as a subscriber read does, and nothing is written (D139). The same caller sees a missing send as 404.",
    native: true,
    permissions: ["sends:manage"],
    data: ref("Send"),
    errors: [404, 409],
  },
  {
    route: "POST /api/subscriber-events",
    id: "createSubscriberEvent",
    tag: "Events",
    summary: "Record an event, upsert its subscriber, grant list consent, start and end sequences.",
    description:
      "`subscriber.grant_lists` needs `subscribers:manage` and manage scope on each list, and for an existing subscriber on a list it already has a membership on (D99). Use it instead of PUT /api/subscribers/lists when a call must not undo an unsubscribe. An `email` another subscriber holds: when that subscriber has no `external_id` and this event's `external_id` is free, the event claims it (the holder keeps its lists and history); otherwise the answer is 409 `email_conflict`, naming the holder's `conflict.external_id` where the caller manages it (D129). An `occurred_at` more than 15 minutes ahead of the server clock is 400 `invalid_fields` (`Invalid fields: occurred_at`) and writes nothing; within that it is kept as given (D124).",
    native: true,
    permissions: ["subscriber_events:create"],
    errors: [400, 404, 409, 413, 429],
    body: ref("EventInput"),
    data: ref("EventResult"),
  },
  {
    route: "POST /api/subscriber-events/batch",
    id: "createSubscriberEventBatch",
    tag: "Events",
    summary: "Record at most 500 events; each has its own result.",
    description:
      "Each item has its own `subscriber.grant_lists` check (D99): a refused grant fails that item only. Each item's address conflict is its own result too, with the same `code` and `conflict` as a single event (D129). An item whose `occurred_at` is more than 15 minutes ahead of the server clock fails alone with 400 `invalid_fields` (D124).",
    native: true,
    permissions: ["subscriber_events:create"],
    errors: [400, 413, 429],
    body: object({ events: array(ref("EventInput")) }),
    data: object({ results: array(ref("BatchEventResult")) }),
  },
  {
    route: "GET /api/sequences",
    id: "getSequences",
    tag: "Sequences",
    summary: "Sequences.",
    native: true,
    permissions: ["sequences:get"],
    query: [...nativePaging, ...q("status")],
    data: page(ref("SequenceSummary")),
  },
  {
    route: "POST /api/sequences",
    id: "createSequence",
    tag: "Sequences",
    summary: "Create a sequence.",
    description:
      "Before writing Liquid, read the Liquid reference: the MCP tool `template_reference`, or docs/design/06-templates.md.",
    native: true,
    permissions: ["sequences:manage"],
    body: ref("SequenceInput"),
    data: ref("Sequence"),
  },
  {
    route: "GET /api/sequences/counts",
    id: "getSequenceCounts",
    tag: "Sequences",
    summary: "Enrollments and sends per step, for at most 100 sequences.",
    native: true,
    permissions: ["sequences:get"],
    errors: readRefusals,
    query: [{ ...ids, required: true }],
    data: ref("SequenceCounts"),
  },
  {
    route: "GET /api/sequences/{id}",
    id: "getSequenceById",
    tag: "Sequences",
    summary: "One sequence with its steps.",
    native: true,
    permissions: ["sequences:get"],
    data: ref("Sequence"),
    errors: [404],
  },
  {
    route: "PUT /api/sequences/{id}",
    id: "updateSequenceById",
    tag: "Sequences",
    summary: "Replace a sequence.",
    description:
      "Before writing Liquid, read the Liquid reference: the MCP tool `template_reference`, or docs/design/06-templates.md.",
    native: true,
    permissions: ["sequences:manage"],
    body: ref("SequenceInput"),
    data: ref("Sequence"),
    errors: [404],
  },
  {
    route: "PUT /api/sequences/{id}/status",
    id: "updateSequenceStatusById",
    tag: "Sequences",
    summary: "Change a sequence's status.",
    native: true,
    permissions: ["sequences:manage"],
    body: object({ status: string }),
    data: ref("Sequence"),
    errors: [404],
  },
  {
    route: "POST /api/sequences/{id}/steps/{step}/reschedule",
    id: "rescheduleSequenceStep",
    tag: "Sequences",
    summary: "Recompute the due time of enrollments waiting on a step from its current wait.",
    path: { step: { type: "integer", minimum: 1 } },
    native: true,
    permissions: ["sequences:manage"],
    data: object({ changed: integer }),
    errors: [400, 404],
  },
  {
    route: "POST /api/sequences/{id}/steps/{step}/preview",
    id: "previewSequenceStep",
    tag: "Sequences",
    summary: "Render one step's subject and body as a send would, with real or sample data.",
    description:
      "Context: `subscriber_id` names a readable subscriber (else the dummy one), `trigger_event_id` one of its events under the sequence's trigger name (else its latest such event), and aggregates are read for that subscriber as a send reads them. `sample` replaces the named parts. Writes nothing; the answer's `context` is the data rendered (D105). On an external sequence (D172) the trigger is `trigger_external_id`'s source record (else the subscriber's latest one) and the aggregates read the source: an unreachable source answers 503, a refusal 502, and a project without a source 409.",
    native: true,
    permissions: ["sequences:get"],
    path: { step: { type: "integer", minimum: 1 } },
    body: ref("StepPreviewInput"),
    data: ref("StepPreview"),
    errors: [400, 404, 409, 429, 502, 503],
  },
  {
    route: "POST /api/sequences/{id}/steps/{step}/test",
    id: "testSequenceStep",
    tag: "Sequences",
    summary:
      "Send one step to up to five addresses as a labelled test, with the same context as a preview.",
    description:
      "Each address gets the step rendered with the preview's context, its subject prefixed `[Test] `, and untracked links. Nothing is journaled, enrolled or counted, and a blocklisted address is skipped (D105); when every address is blocklisted the answer is 400 `No recipients: blocklisted: …` (D114). A test that is not delivered, or whose message later bounces or gets a complaint, appears in `GET /api/logs`.",
    native: true,
    permissions: ["sequences:manage"],
    alsoPermissions: [["tx:send"]],
    path: { step: { type: "integer", minimum: 1 } },
    body: ref("StepTestInput"),
    data: yes,
    errors: [400, 404, 409, 429, 502, 503],
  },
  {
    route: "POST /api/conditions/validate",
    id: "validateCondition",
    tag: "Sequences",
    summary: "Check a condition as a save would, without writing anything.",
    native: true,
    permissions: ["sequences:manage"],
    description:
      "`source` is where the condition runs (D172): `events` (default) or `external`, which takes `recipient` and refuses `sql`. `trigger: true` checks an external sequence's `trigger.condition` (only `event` and `recipient`, `since` a duration); with `events` it is a 400.",
    body: object(
      {
        condition: {},
        field: string,
        source: { type: "string", enum: ["events", "external"] },
        trigger: { type: "boolean" },
      },
      ["source", "trigger"],
    ),
    data: object({
      ok: { type: "boolean" },
      errors: { type: "array", items: object({ field: string, message: string }) },
    }),
    errors: [400, 413],
  },
  {
    route: "DELETE /api/sequences/{id}",
    id: "deleteSequenceById",
    tag: "Sequences",
    summary: "Delete a sequence that has no enrollments.",
    native: true,
    permissions: ["sequences:manage"],
    data: yes,
    errors: [404, 409],
  },
  {
    route: "GET /api/enrollments",
    id: "getEnrollments",
    tag: "Sequences",
    summary: "Enrollments.",
    native: true,
    permissions: ["sequences:get"],
    query: [
      ...nativePaging,
      { name: "sequence_id", schema: integer },
      { name: "subscriber_id", schema: integer },
      { name: "status", schema: { enum: ["active", "completed", "exited", "canceled"] } },
      ...q("exit_reason"),
    ],
    data: page(ref("Enrollment")),
  },
  {
    route: "POST /api/enrollments",
    id: "createEnrollment",
    tag: "Sequences",
    summary: "Enroll a subscriber by hand.",
    description:
      "A subscriber the caller cannot read under `GET /api/subscribers/{id}`'s rule answers `404 Subscriber not found`, exactly as an absent one does, and nothing is written (D103). An external sequence (D172) starts from `trigger_external_id`, a source record of the subscriber's `external_id` under the trigger's name, else its latest such record (none: the enrollment counts from its start); the record is read before anything is written. A subscriber without an `external_id`, or a project without a source, is a 409; an unreachable source a 503, a refusal a 502.",
    native: true,
    permissions: ["sequences:manage"],
    body: ref("EnrollmentInput"),
    data: ref("Enrollment"),
    errors: [404, 409, 502, 503],
  },
  {
    route: "GET /api/enrollments/{id}",
    id: "getEnrollmentById",
    tag: "Sequences",
    summary: "One enrollment.",
    native: true,
    permissions: ["sequences:get"],
    data: ref("Enrollment"),
    errors: [404],
  },
  {
    route: "DELETE /api/enrollments/{id}",
    id: "cancelEnrollmentById",
    tag: "Sequences",
    summary: "Cancel an active enrollment.",
    native: true,
    permissions: ["sequences:manage"],
    data: ref("Enrollment"),
    errors: [404, 409],
  },
  {
    route: "GET /api/enrollments/{id}/timeline",
    id: "getEnrollmentTimeline",
    tag: "Sequences",
    summary: "One enrollment with what happened to it.",
    native: true,
    permissions: ["sequences:get"],
    data: ref("Timeline"),
    errors: [404],
  },
];

const campaigns: Array<Operation> = [
  {
    route: "GET /api/campaigns",
    id: "getCampaigns",
    tag: "Campaigns",
    summary: "Campaigns the caller may read.",
    permissions: ["campaigns:get", "campaigns:get_all"],
    query: [
      ...q("query", "type"),
      { name: "status", schema: array(string) },
      tags,
      noBody,
      ...sorted,
      ...paging,
    ],
    data: page(ref("Campaign"), true),
  },
  {
    route: "POST /api/campaigns",
    id: "createCampaign",
    tag: "Campaigns",
    summary: "Create a draft.",
    permissions: ["campaigns:manage", "campaigns:manage_all"],
    body: ref("CampaignInput"),
    data: ref("Campaign"),
    errors: [409, 413],
  },
  {
    route: "DELETE /api/campaigns",
    id: "deleteCampaigns",
    tag: "Campaigns",
    summary: "Delete campaigns by ID or query.",
    permissions: ["campaigns:manage_all", "campaigns:manage"],
    query: [
      ids,
      ...q("query", "type"),
      { name: "status", schema: array(string) },
      tags,
      { name: "all", schema: boolean },
    ],
    data: yes,
  },
  {
    route: "GET /api/campaigns/running/stats",
    id: "getRunningCampaignStats",
    tag: "Campaigns",
    summary: "Progress of the running campaigns the caller may read.",
    permissions: ["campaigns:get", "campaigns:get_all"],
    data: array(ref("CampaignStats")),
  },
  {
    route: "GET /api/sending/capacity",
    id: "getSendingCapacity",
    tag: "Campaigns",
    summary: "Whether the busiest 24 hours around a campaign fit the SES account's quota.",
    description:
      "Instance totals only. `campaign_id` takes a campaign's audience and send time and counts it once; `at` and `count` override them. Without any, the 24 hours up to now.",
    native: true,
    permissions: ["campaigns:get", "campaigns:get_all"],
    errors: [404],
    query: [
      { name: "at", schema: { type: "string", format: "date-time" } },
      { name: "count", schema: { ...integer, minimum: 0, maximum: 1_000_000_000 } },
      { name: "campaign_id", schema: { ...integer, minimum: 1 } },
    ],
    data: ref("SendingCapacity"),
  },
  {
    route: "GET /api/campaigns/analytics/{type}",
    id: "getCampaignAnalytics",
    tag: "Analytics",
    summary: "Counts per campaign.",
    permissions: ["campaigns:get_analytics"],
    errors: readRefusals,
    query: analytics,
    data: array({ anyOf: [ref("CampaignCount"), ref("LinkCount")] }),
  },
  {
    route: "GET /api/campaigns/{id}",
    id: "getCampaignById",
    tag: "Campaigns",
    summary: "One campaign.",
    permissions: ["campaigns:get", "campaigns:get_all"],
    query: [noBody],
    data: ref("Campaign"),
  },
  {
    route: "GET /api/campaigns/{id}/skipped",
    id: "getCampaignSkipped",
    tag: "Campaigns",
    summary: "A campaign's skipped deliveries, each with the reason it was skipped.",
    native: true,
    permissions: ["campaigns:get", "campaigns:get_all"],
    query: nativePaging,
    data: page(ref("CampaignSkippedDelivery")),
  },
  {
    route: "PUT /api/campaigns/{id}",
    id: "updateCampaignById",
    tag: "Campaigns",
    summary: "Update a campaign.",
    permissions: ["campaigns:manage", "campaigns:manage_all"],
    body: ref("CampaignInput"),
    data: ref("Campaign"),
    errors: [409, 413],
  },
  {
    route: "DELETE /api/campaigns/{id}",
    id: "deleteCampaignById",
    tag: "Campaigns",
    summary: "Delete a campaign.",
    permissions: ["campaigns:manage", "campaigns:manage_all"],
    data: yes,
  },
  {
    route: "PUT /api/campaigns/{id}/status",
    id: "updateCampaignStatusById",
    tag: "Campaigns",
    summary: "Start, schedule, pause or cancel.",
    permissions: ["campaigns:send"],
    body: ref("CampaignStatusInput"),
    data: ref("Campaign"),
  },
  {
    route: "PUT /api/campaigns/{id}/archive",
    id: "updateCampaignArchiveById",
    tag: "Campaigns",
    summary: "Change the public archive settings.",
    permissions: ["campaigns:manage", "campaigns:manage_all"],
    body: ref("CampaignArchiveInput"),
    data: ref("CampaignArchive"),
    errors: [409],
  },
  {
    route: "POST /api/campaigns/{id}/content",
    id: "convertCampaignContent",
    tag: "Campaigns",
    summary: "Convert a body between content types.",
    description:
      "Before writing Liquid, read the Liquid reference: the MCP tool `template_reference`, or docs/design/06-templates.md.",
    permissions: ["campaigns:manage", "campaigns:manage_all"],
    body: ref("CampaignContentInput"),
    data: string,
  },
  {
    route: "POST /api/campaigns/{id}/test",
    id: "testCampaignById",
    tag: "Campaigns",
    summary: "Send a test to known subscribers.",
    description:
      "The test's subject starts with `[Test] ` (D124), so a recipient can tell it from a real send; a real send's subject is unchanged. Its links are inert (D117).",
    permissions: ["campaigns:manage", "campaigns:manage_all"],
    query: [{ name: "template_id", schema: integer }],
    body: ref("CampaignTestInput"),
    data: yes,
    errors: [429],
  },
  ...(
    [
      ["GET /api/campaigns/{id}/preview", "previewCampaignById", "Render a stored campaign."],
      ["POST /api/campaigns/{id}/preview", "previewCampaignBody", "Render a posted body."],
      [
        "POST /api/campaigns/{id}/text",
        "previewCampaignText",
        "Render a posted body as plain text.",
      ],
      [
        "POST /api/campaigns/{id}/preview/archive",
        "previewCampaignArchive",
        "Render the archive page of a campaign.",
      ],
    ] as const
  ).map(([route, id, summary]): Operation => ({
    route,
    id,
    tag: "Campaigns",
    summary,
    permissions: ["campaigns:get", "campaigns:get_all"],
    ...(route.startsWith("POST")
      ? { bodyType: "application/x-www-form-urlencoded", body: form }
      : {}),
    answer: route.endsWith("/archive") ? html : rendered,
  })),
  {
    route: "GET /api/dashboard/counts",
    id: "getDashboardCounts",
    tag: "Analytics",
    summary: "Instance totals.",
    errors: readRefusals,
    data: ref("DashboardCounts"),
  },
  {
    route: "GET /api/dashboard/charts",
    id: "getDashboardCharts",
    tag: "Analytics",
    summary: "Views and clicks per day.",
    errors: readRefusals,
    data: ref("DashboardCharts"),
  },
  {
    route: "GET /api/dashboard/campaigns",
    id: "getDashboardCampaigns",
    tag: "Analytics",
    summary: "The latest campaigns the caller may read; null when there are none.",
    errors: readRefusals,
    data: nullable(array(ref("Campaign"))),
  },
];

const media: Array<Operation> = [
  {
    route: "GET /api/media",
    id: "getMedia",
    tag: "Media",
    summary: "Uploaded files.",
    permissions: ["media:get"],
    query: [...q("query"), ...paging],
    data: page(ref("Media"), true),
  },
  {
    route: "POST /api/media",
    id: "uploadMedia",
    tag: "Media",
    summary: "Upload a file.",
    permissions: ["media:manage"],
    bodyType: "multipart/form-data",
    body: object({ file: { type: "string", contentMediaType: "application/octet-stream" } }),
    data: ref("Media"),
    errors: [413, 429],
  },
  {
    route: "GET /api/media/{id}",
    id: "getMediaById",
    tag: "Media",
    summary: "One uploaded file.",
    permissions: ["media:get"],
    data: ref("Media"),
    errors: [404],
  },
  {
    route: "DELETE /api/media/{id}",
    id: "deleteMediaById",
    tag: "Media",
    summary: "Delete an uploaded file.",
    permissions: ["media:manage"],
    data: yes,
    errors: [404],
  },
];

const bounces: Array<Operation> = [
  {
    route: "GET /api/bounces",
    id: "getBounces",
    tag: "Bounces",
    summary: "Recorded bounces.",
    permissions: ["bounces:get"],
    query: [{ name: "campaign_id", schema: integer }, ...q("source", "type"), ...sorted, ...paging],
    data: page(ref("Bounce"), true),
  },
  {
    route: "DELETE /api/bounces",
    id: "deleteBounces",
    tag: "Bounces",
    summary: "Delete bounces by ID, or all of a selection.",
    permissions: ["bounces:manage"],
    query: [ids, { name: "all", schema: boolean }, ...q("source", "type")],
    data: yes,
  },
  {
    route: "PUT /api/bounces/blocklist",
    id: "blocklistBouncedSubscribers",
    tag: "Bounces",
    summary: "Blocklist the subscribers of bounces.",
    permissions: ["bounces:manage"],
    query: [ids, { name: "campaign_id", schema: integer }, ...q("source", "type")],
    data: yes,
  },
  {
    route: "GET /api/bounces/{id}",
    id: "getBounceById",
    tag: "Bounces",
    summary: "One bounce.",
    permissions: ["bounces:get"],
    data: ref("Bounce"),
  },
  {
    route: "DELETE /api/bounces/{id}",
    id: "deleteBounceById",
    tag: "Bounces",
    summary: "Delete a bounce.",
    permissions: ["bounces:manage"],
    data: yes,
  },
  {
    route: "POST /webhooks/bounce",
    id: "postBounce",
    tag: "Bounces",
    summary: "Record a bounce.",
    permissions: ["webhooks:post_bounce"],
    body: ref("BounceInput"),
    data: yes,
    errors: [404, 503],
  },
  {
    route: "POST /api/validate",
    id: "validateEmail",
    tag: "Validation",
    summary: "Validate one e-mail address before storing it or sending to it.",
    description:
      "Address validation (B186, D206): the same checks every send and subscriber create in every project applies, plus DNS and this project's subscriber blocklist. Read-only. Sends and imports never wait for DNS; a new subscriber (API or public form) does.",
    native: true,
    permissions: ["addresses:validate"],
    body: object({ email: string }),
    errors: [400],
    data: ref("AddressVerdict"),
  },
  {
    route: "POST /api/validate/batch",
    id: "validateEmailBatch",
    tag: "Validation",
    summary: "Validate up to 100 e-mail addresses; the verdicts are in input order.",
    native: true,
    permissions: ["addresses:validate"],
    body: object({ emails: { ...array(string), minItems: 1, maxItems: 100 } }),
    errors: [400],
    data: array(ref("AddressVerdict")),
  },
  {
    route: "GET /api/address-rules",
    id: "getAddressRules",
    tag: "Validation",
    summary: "The instance's address rules, newest first.",
    description:
      "Block and allow rules for addresses and domains. They belong to the instance: a rule written through any project's API applies to every project's sends and subscribers (D206).",
    native: true,
    permissions: ["address_rules:get"],
    query: [
      { name: "action", schema: { type: "string", enum: ["block", "allow"] } },
      { name: "query", schema: string, description: "Text in the value or the note." },
      { name: "page", schema: { ...integer, minimum: 1 } },
      { name: "per_page", schema: { ...integer, minimum: 1, maximum: 1000 } },
    ],
    errors: [400],
    data: page(ref("AddressRule")),
  },
  {
    route: "POST /api/address-rules",
    id: "createAddressRule",
    tag: "Validation",
    summary: "Block (or allow) an address or a whole domain in every project.",
    description:
      "Adds a rule, or replaces the action and note of the rule for the same address or domain. A blocked address or domain is refused by every project: sends are skipped (address_rejected:blocked), new subscribers refused. An allow rule overrides the disposable and DNS checks for a domain, and for an address every check but its syntax, its project's domain lists and its subscriber status.",
    native: true,
    permissions: ["address_rules:manage"],
    body: ref("AddressRuleInput"),
    errors: [400],
    data: ref("AddressRule"),
  },
  {
    route: "GET /api/address-rules/{id}",
    id: "getAddressRuleById",
    tag: "Validation",
    summary: "One address rule.",
    native: true,
    permissions: ["address_rules:get"],
    errors: [404],
    data: ref("AddressRule"),
  },
  {
    route: "DELETE /api/address-rules/{id}",
    id: "deleteAddressRuleById",
    tag: "Validation",
    summary: "Remove an address rule.",
    native: true,
    permissions: ["address_rules:manage"],
    errors: [404],
    data: yes,
  },
  {
    route: "POST /webhooks/service/{service}",
    id: "postServiceBounce",
    tag: "Bounces",
    summary:
      "Upstream's provider webhooks. Only `ses` is served: an Amazon SNS message, verified by its signature, as a subscription confirmation or a bounce or complaint notification. Other providers answer as a disabled provider does.",
    anonymous: true,
    errors: [400, 404, 413, 429, 503],
  },
];

const webhooks: Array<Operation> = [
  {
    route: "GET /api/webhooks",
    id: "getWebhooks",
    tag: "Webhooks",
    summary: "Outbound webhooks.",
    native: true,
    permissions: ["webhooks:manage"],
    query: nativePaging,
    data: page(ref("Webhook")),
  },
  {
    route: "POST /api/webhooks",
    id: "createWebhook",
    tag: "Webhooks",
    summary: "Create a webhook. Its secret is in this answer only.",
    native: true,
    permissions: ["webhooks:manage"],
    body: ref("WebhookInput"),
    data: ref("Webhook"),
  },
  {
    route: "PUT /api/webhooks/{id}",
    id: "updateWebhookById",
    tag: "Webhooks",
    summary: "Update a webhook.",
    native: true,
    permissions: ["webhooks:manage"],
    body: ref("WebhookUpdate"),
    data: ref("Webhook"),
    errors: [404],
  },
  {
    route: "POST /api/webhooks/{id}/rotate-secret",
    id: "rotateWebhookSecret",
    tag: "Webhooks",
    summary:
      "Rotate a webhook's secret. The new secret is in this answer only. The old one keeps signing for `overlap_hours` (default 24, 0 to 168; 0 drops it at once), and a rotation ends an earlier old secret still in its window.",
    native: true,
    permissions: ["webhooks:manage"],
    body: ref("WebhookRotation"),
    bodyOptional: true,
    data: ref("Webhook"),
    errors: [404],
  },
  {
    route: "DELETE /api/webhooks/{id}",
    id: "deleteWebhookById",
    tag: "Webhooks",
    summary: "Delete a webhook.",
    native: true,
    permissions: ["webhooks:manage"],
    data: yes,
    errors: [404],
  },
  {
    route: "GET /api/webhooks/{id}/deliveries",
    id: "getWebhookDeliveries",
    tag: "Webhooks",
    summary: "A webhook's deliveries, without their payloads.",
    native: true,
    permissions: ["webhooks:manage"],
    query: nativePaging,
    data: page(ref("WebhookDelivery")),
    errors: [404],
  },
];

const publicApi: Array<Operation> = [
  {
    route: "GET /api/public/lists",
    id: "getPublicLists",
    tag: "Public",
    summary: "Public lists. As upstream, this answer has no envelope.",
    anonymous: true,
    answer: { "application/json": array(ref("PublicList")) },
  },
  {
    route: "GET /api/public/archive",
    id: "getPublicArchive",
    tag: "Public",
    summary: "The public campaign archive.",
    anonymous: true,
    query: paging,
    data: page(ref("PublicCampaign"), true),
  },
  {
    route: "POST /api/public/subscription",
    id: "createPublicSubscription",
    tag: "Public",
    summary: "Subscribe. JSON or a form.",
    anonymous: true,
    body: ref("PublicSubscriptionInput"),
    data: object({ has_optin: boolean }),
    errors: [400, 429],
  },
  {
    route: "GET /api/public/captcha/altcha",
    id: "getAltchaChallenge",
    tag: "Public",
    summary:
      "A signed ALTCHA v2 challenge (SHA-256, five minutes), as upstream. 404 unless ALTCHA is the active captcha. As upstream, this answer has no envelope.",
    anonymous: true,
    answer: {
      "application/json": object({
        parameters: object({
          algorithm: string,
          nonce: string,
          salt: string,
          cost: integer,
          keyLength: integer,
          keyPrefix: string,
          expiresAt: integer,
        }),
        signature: string,
      }),
    },
    errors: [404],
  },
];

const settings: Array<Operation> = [
  {
    route: "GET /api/settings",
    id: "getSettings",
    tag: "Settings",
    summary: "This project's settings (its project keys); secrets are masked.",
    permissions: ["settings:get"],
    data: ref("Settings"),
  },
  {
    route: "PUT /api/settings",
    id: "updateSettings",
    tag: "Settings",
    summary: "Replace this project's settings; any other key is a 400 that names it.",
    permissions: ["settings:manage"],
    body: ref("SettingsInput"),
    data: yes,
  },
  {
    route: "PUT /api/settings/{key}",
    id: "updateSettingByKey",
    tag: "Settings",
    summary: "Replace one setting; the body is its value.",
    permissions: ["settings:manage"],
    body: {},
    data: yes,
  },
  {
    route: "POST /api/settings/smtp/test",
    id: "testSmtpSettings",
    tag: "Settings",
    summary: "Send a test mail with the posted SMTP server.",
    description:
      "The server is tested as posted. Send the password itself: a masked one is a 400, because the saved SMTP servers are the instance's (D210). With `auth_protocol` empty or `none` the password is ignored.",
    permissions: ["settings:manage"],
    body: ref("SmtpTestInput"),
    data: { type: "array", maxItems: 0 },
    errors: [429],
  },
  {
    route: "POST /api/settings/source/test",
    id: "testSourceSettings",
    tag: "Settings",
    summary: "Test the external source: sign in and read one page of each collection.",
    description:
      "Through the project's connector (`source.connector`, D188), signs in with the service account, reads one page of the recipients view and of the events collection (and the users collection with the leaving filter, when set), and reports each step and the mapped fields a collection lacks (15-external-sources section 2, D170). The source URL is checked by `webhooks.block_private_addresses` and the instance's `sources.private_hosts`. A 400 without a connector or a source URL. While the instance's `sources.enabled` is off the route is absent: a 404 as for an unknown endpoint, and no MCP tool.",
    native: true,
    permissions: ["settings:manage"],
    body: ref("SourceTestInput"),
    data: ref("SourceTestReport"),
    errors: [404],
  },
  {
    route: "GET /api/settings/source/retries",
    id: "getSourceRetries",
    tag: "Settings",
    summary: "The source stream's retry queue, oldest first, read-only.",
    description:
      "Lists the records the source stream could not handle yet (15-external-sources section 4, D181), at most 1000, oldest first; `more` says older rows were left out. `queued` rows are read again with a doubling wait (1 minute to 1 hour) and become `terminal` after 72 hours; `waiting` rows failed on a settings mismatch, never become terminal and are handled once the settings are fixed; `terminal` rows are kept for 30 days, with a null `next_attempt_at`. `last_error` is the source's or the handler's own text, so the queue needs `settings:manage`, as Test connection does. `stream` is the running stream's state, null without a source (then no rows are listed). While the instance's `sources.enabled` is off the route is absent: a 404 as for an unknown endpoint, and no MCP tool (D188).",
    native: true,
    permissions: ["settings:manage"],
    data: ref("SourceRetryQueue"),
    errors: [404],
  },
  {
    route: "GET /api/logs",
    id: "getLogs",
    tag: "Settings",
    summary: "Recent attention and error lines, with their fixed text.",
    description:
      "Lists recent attention and error lines by their fixed text, never the error's own text, so an address or a provider's words stay on the host's stderr. Includes a test send that was not delivered, and a test send whose message bounced or got a complaint later (D109, D114).",
    permissions: ["settings:get"],
    data: array(string),
  },
  {
    route: "DELETE /api/maintenance/subscribers/{type}",
    id: "deleteSubscribersByMaintenance",
    tag: "Maintenance",
    summary: "Delete `orphan` or `blocklisted` subscribers.",
    permissions: ["settings:maintain"],
    data: countResult,
    errors: [429],
  },
  {
    route: "DELETE /api/maintenance/subscriptions/unconfirmed",
    id: "deleteUnconfirmedSubscriptions",
    tag: "Maintenance",
    summary: "Delete unconfirmed subscriptions older than a date.",
    permissions: ["settings:maintain"],
    query: before,
    data: countResult,
    errors: [429],
  },
  {
    route: "DELETE /api/maintenance/analytics/{type}",
    id: "deleteAnalytics",
    tag: "Maintenance",
    summary: "Delete `views`, `clicks` or `all` analytics older than a date.",
    permissions: ["settings:maintain"],
    query: before,
    data: yes,
    errors: [429],
  },
  {
    route: "GET /api/maintenance/analytics/{type}/export",
    id: "exportAnalytics",
    tag: "Maintenance",
    summary: "Export `views` or `clicks` since a date as CSV.",
    permissions: ["settings:maintain"],
    query: [{ name: "since", required: true, schema: { type: "string", format: "date-time" } }],
    answer: csv,
    errors: [429],
  },
];

const mcp: Array<Operation> = [
  {
    route: "GET /api/mcp",
    id: "mcpGet",
    tag: "MCP",
    summary: "MCP Streamable HTTP stream probing endpoint.",
    native: true,
    // Refused by method before any credential is read, so it needs none.
    anonymous: true,
    errors: [405],
  },
  {
    route: "POST /api/mcp",
    id: "mcpEndpoint",
    tag: "MCP",
    summary: "MCP Streamable HTTP endpoint for AI agents.",
    native: true,
    body: free,
    answer: { "application/json": free },
    // An unauthenticated request is refused with 401 before any JSON-RPC processing (MCP's
    // authorization convention), not with the API's 403.
    errors: [401],
  },
];

/** B191 (D207): the SES message log. Every route needs `bounces:get` and no list role. */
const sesRange: Array<Parameter> = [
  {
    name: "from",
    schema: string,
    description: "A date (whole UTC day) or RFC 3339 time; 30 days before `to` by default.",
  },
  {
    name: "to",
    schema: string,
    description: "Exclusive; a date includes its whole UTC day. Now by default. At most 400 days.",
  },
];
const sesKind: Parameter = {
  name: "kind",
  schema: { enum: ["campaign", "tx", "sequence", "test"] },
};
const sesFilter: Array<Parameter> = [
  ...sesRange,
  sesKind,
  {
    name: "status",
    schema: {
      enum: ["sent", "delayed", "delivered", "failed", "rejected", "bounced", "complained"],
    },
  },
  { name: "query", schema: string, description: "Part of the recipient or the subject." },
];
const deliverability: Array<Operation> = [
  {
    route: "GET /api/deliverability/dmarc",
    id: "getDeliverabilityDmarc",
    tag: "Deliverability",
    summary: "Incoming DMARC aggregate reports, newest first, and the ten latest intake errors.",
    description:
      "Period bounds are Unix seconds. Alignment and disposition counts are weighted by message count. Report claims are unverified.",
    native: true,
    permissions: ["bounces:get"],
    query: nativePaging,
    data: object({
      page: integer,
      per_page: integer,
      total: integer,
      failed: integer,
      failures: array(object({ received_at: string, error: string })),
      results: array(
        object({
          received_at: string,
          policy_domain: string,
          period_begin: integer,
          period_end: integer,
          messages: integer,
          spf_pass: integer,
          dkim_pass: integer,
          dmarc_pass: integer,
          none: integer,
          quarantine: integer,
          reject: integer,
        }),
      ),
    }),
  },
  {
    route: "GET /api/deliverability/overview",
    id: "getDeliverabilityOverview",
    tag: "Deliverability",
    summary: "What SES reported of this project's mail over a range, with a volume series.",
    description:
      "Counts messages by the time SES accepted them (sent, cost, rates and outcome counts cover messages with a Send event; rejected and failed also count pre-send failures). Opens and clicks come from iglo.email's own tracking; SES Open and Click events are kept on the message timeline only and never counted (D207).",
    native: true,
    permissions: ["bounces:get"],
    query: [...sesRange, sesKind, { name: "unit", schema: { enum: ["day", "hour"] } }],
    data: ref("SesOverview"),
  },
  {
    route: "GET /api/deliverability/reputation",
    id: "getDeliverabilityReputation",
    tag: "Deliverability",
    summary: "Hard-bounce and complaint rates over the last 7 days against AWS's thresholds.",
    description: "`account` is every project of the instance together and names none.",
    native: true,
    permissions: ["bounces:get"],
    data: ref("SesReputationAnswer"),
  },
  {
    route: "GET /api/deliverability/domains",
    id: "getDeliverabilityDomains",
    tag: "Deliverability",
    summary: "Outcomes per recipient domain or sending domain.",
    native: true,
    permissions: ["bounces:get"],
    query: [
      ...sesRange,
      sesKind,
      { name: "by", schema: { enum: ["recipient", "sender"] } },
      { name: "limit", schema: { ...integer, minimum: 1, maximum: 500 } },
    ],
    data: ref("SesDomains"),
  },
  {
    route: "GET /api/deliverability/messages",
    id: "getDeliverabilityMessages",
    tag: "Deliverability",
    summary: "The SES message log, newest first.",
    native: true,
    permissions: ["bounces:get"],
    query: [...sesFilter, ...nativePaging],
    data: page(ref("SesMessage")),
  },
  {
    route: "GET /api/deliverability/messages/{id}",
    id: "getDeliverabilityMessageById",
    tag: "Deliverability",
    summary: "One message and its SES events, with bounce diagnostics.",
    native: true,
    permissions: ["bounces:get"],
    errors: [404],
    data: ref("SesMessageDetail"),
  },
  {
    route: "GET /api/deliverability/export",
    id: "exportDeliverabilityMessages",
    tag: "Deliverability",
    summary: "The filtered message log as CSV.",
    native: true,
    permissions: ["bounces:get"],
    query: sesFilter,
    answer: csv,
  },
  {
    route: "GET /api/deliverability/recipient",
    id: "getDeliverabilityRecipient",
    tag: "Deliverability",
    summary: "Everything sent to one address, with its outcomes.",
    native: true,
    permissions: ["bounces:get"],
    query: [
      { name: "email", required: true, schema: string },
      { name: "limit", schema: { ...integer, minimum: 1, maximum: 1000 } },
    ],
    data: ref("SesRecipient"),
  },
  {
    route: "GET /api/deliverability/problems",
    id: "getDeliverabilityProblems",
    tag: "Deliverability",
    summary: "Recipients with a hard bounce, a complaint or two soft bounces in the range.",
    native: true,
    permissions: ["bounces:get"],
    query: [...sesRange, { name: "limit", schema: { ...integer, minimum: 1, maximum: 1000 } }],
    data: ref("SesProblems"),
  },
  {
    route: "GET /api/deliverability/ingestion",
    id: "getDeliverabilityIngestion",
    tag: "Deliverability",
    summary: "When the last SES event arrived, and whether the feed is stale.",
    native: true,
    permissions: ["bounces:get"],
    data: ref("SesIngestion"),
  },
];

const importJob = object(
  {
    notice: string,
    uuid: string,
    mailbox_uuid: string,
    status: { type: "string", enum: ["running", "completed", "cancelled", "failed"] },
    host: string,
    username: string,
    folders: array(
      object(
        {
          name: string,
          total: nullable(integer),
          processed: integer,
          error: string,
          skipped: integer,
          skip_reason: string,
        },
        ["error", "skip_reason", "skipped"],
      ),
    ),
    skipped_folders: array(string),
    skipped: integer,
    imported: integer,
    duplicates: integer,
    failed: integer,
    failures: { ...array(object({ folder: string, uid: integer, reason: string })), maxItems: 100 },
    error: string,
    created_at: string,
    finished_at: nullable(string),
  },
  ["notice"],
);
const imap = {
  description:
    "Job history stores the host, username and folder paths. It lists the first 100 failed messages with their folder, UID and reason. The password stays in memory for the job.",
  native: true,
  tag: "Inbox",
  permissions: ["inbox:manage"],
  data: importJob,
};

const inbox: Array<Operation> = [
  {
    route: "POST /api/inbox/import/eml",
    id: "inboxImportEml",
    tag: "Inbox",
    summary: "Import one original message (up to 40 MiB) into an existing mailbox.",
    description:
      "Send the raw bytes of one .eml file. Outbound records historical Sent mail without sending it. A duplicate in this mailbox returns the existing message and thread unchanged, including matches from IMAP. A permanent deletion is 409. Retry a busy import (429) later.",
    native: true,
    permissions: ["inbox:manage"],
    query: [
      { name: "mailbox", required: true, schema: { ...string, format: "uuid" } },
      { name: "direction", required: true, schema: { enum: ["inbound", "outbound"] } },
      { name: "folder", required: true, schema: { enum: ["inbox", "archive"] } },
      { name: "read", required: true, schema: boolean },
      { name: "starred", required: true, schema: boolean },
      {
        name: "received_at",
        schema: {
          ...string,
          format: "date-time",
          pattern: String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$`,
        },
        description:
          "Original receipt in UTC with Z and seconds or milliseconds. Defaults to import time. Used when the message Date is missing or implausible.",
      },
    ],
    bodyType: "message/rfc822",
    body: { ...string, minLength: 1, contentMediaType: "message/rfc822" },
    errors: [400, 404, 409, 413, 415, 429, 503],
    data: object({
      message: { ...string, format: "uuid" },
      thread: { ...string, format: "uuid" },
      duplicate: boolean,
    }),
  },
  {
    route: "GET /api/inbox/mailboxes",
    id: "getInboxMailboxes",
    tag: "Inbox",
    summary: "The project's mailboxes with their aliases and unread counts.",
    native: true,
    permissions: ["inbox:get"],
    data: array(ref("InboxMailbox")),
  },
  {
    route: "POST /api/inbox/mailboxes",
    id: "createInboxMailbox",
    tag: "Inbox",
    summary: "Always refused here: a mailbox is added in the instance's inbox.",
    description:
      "Which addresses receive mail is the instance's to decide, because every project shares its receiving domains. The instance session creates a mailbox at `/api/instance/inbox/projects/{slug}/mailboxes`.",
    native: true,
    permissions: ["inbox:manage"],
    body: ref("InboxMailboxInput"),
  },
  {
    route: "PUT /api/inbox/mailboxes/{uuid}",
    id: "updateInboxMailbox",
    tag: "Inbox",
    summary: "Change a mailbox's name, signature or default mark.",
    description:
      "Only the fields named change. `aliases` and `catch_all_domain` are 403 here: they decide which addresses receive mail, which is the instance's. `address` cannot change.",
    native: true,
    permissions: ["inbox:manage"],
    body: ref("InboxMailboxInput"),
    errors: [400, 404, 409, 413, 415, 422, 429],
    data: ref("InboxMailbox"),
  },
  {
    route: "DELETE /api/inbox/mailboxes/{uuid}",
    id: "deleteInboxMailbox",
    tag: "Inbox",
    summary: "Delete a mailbox; one that holds mail needs `delete_mail=true`, else 409.",
    native: true,
    permissions: ["inbox:manage"],
    query: [{ name: "delete_mail", schema: { enum: ["true", "false"] } }],
    errors: [404, 409],
    empty: true,
  },
  {
    route: "GET /api/inbox/threads",
    id: "getInboxThreads",
    tag: "Inbox",
    summary: "A page of conversations, newest first.",
    native: true,
    permissions: ["inbox:get"],
    query: [
      { name: "mailbox", schema: string, description: "A mailbox uuid; without it, every one." },
      {
        name: "identity",
        schema: string,
        description:
          "Requires mailbox. An address or @domain matching recorded deliveries or outgoing From. Sent matches outgoing mail only and drafts match their own From.",
      },
      {
        name: "view",
        schema: { enum: ["inbox", "archive", "spam", "trash", "sent", "drafts", "starred"] },
        description: "Default `inbox`; with `q` alone, every folder but spam and trash.",
      },
      {
        name: "q",
        schema: string,
        description:
          "Words, and `from:`, `to:`, `subject:`, `has:attachment`, `is:unread`, `before:` and `after:`.",
      },
      { name: "before", schema: string, description: "`next` of the previous page." },
      { name: "limit", schema: { ...integer, minimum: 1, maximum: 100 } },
    ],
    errors: [400],
    data: ref("InboxThreadPage"),
  },
  {
    route: "PATCH /api/inbox/threads",
    id: "updateInboxThreads",
    tag: "Inbox",
    summary: "Mark, star or move conversations. Unknown uuids are not an error.",
    native: true,
    permissions: ["inbox:send"],
    body: ref("InboxThreadsPatch"),
    errors: [400, 413, 415, 429],
    data: object({ changed: integer }),
  },
  {
    route: "POST /api/inbox/threads/report-spam-sender",
    id: "reportInboxSpamFromSender",
    tag: "Inbox",
    summary:
      "Move every inbox/archive conversation with an inbound From matching the address, or the exact domain, to spam. `mailbox` narrows the scope; `preview: true` only counts them (`threads`). Answers `moved` and `skipped` conversation counts.",
    native: true,
    permissions: ["inbox:send"],
    body: ref("InboxReportSpamFromSender"),
    errors: [400, 409, 413, 415, 429],
    data: object({ moved: integer, skipped: integer, threads: integer }, [
      "moved",
      "skipped",
      "threads",
    ]),
  },
  {
    route: "POST /api/inbox/retro-sweep/preview",
    id: "previewInboxRetroSweep",
    tag: "Inbox",
    summary:
      "Judge stored inbox/archive mail against antispam rules and list the conversations each rule would file in spam: thread, matching messages, sender, subject, date and firing rules. Moves and counts nothing. Rules that cannot judge stored mail (volume-*, bulk-archive) come back in skipped_rules with the reason; an unknown rule id is 400.",
    description:
      "Evaluable on stored mail: unknown-unverified, dmarc-fail-unknown, spf-dkim-both-fail, brand-impersonation and spam-memory in full; homoglyph-subject on the stored subject (its invisible-character signal was stripped at parse time); dangerous-attachment by extension only (the HTML/SVG link scan is not run). unknown-unverified reads the live marker stored with the verdicts at delivery time, so a copy delivered live with empty verdicts still counts as unchecked-live; copies stored before the marker infer it from non-empty stored verdicts. The delivery mode in inbox.filter.rules does not gate the sweep.",
    native: true,
    permissions: ["inbox:get"],
    body: ref("InboxRetroSweepInput"),
    errors: [400, 413, 415, 429],
    data: ref("InboxRetroSweepPreview"),
  },
  {
    route: "POST /api/inbox/retro-sweep/apply",
    id: "applyInboxRetroSweep",
    tag: "Inbox",
    summary:
      "Re-judge the named conversations now and move the still-matching ones to spam, in batches of 200: shared scope moves only the matching messages, legacy scope moves whole conversations and counts mixed ones skipped_mixed. Answers moved, skipped and skipped_mixed conversation counts; a conversation is reversible with Not spam.",
    description:
      "Nothing moves on a preview's word: a conversation that stopped matching (its sender trusted since), gained a draft, or left the scope is skipped. Excluded rules are ignored. The moved inbound messages leave spam samples behind (#403), like a manual report.",
    native: true,
    permissions: ["inbox:send"],
    body: ref("InboxRetroSweepApplyInput"),
    errors: [400, 413, 415, 429],
    data: ref("InboxRetroSweepResult"),
  },
  {
    route: "DELETE /api/inbox/threads",
    id: "deleteInboxThreads",
    tag: "Inbox",
    summary: "Delete conversations for good; each has to be in trash or spam, else 409.",
    native: true,
    permissions: ["inbox:manage"],
    body: object({ uuids: inboxUuids }),
    errors: [400, 409, 413, 415, 429],
    data: object({ changed: integer }),
  },
  {
    route: "GET /api/inbox/threads/{uuid}",
    id: "getInboxThread",
    tag: "Inbox",
    summary: "One conversation with its messages, oldest first, drafts included.",
    native: true,
    permissions: ["inbox:get"],
    errors: [404],
    data: ref("InboxThread"),
  },
  {
    route: "GET /api/inbox/messages/{uuid}/document",
    id: "getInboxMessageDocument",
    tag: "Inbox",
    summary: "A message as a sanitized HTML page for a sandboxed frame.",
    description:
      "Its content security policy runs nothing of the message, and it loads remote images only with `images=1`.",
    native: true,
    permissions: ["inbox:get"],
    query: [{ name: "images", schema: { enum: ["1"] } }],
    errors: [404],
    answer: html,
  },
  {
    route: "GET /api/inbox/messages/{uuid}/quote",
    id: "getInboxMessageQuote",
    tag: "Inbox",
    summary: "A message's sanitized HTML to quote in an answer, without images.",
    native: true,
    permissions: ["inbox:get"],
    errors: [404],
    data: object({ html: string }),
  },
  {
    route: "GET /api/inbox/messages/{uuid}/links",
    id: "getInboxMessageLinks",
    tag: "Inbox",
    summary: "The hosts a message's links lead to, and the links whose words name another site.",
    native: true,
    permissions: ["inbox:get"],
    errors: [404, 503],
    data: ref("InboxMessageLinks"),
  },
  {
    route: "GET /api/inbox/messages/{uuid}/raw",
    id: "getInboxMessageRaw",
    tag: "Inbox",
    summary: "The message's source as a download; 403 when it carries a virus.",
    native: true,
    permissions: ["inbox:get"],
    errors: [404],
    answer: { "application/octet-stream": { type: "string" } },
  },
  {
    route: "POST /api/inbox/messages/{uuid}/resend",
    id: "resendInboxMessage",
    tag: "Inbox",
    summary: "A new draft from a failed, unknown or bounced message; asked again, the same draft.",
    native: true,
    permissions: ["inbox:send"],
    errors: [400, 404, 409],
    data: ref("InboxDraft"),
  },
  {
    route: "GET /api/inbox/attachments/{uuid}",
    id: "getInboxAttachment",
    tag: "Inbox",
    summary: "An attachment as a download; 403 when its message carries a virus.",
    description: "Images, PDF and plain text keep their type; anything else is opaque bytes.",
    native: true,
    permissions: ["inbox:get"],
    errors: [404],
    answer: {
      "application/octet-stream": { type: "string" },
      "application/pdf": { type: "string" },
      "image/*": { type: "string" },
      "text/plain": { type: "string" },
    },
  },
  {
    route: "POST /api/inbox/drafts",
    id: "createInboxDraft",
    tag: "Inbox",
    summary: "Start a message: a new one, an answer or a forward.",
    description:
      "With a `uuid` of the client's, a repeated call returns the draft the first one made, unchanged.",
    native: true,
    permissions: ["inbox:send"],
    body: ref("InboxDraftInput"),
    errors: [400, 404, 409, 413, 415, 422, 429],
    data: ref("InboxDraft"),
  },
  {
    route: "GET /api/inbox/drafts/{uuid}",
    id: "getInboxDraft",
    tag: "Inbox",
    summary: "One draft; 404 once it is sent or deleted.",
    native: true,
    permissions: ["inbox:get"],
    errors: [404],
    data: ref("InboxDraft"),
  },
  {
    route: "PUT /api/inbox/drafts/{uuid}",
    id: "updateInboxDraft",
    tag: "Inbox",
    summary: "Save a draft; a `revision` that is not the latest is 409 and changes nothing.",
    native: true,
    permissions: ["inbox:send"],
    body: ref("InboxDraftUpdate"),
    errors: [400, 404, 409, 413, 415, 422, 429],
    data: ref("InboxDraft"),
  },
  {
    route: "DELETE /api/inbox/drafts/{uuid}",
    id: "deleteInboxDraft",
    tag: "Inbox",
    summary: "Delete a draft and its attachments.",
    description:
      "The body names the draft as the user saw it, as for sending: another revision or another set of attachments is 409 and nothing is deleted. 404 means there is no editable draft with this id: it was deleted, or it was sent or is being sent, and then the message stays in its thread.",
    native: true,
    permissions: ["inbox:send"],
    body: ref("InboxDraftSend"),
    errors: [400, 404, 409, 413, 415, 429],
    empty: true,
  },
  {
    route: "PUT /api/inbox/drafts/{uuid}/attachments/{attachment}",
    id: "putInboxDraftAttachment",
    tag: "Inbox",
    summary: "Attach a file of up to 25 MB, and up to 25 MB together.",
    description:
      "The client chooses the attachment's id, a lowercase UUID. A repeated call with the same id returns the attachment the first one made and stores nothing, whatever file it carries. An id that was removed from this draft, or that another message uses, is 409.",
    native: true,
    permissions: ["inbox:send"],
    bodyType: "multipart/form-data",
    body: object({ file: { type: "string", contentMediaType: "application/octet-stream" } }),
    errors: [400, 404, 409, 413, 415, 429],
    data: ref("InboxAttachment"),
  },
  {
    route: "DELETE /api/inbox/drafts/{uuid}/attachments/{attachment}",
    id: "deleteInboxDraftAttachment",
    tag: "Inbox",
    summary: "Remove a file from a draft.",
    description:
      "Ends the id for this draft: an upload with it that is still running, or arrives later, is 409. So it answers 204 also when the draft has no such attachment, or no longer.",
    native: true,
    permissions: ["inbox:send"],
    errors: [400, 404],
    empty: true,
  },
  {
    route: "POST /api/inbox/drafts/{uuid}/send",
    id: "sendInboxDraft",
    tag: "Inbox",
    summary: "Send a draft once, and answer the message in the state it reached.",
    description:
      "The body names the draft as the user saw it: another revision or another set of attachments is 409 and nothing is sent. A draft's revision is never 0, so revision 0 only asks. Once the draft was submitted, the call never sends again: whatever the body names, it answers the message as it is now, with the revision that went out in `sent_revision`. `status` tells what happened: `sent`, `failed` with the server's words in `status_detail`, or `unknown` when the connection broke before the server answered. A recipient the address policy refuses is 400 and the draft stays.",
    native: true,
    permissions: ["inbox:send"],
    body: ref("InboxDraftSend"),
    errors: [400, 404, 409, 413, 415, 429, 503],
    data: ref("InboxMessage"),
  },
  {
    route: "GET /api/inbox/contacts",
    id: "getInboxContacts",
    tag: "Inbox",
    summary: "People the mailboxes wrote with, most recent first.",
    native: true,
    permissions: ["inbox:get"],
    query: [
      { name: "q", schema: string, description: "The start of a name or an address." },
      { name: "mailbox", schema: string },
      { name: "limit", schema: { ...integer, minimum: 1, maximum: 100 } },
    ],
    errors: [400],
    data: array(ref("InboxAddress")),
  },
  {
    route: "GET /api/inbox/contacts/trust",
    id: "getInboxSenderTrust",
    tag: "Inbox",
    summary:
      "The trust tier of one sender in one mailbox: `trusted` when the user marked them always-allow or history (sent mail, an answered or starred thread) earns it, `seen` when they only wrote to us, `unknown` with no contact. Answers the two marks separately.",
    native: true,
    permissions: ["inbox:get"],
    query: [
      { name: "mailbox", schema: string },
      { name: "address", schema: string },
    ],
    errors: [400],
    data: ref("InboxSenderTrust"),
  },
  {
    route: "POST /api/inbox/contacts/trust",
    id: "setInboxSenderTrust",
    tag: "Inbox",
    summary:
      "Sets or clears only the manual always-allow mark for one sender in one mailbox. Clearing it leaves a sender with sent-mail history trusted. Answers the resulting trust tier.",
    native: true,
    permissions: ["inbox:send"],
    body: ref("InboxSenderTrustInput"),
    errors: [400, 404],
    data: ref("InboxSenderTrust"),
  },
  {
    route: "GET /api/inbox/spam-samples",
    id: "getInboxSpamSamples",
    tag: "Inbox",
    summary:
      "Fingerprint samples a manual Report spam left, newest first, at most 500: sender, normalized subject, body hash, match count.",
    description:
      "Shared mode: owner mount only (404 on project mounts); matching stays instance-wide. Legacy mode: the project's own samples.",
    native: true,
    permissions: ["inbox:get"],
    data: array(ref("InboxSpamSample")),
  },
  {
    route: "DELETE /api/inbox/spam-samples/{id}",
    id: "deleteInboxSpamSample",
    tag: "Inbox",
    summary:
      "Forget one spam sample; later mail stops matching it, delivered copies stay filed. 404 when gone.",
    description:
      "Shared mode: owner mount only (404 on project mounts), with the current revision query. Legacy mode: the project's own samples.",
    native: true,
    permissions: ["inbox:send"],
    errors: [404],
    empty: true,
  },
];

export const operations: Array<Operation> = [
  {
    ...imap,
    route: "POST /api/inbox/import/imap",
    id: "inboxImportImap",
    summary:
      "Start a read-only TLS IMAP import. All Mail follows ordinary folders. Trash and junk are always skipped. Drafts are opt-in.",
    errors: [400, 404, 409, 413, 415, 429],
    body: object(
      {
        mailbox: { ...string, format: "uuid" },
        host: string,
        port: { ...integer, minimum: 1, maximum: 65_535, default: 993 },
        username: string,
        password: { ...string, writeOnly: true },
        include: array({ type: "string", enum: [...imapIncludes] }),
      },
      ["port", "include"],
    ),
  },
  {
    ...imap,
    route: "GET /api/inbox/import/jobs",
    id: "inboxImportJobs",
    summary: "List the newest 20 IMAP imports, newest first",
    data: { ...array(importJob), maxItems: 20 },
  },
  {
    ...imap,
    route: "GET /api/inbox/import/jobs/{uuid}",
    id: "inboxImportStatus",
    summary: "Check an IMAP import",
    errors: [404],
  },
  {
    ...imap,
    route: "DELETE /api/inbox/import/jobs/{uuid}",
    id: "inboxImportCancel",
    summary: "Cancel an IMAP import",
    errors: [404],
  },
  ...health,
  ...users,
  ...lists,
  ...subscribers,
  ...templates,
  ...sending,
  ...campaigns,
  ...media,
  ...bounces,
  ...deliverability,
  ...inbox,
  ...webhooks,
  ...publicApi,
  ...settings,
  ...mcp,
];

/** Only a verified shared generation mounts these project operations. */
export function sharedOperations(): Array<Operation> {
  const reads: Array<Operation> = [
    {
      route: "GET /api/inbox/scope",
      id: "getInboxScope",
      summary: "Current project access revision, unread messages and mailbox counts.",
      data: ref("InboxScope"),
      tag: "Inbox",
      native: true,
      permissions: ["inbox:get"],
    },
    {
      route: "GET /api/inbox/unread",
      id: "getInboxUnread",
      summary: "Unread count and newest unread conversations. Use limit=0 for counts only.",
      query: [{ name: "limit", schema: { ...integer, minimum: 0, maximum: 100 } }],
      data: ref("InboxUnread"),
      tag: "Inbox",
      native: true,
      permissions: ["inbox:get"],
    },
    {
      route: "GET /api/inbox/messages/{uuid}",
      id: "getInboxMessage",
      summary: "One visible message with its current project and proven local addresses.",
      data: ref("InboxMessage"),
      tag: "Inbox",
      native: true,
      permissions: ["inbox:get"],
    },
  ];
  const filters: Array<Parameter> = [
    ...q("mailbox", "q"),
    {
      name: "view",
      schema: { enum: ["inbox", "archive", "spam", "trash", "sent", "drafts", "starred"] },
      description:
        "List default is inbox. Without a view, search omits spam and trash. Detail without filters returns all visible siblings.",
    },
    {
      name: "identity",
      schema: string,
      description: "Address or @domain. Requires mailbox and excludes domain and address.",
    },
    { name: "domain", schema: string, description: "Exact local domain in verified evidence." },
    { name: "address", schema: string, description: "Exact local address in the same match." },
    {
      name: "owner_only",
      schema: { enum: ["0", "1"] },
      description: "1 selects owner-only messages, always empty for a project.",
    },
  ];
  const shared: Array<Operation> = [];
  for (const op of [...operations, ...reads]) {
    if (op.tag !== "Inbox") {
      shared.push(op);
      continue;
    }
    const write = !op.route.startsWith("GET ");
    if (write && op.route.includes("/mailboxes")) {
      continue;
    }
    // Spam samples are managed on the owner mount only in shared mode (#403 review), so no
    // project operation exists here for either route; legacy mode documents both.
    if (op.route.includes("/spam-samples")) {
      continue;
    }
    const query: Array<Parameter> = [];
    const next = {
      ...op,
      query,
      errors: [...new Set([...(op.errors ?? []), 400, 404, 409, ...(write ? [503] : [])])],
    };
    query.push({
      name: "revision",
      required: write,
      schema: string,
      description:
        "Opaque access revision from GET /api/inbox/scope or X-Inbox-Revision. Reload on 409. Separate from the draft revision in JSON.",
    });
    if (op.route.includes("/threads")) {
      query.push(...filters);
      if (op.id === "getInboxThreads") {
        query.push(...(op.query ?? []).filter(({ name }) => name === "before" || name === "limit"));
      }
      if (write) {
        query.push({
          name: "version",
          schema: string,
          description:
            "Required from the page or detail unless the body selects explicit message UUIDs in messages.",
        });
        next.description =
          "Repeat the selection filters. All targets must be visible and match, or the whole request fails.";
        const result = { changed: integer, revision: string, version: string };
        if (op.id === "updateInboxThreads") {
          next.summary = "Mark, star or move selected messages atomically.";
          next.data = object({
            ...result,
            messages: array(string),
            previous: array(
              object({
                uuid: string,
                thread_uuid: string,
                folder: { enum: ["inbox", "archive", "spam", "trash"] },
              }),
            ),
          });
        } else {
          next.body = object({ uuids: inboxUuids, messages: { ...array(string), minItems: 1 } }, [
            "messages",
          ]);
          next.data = object(result);
        }
      }
    } else {
      query.push(...(op.query ?? []));
    }
    if (op.route.includes("/drafts/{uuid}/attachments/")) {
      query.push({
        name: "draft_revision",
        required: true,
        schema: integer,
        description: "Current numeric draft revision.",
      });
      next.description =
        "Use a client-chosen lowercase UUID. A foreign attachment is unavailable (404).";
    }
    if (op.id === "sendInboxDraft") {
      next.data = ref("InboxSendResult");
      next.description =
        "Supply the numeric draft revision and attachment IDs. The From must still belong to this project. Check the message after an uncertain outcome. Never retry a send automatically.";
    }
    if (op.id === "getInboxMailboxes") {
      next.description =
        "Eligible identities only. Hidden primaries have empty address and display name. Signatures and default marks are withheld. Only the instance owner can change mailboxes.";
    }
    if (op.route.includes("/import/")) {
      next.description =
        "A project needs independent proof for the account and each IMAP item, or for the selected EML. No proof provider is configured in this release, so project submissions are refused (403). Job reads and cancellation exclude owner jobs.";
    }
    shared.push(next);
  }
  return shared;
}
