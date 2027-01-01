// Which API operations the MCP endpoint exposes as tools, and which it leaves out (D98).
// Every operation in src/openapi/operations.ts is one of: covered by a hand-written tool below,
// excluded below with its reason, or generated as a tool (src/mcp/generated.ts). The MCP test
// suite holds the document to exactly that split.

/**
 * Operations a hand-written tool fully covers. The tool keeps its own name and arguments, and no
 * generated tool repeats it. `update_sequence_step` changes one step, so it covers no operation
 * here: the whole `updateSequenceById` is generated.
 */
export const HANDWRITTEN_COVERAGE = {
  getTemplates: "list_templates",
  getTemplateById: "get_template",
  createTemplate: "create_template",
  updateTemplateById: "update_template",
  deleteTemplateById: "delete_template",
  previewTemplateById: "preview_template",
  previewTemplateBody: "preview_template",
  updateDefaultTemplateById: "set_default_template",
  getCampaigns: "list_campaigns",
  getCampaignById: "get_campaign",
  updateCampaignById: "update_campaign",
  previewCampaignById: "preview_campaign",
  previewCampaignBody: "preview_campaign",
  previewCampaignText: "campaign_text",
  testCampaignById: "send_campaign_test",
  createCampaign: "create_campaign",
  getLists: "list_lists",
  getMedia: "list_media",
  getSequences: "list_sequences",
  getSequenceById: "get_sequence",
} satisfies Record<string, string>;

/** Operations no tool exposes, each with its reason. Adding an endpoint means adding it here or leaving it generated. */
export const EXCLUDED_OPERATIONS = {
  inboxImportEml: "An operator uploads a selected original message as raw bytes over HTTP.",
  inboxImportJobs: "The app lists jobs. Agents follow the UUID returned at start.",
  inboxImportCancel: "Stopping a running import is an operator action.",
  // Not agent actions: anonymous, health and document endpoints, the MCP endpoint itself, provider webhooks.
  getHealthCheck: "Anonymous liveness probe for load balancers.",
  getAuthenticatedHealth: "Liveness probe, not an action.",
  getOpenApiDocument: "The API document itself.",
  mcpGet: "The MCP endpoint itself.",
  mcpEndpoint: "The MCP endpoint itself.",
  getPublicLists: "Anonymous public signup page data.",
  getPublicArchive: "Anonymous public archive page data.",
  createPublicSubscription: "Anonymous public signup form.",
  getAltchaChallenge: "Anonymous captcha challenge for the public signup form.",
  postBounce: "Bounce webhook from the mail provider, not an agent action.",
  postServiceBounce: "Anonymous bounce webhook from the mail provider.",
  exportDeliverabilityMessages:
    "A CSV download for a spreadsheet; get_deliverability_messages pages the same rows.",

  // Privilege: an agent must not grant access to anyone, itself included, or change its own login.
  logout: "Ends a browser session.",
  updateProfile: "Changes the caller's own login and profile.",
  generateTotp: "Two-factor setup is for a person in a browser session.",
  enableTotp: "Two-factor setup is for a person in a browser session.",
  disableTotp: "Two-factor setup is for a person in a browser session.",
  createUser: "Creates an account with access.",
  deleteUsers: "Removes accounts in bulk.",
  updateUserById: "Changes an account's role, status or credentials.",
  deleteUserById: "Removes an account.",
  createUserRole: "Defines what a user role may do.",
  updateUserRole: "Changes what a user role may do.",
  createListRole: "Defines which lists a list role may read and manage.",
  updateListRole: "Changes which lists a list role may read and manage.",
  deleteRole: "Removes a role that accounts may depend on.",

  // Bulk or irreversible: the single-item forms of the same work stay exposed.
  deleteSubscribers: "Bulk delete of subscribers.",
  deleteSubscriberByExternalQuery:
    "Irreversible delete addressed by a query parameter; the path form deletes one subscriber.",
  deleteSubscribersByQuery: "Irreversible bulk delete of subscribers matched by a query.",
  blocklistSubscribersByQuery: "Bulk blocklist of subscribers matched by a query.",
  manageSubscriberListsByQuery: "Bulk list change for subscribers matched by a query.",
  deleteCampaigns: "Bulk delete of campaigns.",
  deleteLists: "Bulk delete of lists.",
  deleteBounces: "Bulk delete of bounce records.",
  deleteSubscribersByMaintenance: "Maintenance: irreversible bulk delete of subscribers.",
  deleteUnconfirmedSubscriptions:
    "Maintenance: irreversible bulk delete of unconfirmed subscriptions.",
  deleteAnalytics: "Maintenance: irreversible delete of analytics history.",

  // The shared Inbox has agent tools at an endpoint of its own, which cannot send (D221).
  getInboxMailboxes: "Private correspondence; the shared Inbox has its own MCP endpoint (D221).",
  createInboxMailbox:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  updateInboxMailbox:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  deleteInboxMailbox:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  getInboxThreads: "Private correspondence; the shared Inbox has its own MCP endpoint (D221).",
  updateInboxThreads:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  deleteInboxThreads:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  getInboxThread: "Private correspondence; the shared Inbox has its own MCP endpoint (D221).",
  getInboxMessageDocument:
    "Private correspondence; the shared Inbox has its own MCP endpoint (D221).",
  getInboxMessageLinks: "Private correspondence; the shared Inbox has its own MCP endpoint (D221).",
  getInboxMessageQuote: "Private correspondence; the shared Inbox has its own MCP endpoint (D221).",
  getInboxMessageRaw: "Private correspondence; the shared Inbox has its own MCP endpoint (D221).",
  resendInboxMessage:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  getInboxAttachment: "Private correspondence; the shared Inbox has its own MCP endpoint (D221).",
  createInboxDraft:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  getInboxDraft: "Private correspondence; the shared Inbox has its own MCP endpoint (D221).",
  updateInboxDraft:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  deleteInboxDraft:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  putInboxDraftAttachment:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  deleteInboxDraftAttachment:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  sendInboxDraft:
    "Changes or sends a person's own mail; the shared Inbox has its own MCP endpoint (D221).",
  getInboxContacts: "Private correspondence; the shared Inbox has its own MCP endpoint (D221).",

  // Whole-settings replace: each key changes through updateSettingByKey, one at a time.
  updateSettings: "Replaces every setting at once; settings change one key at a time.",
} satisfies Record<string, string>;

/** In addition to the exclusions shared with legacy projects. */
export const SHARED_INBOX_EXCLUSIONS = {
  getInboxScope: "Private mailbox counts and access state for the Inbox client.",
  getInboxUnread: "Private correspondence and unread summaries.",
  getInboxMessage: "Private correspondence and local delivery evidence.",
  getInboxSpamSamples: "In shared mode the samples are listed on the owner mount only (#403).",
  deleteInboxSpamSample: "In shared mode forgetting a sample is owner-only (#403).",
  inboxImportImap: "No trusted project account proof provider is configured.",
  inboxImportStatus: "Without verified project jobs, only the instance owner can inspect imports.",
} satisfies Record<string, string>;
